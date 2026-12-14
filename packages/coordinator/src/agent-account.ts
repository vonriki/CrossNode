import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readRemoteBundleText } from '../../platform/src/protected-runtime.ts';
import { brotliCompressSync, constants } from 'node:zlib';
import type { DatabaseSync } from 'node:sqlite';
import { executionHome } from '../../agent-host/src/native-config.ts';
import { managedAgentInstallation } from '../../agent-host/src/agent-executable-update.ts';
import type { CatalogProfile } from '../../agent-host/src/model-catalog.ts';
import type { AgentProfileRecord } from '../../agent-host/src/profile.ts';
import { agentProfileSchema } from '../../agent-host/src/profile.ts';
import { readAntigravityAccount } from '../../agent-host/src/antigravity-account.ts';
import { minimaxDataDirectory, readMinimaxAccount } from '../../agent-host/src/minimax-account.ts';
import { readZcodeAccount } from '../../agent-host/src/zcode-account.ts';
import { zcodeV2Dir } from '../../agent-host/src/zcode-credentials.ts';
import { grokHomeDirectory, readGrokAccount } from '../../agent-host/src/grok-account.ts';
import { hermesHomeDirectory, readHermesAccount } from '../../agent-host/src/hermes-account.ts';
import { readClaudeAccount } from '../../agent-host/src/claude-account.ts';
import { readCodexAccount } from '../../agent-host/src/codex-account.ts';
import { agentAccountSchema, unavailableAgentAccount, type AgentAccount, type AccountProvider } from '../../agent-host/src/agent-account-contracts.ts';
import { previewAgentProfile } from './agent-runtime.ts';
import { remoteCommand, type Nodes } from './nodes.ts';
import { execRemoteNodeChannel, WINDOWS_LOGON_EXEC_FAILED_EXIT } from './windows-logon-exec.ts';

/** Keep the runner's stdin ESM entry semantics (including createRequire/import.meta.url).
 * The tiny bootstrap verifies decompressed bytes before handing them to Node. */
export function compressedAccountRunner(bundle: string) {
  const source=Buffer.from(bundle), digest=createHash('sha256').update(source).digest('hex');
  if(source.length>4*1024*1024)throw new Error('ACCOUNT_READER_LIMIT');
  const payload=brotliCompressSync(source,{params:{[constants.BROTLI_PARAM_QUALITY]:4}});
  const bootstrap=`import {brotliDecompressSync} from 'node:zlib';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
try {
 const chunks=[];let size=0;
 for await(const chunk of process.stdin){size+=chunk.length;if(size>4194304)throw Error();chunks.push(chunk);}
 const source=brotliDecompressSync(Buffer.concat(chunks),{maxOutputLength:4194304});
 if(source.length!==${source.length}||createHash('sha256').update(source).digest('hex')!==${JSON.stringify(digest)})throw Error();
 const child=spawn(process.execPath,['--input-type=module','-',...process.argv.slice(1)],{stdio:['pipe','inherit','inherit']});
 child.once('error',()=>{process.exitCode=1;});
 child.once('exit',code=>{process.exitCode=code??1;});
 child.stdin.on('error',()=>{});child.stdin.end(source);
}catch{process.stderr.write('Account reader integrity check failed.\\n');process.exitCode=1;}`;
  return {bootstrap,payload};
}

export const ACCOUNT_CHECK_INTERVAL_MS = 5 * 60 * 60 * 1000;

const expectedSource = (provider: AccountProvider) =>
  provider === 'codex'
    ? 'codex_account_read'
    : provider === 'antigravity'
      ? 'antigravity_acp'
      : provider === 'minimax'
        ? 'minimax_acp'
        : provider === 'zcode'
          ? 'zcode_cli'
          : provider === 'grok'
            ? 'grok_acp'
            : provider === 'hermes'
              ? 'hermes_acp'
              : 'claude_auth_status';

/** Login location, not a conversation/model/display-profile revision. No remote probe. */
export function agentAccountScope(profile: CatalogProfile, nodes: Nodes): string {
  const remote=profile.node_id==='local'?null:nodes.config(profile.node_id);
  const execution=remote?.execution_user??remote?.username;
  const executable=profile.executable??(profile.provider==='codex'?remote?.remote_codex:profile.provider==='claude'?remote?.remote_claude:profile.provider==='minimax'?remote?.remote_minimax:profile.provider==='zcode'?remote?.remote_zcode:profile.provider==='grok'?remote?.remote_grok:profile.provider==='hermes'?remote?.remote_hermes:undefined)??'';
  const selectedKeys=[...(profile.environment_keys??[])].sort();
  const managedExecutable = profile.provider === 'codex' || profile.provider === 'claude'
    ? managedAgentInstallation(profile.provider, executable)?.installationRoot ?? executable
    : executable;
  const identity={provider:profile.provider,node_id:profile.node_id,
    remote:remote?{host:remote.host,port:remote.port,host_key:remote.host_key_sha256,platform:remote.remote_platform??'linux',execution_user:execution}:null,
    home:remote?null:executionHome().directory,
    config_dir:profile.provider==='codex'
      ?profile.native_config?.kind==='codex'?profile.native_config.home??'execution-home/.codex':'execution-home/.codex'
      :profile.provider==='antigravity'
        ?profile.native_config?.kind==='antigravity'?profile.native_config.gemini_dir??'execution-home/.gemini':'execution-home/.gemini'
        :profile.provider==='minimax'
          ?profile.native_config?.kind==='minimax'?profile.native_config.data_dir??'execution-home/.minimax':'execution-home/.minimax'
          :profile.provider==='zcode'
            ?profile.native_config?.kind==='zcode'?profile.native_config.data_dir??'execution-home/.zcode':'execution-home/.zcode'
            :profile.provider==='grok'
              ?profile.native_config?.kind==='grok'?profile.native_config.grok_home??'execution-home/.grok':'execution-home/.grok'
              :profile.provider==='hermes'
                ?profile.native_config?.kind==='hermes'?profile.native_config.hermes_home??'execution-home/.hermes':'execution-home/.hermes'
                :profile.native_config?.kind==='claude'?profile.native_config.config_dir:'execution-home/.claude',
    ...(profile.provider==='codex'&&profile.native_config?.kind==='codex'
      ?{config_profile:profile.native_config.profile??null,config_generation:profile.native_config.config_sha256??null}:{}),
    ...(profile.provider==='minimax'&&profile.native_config?.kind==='minimax'
      ?{config_profile:profile.native_config.profile??null}:{}),
    ...(profile.provider==='zcode'&&profile.native_config?.kind==='zcode'
      ?{config_profile:profile.native_config.profile??null}:{}),
    executable:managedExecutable,
    executable_args:profile.executable_args??[],
    environment_keys:selectedKeys,
    // Explicit local environment values may change between Host launches. Only
    // their digest is part of the opaque identity; values are never persisted.
    environment_generation:remote?null:createHash('sha256').update(JSON.stringify(selectedKeys.map(key=>[key,process.env[key]??null]))).digest('hex')};
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

function localAccountCredentialFiles(profile: CatalogProfile): string[] {
  const home = executionHome().directory;
  const selected = new Set(profile.environment_keys ?? []);
  if (profile.provider === 'codex') {
    const dir = profile.native_config?.kind === 'codex'
      ? (profile.native_config.home ?? path.join(home, '.codex'))
      : (selected.has('CODEX_HOME') && process.env.CODEX_HOME ? process.env.CODEX_HOME : path.join(home, '.codex'));
    const files = [path.join(dir, 'auth.json'), path.join(dir, 'config.toml')];
    if (profile.native_config?.kind === 'codex' && profile.native_config.profile)
      files.push(path.join(dir, `${profile.native_config.profile}.config.toml`));
    return files;
  }
  if (profile.provider === 'claude') {
    const dir = profile.native_config?.kind === 'claude'
      ? profile.native_config.config_dir
      : (selected.has('CLAUDE_CONFIG_DIR') && process.env.CLAUDE_CONFIG_DIR ? process.env.CLAUDE_CONFIG_DIR : path.join(home, '.claude'));
    return [path.join(dir, '.credentials.json'), path.join(dir, 'settings.json')];
  }
  if (profile.provider === 'antigravity') {
    const files = new Set<string>([path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')]);
    if (profile.native_config?.kind === 'antigravity') {
      const geminiDir = profile.native_config.gemini_dir ?? path.join(home, '.gemini');
      files.add(path.join(geminiDir, profile.native_config.app_data_dir ?? 'crossnode', 'antigravity-oauth-token'));
      files.add(path.join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token'));
    } else {
      files.add(path.join(home, '.gemini', 'crossnode', 'antigravity-oauth-token'));
    }
    return [...files].sort();
  }
  if (profile.provider === 'minimax') {
    const dataDir = minimaxDataDirectory(
      profile.native_config?.kind === 'minimax' ? profile.native_config : { kind: 'minimax' },
      process.env,
    );
    return [
      path.join(dataDir, 'local-runtime.auth.json'),
      path.join(dataDir, 'config.yaml'),
      path.join(dataDir, 'preferences', 'mcode-region.json'),
      path.join(dataDir, 'auth', 'prod', 'cn', 'mcode-public', 'auth.json'),
      path.join(dataDir, 'auth', 'prod', 'en', 'mcode-public', 'auth.json'),
    ];
  }
  if (profile.provider === 'zcode') {
    const v2Dir = zcodeV2Dir(
      process.env,
      profile.native_config?.kind === 'zcode' ? profile.native_config.data_dir : undefined,
    );
    return [
      path.join(v2Dir, 'credentials.json'),
      path.join(v2Dir, 'provider_config.json'),
      path.join(v2Dir, 'coding-plan-cache.json'),
    ];
  }
  if (profile.provider === 'grok') {
    const grokHome = grokHomeDirectory(
      profile.native_config?.kind === 'grok' ? profile.native_config : { kind: 'grok' },
      process.env,
      profile.executable,
    );
    return [
      path.join(grokHome, 'auth.json'),
      path.join(grokHome, 'config.toml'),
    ];
  }
  if (profile.provider === 'hermes') {
    const hermesHome = hermesHomeDirectory(
      profile.native_config?.kind === 'hermes' ? profile.native_config : { kind: 'hermes' },
      process.env,
    );
    return [
      path.join(hermesHome, 'config.yaml'),
      path.join(hermesHome, '.env'),
    ];
  }
  return [];
}

/** Metadata-only fingerprint of local native credential files; never reads credential contents. */
export async function localAccountCredentialStamp(profile: CatalogProfile): Promise<string | null> {
  if (profile.node_id !== 'local') return null;
  const files = localAccountCredentialFiles(profile);
  if (!files.length) return null;
  // Every `grok` invocation (whoami/about/sessions) locks auth.json, which bumps its ctime without
  // changing the credential. Counting ctime there would mark every Grok read as "changed mid-read" and
  // leave the account permanently stale; a real login or logout rewrites the file and moves mtime/size.
  // Similarly, omit ctime on Hermes `.env` so metadata-only touches do not leave snapshots permanently stale.
  const withCtime = profile.provider !== 'grok';
  const stamps = await Promise.all(files.map(async filename => {
    try {
      const link = await fs.lstat(filename, { bigint: true });
      const stat = await fs.stat(filename, { bigint: true });
      const includeCtime = withCtime && !(profile.provider === 'hermes' && path.basename(filename) === '.env');
      return (includeCtime
        ? [filename, link.ino, link.mtimeNs, link.ctimeNs, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs]
        : [filename, link.ino, link.mtimeNs, stat.ino, stat.size, stat.mtimeNs]).map(String);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      return [filename, code === 'ENOENT' ? 'missing' : `error:${code ?? 'unknown'}`];
    }
  }));
  return createHash('sha256').update(JSON.stringify(stamps)).digest('hex');
}

type AccountEntry={value?:AgentAccount; checkedAt:number; generation:number; invalidated:boolean; credentialStamp:string|null; pending?:Promise<AgentAccount>; pendingStamp?:string|null; startedAt?:number};
const scopeFor=(key:string)=>/^[a-f0-9]{64}$/.test(key)?key:createHash('sha256').update(key).digest('hex');
const publicAccount=(value:AgentAccount)=>agentAccountSchema.parse({status:value.status,email:value.email,
  subscription:value.subscription,auth_method:value.auth_method,observed_at:value.observed_at,checked_at:value.checked_at,
  stale:value.stale,source:value.source,...(value.reason?{reason:value.reason}:{}),
  ...(value.source==='codex_account_read'?{workspace_name:value.workspace_name,requires_openai_auth:value.requires_openai_auth}:{}),
  ...(value.source==='antigravity_acp'?{tier_id:value.tier_id}:{}),
  ...(value.source==='minimax_acp'?{signed_in:value.signed_in,plan:value.plan,region:value.region,profile:value.profile,message:value.message}:{}),
  ...(value.source==='zcode_cli'?{signed_in:value.signed_in,plan:value.plan,region:value.region,profile:value.profile,account_label:value.account_label,active_provider:value.active_provider,default_model:value.default_model,message:value.message}:{}),
  ...(value.source==='grok_acp'?{signed_in:value.signed_in,plan:value.plan,user_name:value.user_name,message:value.message}:{}),
  ...(value.source==='hermes_acp'?{signed_in:value.signed_in,plan:value.plan,user_name:value.user_name,message:value.message}:{})});
const content=(value:AgentAccount|undefined)=>value?JSON.stringify([value.status,value.email,value.subscription,value.auth_method,value.stale,value.reason??null,
  ...(value.source==='codex_account_read'?[value.workspace_name,value.requires_openai_auth]:[]),
  ...(value.source==='antigravity_acp'?[value.tier_id]:[]),
  ...(value.source==='minimax_acp'?[value.signed_in,value.plan,value.region,value.profile,value.message]:[]),
  ...(value.source==='zcode_cli'?[value.signed_in,value.plan,value.region,value.profile,value.account_label,value.active_provider,value.default_model,value.message]:[]),
  ...(value.source==='grok_acp'?[value.signed_in,value.plan,value.user_name,value.message]:[]),
  ...(value.source==='hermes_acp'?[value.signed_in,value.plan,value.user_name,value.message]:[])]):'';

/** Display snapshots only. This cache never authenticates or authorizes work. */
export class AgentAccounts {
  private entries = new Map<string, AccountEntry>();
  private owners=new Map<string,string>();
  private stopped=false;
  private now:()=>number;
  private db?:DatabaseSync;
  private changed?: (scope:string)=>void;
  constructor(db?:DatabaseSync,changed?:(scope:string)=>void,now=Date.now){
    this.now=now;this.db=db;this.changed=changed;
    db?.exec(`CREATE TABLE IF NOT EXISTS agent_account_snapshots(
      scope_key TEXT PRIMARY KEY,account_json TEXT NOT NULL,checked_at INTEGER NOT NULL,
      generation INTEGER NOT NULL,invalidated INTEGER NOT NULL DEFAULT 0,credential_stamp TEXT)`);
    const columns = db?.prepare('PRAGMA table_info(agent_account_snapshots)').all() as Array<{ name: string }> | undefined;
    if (columns && !columns.some(col => col.name === 'credential_stamp'))
      db!.exec('ALTER TABLE agent_account_snapshots ADD COLUMN credential_stamp TEXT');
  }
  private entry(key:string):AccountEntry {
    const scope=scopeFor(key);let entry=this.entries.get(scope);
    if(!entry){
      entry={checkedAt:0,generation:0,invalidated:false,credentialStamp:null};
      const row=this.db?.prepare('SELECT * FROM agent_account_snapshots WHERE scope_key=?').get(scope);
      if(row)try{entry={value:publicAccount(JSON.parse(String(row.account_json))),checkedAt:Number(row.checked_at),
        generation:Number(row.generation),invalidated:!!row.invalidated,
        credentialStamp:typeof row.credential_stamp==='string'?row.credential_stamp:null};}catch{/* Unusable display data is refreshed in the background. */}
      this.entries.set(scope,entry);
    }
    return entry;
  }
  private save(scope:string,entry:AccountEntry){
    if(!entry.value)return;
    this.db?.prepare(`INSERT INTO agent_account_snapshots(scope_key,account_json,checked_at,generation,invalidated,credential_stamp)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(scope_key) DO UPDATE SET account_json=excluded.account_json,checked_at=excluded.checked_at,
      generation=excluded.generation,invalidated=excluded.invalidated,credential_stamp=excluded.credential_stamp`)
      .run(scope,JSON.stringify(publicAccount(entry.value)),entry.checkedAt,entry.generation,Number(entry.invalidated),entry.credentialStamp);
  }
  snapshot(id:string,key:string,provider:AccountProvider='claude'):AgentAccount {
    const scope=scopeFor(key);this.owners.set(id,scope);
    const entry=this.entry(scope);
    const expected=expectedSource(provider);
    const value=entry.value?.source===expected?entry.value:unavailableAgentAccount(provider,'ACCOUNT_NOT_CHECKED');
    return {...structuredClone(value),scope_key:scope,
      stale:value.stale||!!value.observed_at&&(entry.invalidated||this.now()-entry.checkedAt>=ACCOUNT_CHECK_INTERVAL_MS)};
  }
  revision(key:string){return this.entry(key).generation;}
  needsRefresh(key:string){
    const entry=this.entry(key);
    if(entry.value?.source==='antigravity_acp'&&entry.value.status==='unauthenticated'&&!entry.invalidated)return false;
    return !entry.value||entry.invalidated||this.now()-entry.checkedAt>=ACCOUNT_CHECK_INTERVAL_MS;
  }
  /** Record an observation made outside the periodic account reader (e.g. Antigravity
   * quota/model/runtime auth failure or inline login completion) without spawning a duplicate probe. */
  record(key:string,incoming:AgentAccount):boolean {
    const scope=scopeFor(key),entry=this.entry(scope);
    let next=publicAccount(incoming);
    if(next.source==='antigravity_acp'&&entry.value?.source==='antigravity_acp'){
      if(next.status==='available'&&entry.value.status==='available'){
        next={...next,
          email:next.email??entry.value.email,
          subscription:next.subscription??entry.value.subscription,
          tier_id:next.tier_id??entry.value.tier_id};
      }
    }
    const before=content(entry.value);
    if(before===content(next)&&entry.value?.observed_at)next={...next,observed_at:entry.value.observed_at};
    entry.value=next;
    entry.checkedAt=this.now();
    entry.invalidated=false;
    const changed=before!==content(next);
    if(changed)entry.generation++;
    this.save(scope,entry);
    if(changed)this.changed?.(scope);
    return changed;
  }
  /** A real failed input can mark the reading stale, but cannot log out a
   * different account discovered by a newer manual/background read. */
  invalidate(key:string,reason='ACCOUNT_LOGIN_CHANGED',since=Infinity):boolean {
    const scope=scopeFor(key),entry=this.entry(scope);
    if(entry.checkedAt>since||(entry.startedAt??0)>since)return false;
    if(entry.invalidated&&entry.value?.reason===reason)return false;
    entry.generation++;entry.invalidated=true;
    if(entry.value)entry.value={...entry.value,status:'unavailable',stale:!!entry.value.observed_at,reason};
    this.save(scope,entry);this.changed?.(scope);return true;
  }
  /** Invalidate a cached local snapshot immediately when native credential files change on disk. */
  syncCredentialStamp(key:string,currentStamp:string|null):boolean {
    if(currentStamp===null)return false;
    const scope=scopeFor(key),entry=this.entry(scope);
    if(!entry.value)return false;
    if(entry.credentialStamp===currentStamp)return false;
    if(entry.pending&&entry.pendingStamp===currentStamp)return false;
    if(entry.value.source==='antigravity_acp'&&entry.value.status==='unauthenticated'&&!entry.invalidated&&entry.credentialStamp===null){
      entry.credentialStamp=currentStamp;
      this.save(scope,entry);
      return false;
    }
    if(entry.invalidated&&!entry.pending)return false;
    return this.invalidate(scope,'ACCOUNT_LOGIN_CHANGED');
  }
  async read(id:string, key:string, currentKey:()=>string, reader:()=>Promise<AgentAccount>, refresh=false, provider:AccountProvider='claude', credentialStamp?:()=>Promise<string|null>):Promise<AgentAccount> {
    const scope=scopeFor(key);this.owners.set(id,scope);
    const entry=this.entry(scope);
    if(entry.pending)return entry.pending;
    if(!refresh&&!this.needsRefresh(scope))return this.snapshot(id,scope,provider);
    if(this.stopped)return this.snapshot(id,scope,provider);
    const generation=entry.generation,owned=entry;entry.startedAt=this.now();
    const run=(stampBefore:string|null)=>{
      if(owned.generation===generation)owned.pendingStamp=stampBefore;
      return Promise.resolve().then(reader).catch(()=>unavailableAgentAccount(provider,'ACCOUNT_READ_FAILED')).then(async result=>{
        const stampAfter=credentialStamp?await credentialStamp().catch(()=>null):null;
        let current:string;try{current=currentKey();}catch{current='';}
        if(this.stopped||scopeFor(current)!==scope||this.owners.get(id)!==scope||this.entries.get(scope)!==owned||owned.generation!==generation)
          return {...unavailableAgentAccount(provider,'ACCOUNT_SCOPE_CHANGED'),scope_key:scope};
        result=publicAccount(result);
        if(result.source!==expectedSource(provider))
          result=unavailableAgentAccount(provider,'ACCOUNT_PROVIDER_CHANGED');
        if(result.source==='antigravity_acp'&&result.status==='available'&&owned.value?.source==='antigravity_acp'&&owned.value.status==='available'){
          result={...result,email:result.email??owned.value.email,
            subscription:result.subscription??owned.value.subscription,tier_id:result.tier_id??owned.value.tier_id};
        }
        if(result.status==='unavailable'&&owned.value?.observed_at&&result.source===owned.value.source){
          result={...result,email:owned.value.email,subscription:owned.value.subscription,auth_method:owned.value.auth_method,
            observed_at:owned.value.observed_at,stale:true,
            ...(result.source==='codex_account_read'&&owned.value.source==='codex_account_read'
              ?{workspace_name:owned.value.workspace_name,requires_openai_auth:owned.value.requires_openai_auth}:{}),
            ...(result.source==='antigravity_acp'&&owned.value.source==='antigravity_acp'
              ?{tier_id:owned.value.tier_id}:{}),
            ...(result.source==='minimax_acp'&&owned.value.source==='minimax_acp'&&'tier_id'in owned.value
              ?{tier_id:(owned.value as {tier_id:string|null}).tier_id}:{}),
            ...(result.source==='zcode_cli'&&owned.value.source==='zcode_cli'
              ?{signed_in:owned.value.signed_in,plan:owned.value.plan,region:owned.value.region,profile:owned.value.profile,account_label:owned.value.account_label,active_provider:owned.value.active_provider,default_model:owned.value.default_model,message:owned.value.message}:{}),
            ...(result.source==='grok_acp'&&owned.value.source==='grok_acp'
              ?{signed_in:owned.value.signed_in,plan:owned.value.plan,user_name:owned.value.user_name,message:owned.value.message}:{}),
            ...(result.source==='hermes_acp'&&owned.value.source==='hermes_acp'
              ?{signed_in:owned.value.signed_in,plan:owned.value.plan,user_name:owned.value.user_name,message:owned.value.message}:{})};
        }
        const before=content(owned.value);
        if(before===content(result)&&owned.value?.observed_at)result={...result,observed_at:owned.value.observed_at};
        const stampChangedMidRead=stampBefore!==null&&stampAfter!==null&&stampAfter!==stampBefore;
        owned.value=result;
        owned.credentialStamp=stampBefore;
        owned.checkedAt=this.now();owned.invalidated=result.reason==='NODE_NOT_CONNECTED'||stampChangedMidRead;
        if(before!==content(result))owned.generation++;
        this.save(scope,owned);
        if(before!==content(result))this.changed?.(scope);
        return this.snapshot(id,scope,provider);
      });
    };
    const pending=(credentialStamp
      ?Promise.resolve().then(()=>credentialStamp()).catch(()=>null).then(run)
      :run(null)
    ).finally(()=>{if(owned.pending===pending){owned.pending=undefined;owned.pendingStamp=undefined;owned.startedAt=undefined;}});
    owned.pending=pending;
    return pending;
  }
  stop(){this.stopped=true;}
  async settled(){await Promise.allSettled([...this.entries.values()].flatMap(entry=>entry.pending?[entry.pending]:[]));}
}

/** Cache only reviewed diagnostics code by SHA-256; profiles and credentials are never stored here. */
function cachedAccountBootstrap(digest: string, compressedB64?: string) {
  return `import fs from 'node:fs/promises'; import path from 'node:path'; import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto'; import {pathToFileURL} from 'node:url'; import {brotliDecompressSync} from 'node:zlib';
const expected=${JSON.stringify(digest)},dir=path.join(os.homedir(),'.crossnode-account-readers'),file=path.join(dir,expected+'.mjs');
const uid=process.getuid?.(), hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const secure=(s,d)=>!s.isSymbolicLink()&&(d?s.isDirectory():s.isFile()&&s.nlink===1)&&(uid===undefined||s.uid===uid)&&(process.platform==='win32'||(s.mode&0o077)===0);
let ready=false;
try {
 try {await fs.mkdir(dir,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}
 if(!secure(await fs.lstat(dir),true))throw new Error('Unsafe cache');
 let stat;try{stat=await fs.lstat(file);}catch(e){if(e.code!=='ENOENT')throw e;}
 if(stat){if(!secure(stat,false))throw new Error('Unsafe runner');ready=hash(await fs.readFile(file))===expected;}
 ${compressedB64 === undefined ? '' : `if(!ready){const bytes=brotliDecompressSync(Buffer.from(${JSON.stringify(compressedB64)},'base64'),{maxOutputLength:4194304});if(hash(bytes)!==expected)throw new Error('Invalid bundle');
 const tmp=path.join(dir,expected+'.'+randomUUID()+'.tmp');try{await fs.writeFile(tmp,bytes,{flag:'wx',mode:0o600});await fs.rename(tmp,file);}finally{await fs.unlink(tmp).catch(()=>{});}
 ready=secure(await fs.lstat(file),false)&&hash(await fs.readFile(file))===expected;}`}
}catch{process.stdout.write(JSON.stringify({cache_status:'unavailable'})+'\\n');process.exit(0);}
if(!ready){process.stdout.write(JSON.stringify({cache_status:'missing'})+'\\n');process.exit(0);}
await import(pathToFileURL(file).href);
`;
}

export async function readAgentAccount(profile:AgentProfileRecord,nodes:Nodes,signal?:AbortSignal):Promise<AgentAccount> {
  const provider:AccountProvider=profile.provider==='codex'?'codex':profile.provider==='antigravity'?'antigravity':profile.provider==='minimax'?'minimax':profile.provider==='zcode'?'zcode':profile.provider==='grok'?'grok':profile.provider==='hermes'?'hermes':'claude';
  const unavailable=(reason:string)=>unavailableAgentAccount(provider,reason);
  if(!['claude','codex','antigravity','minimax','zcode','grok','hermes'].includes(profile.provider))return {...unavailable('PROVIDER_UNSUPPORTED'),status:'unsupported'};
  const preview=previewAgentProfile(profile,nodes);
  const {revision:_revision,created_at:_createdAt,updated_at:_updatedAt,archived_at:_archivedAt,...input}=profile;
  const selected=agentProfileSchema.parse({...input,executable:preview.executable});
  if(profile.node_id==='local')return provider==='antigravity'?readAntigravityAccount(selected,signal):provider==='minimax'?readMinimaxAccount(selected,signal):provider==='zcode'?readZcodeAccount({executable:selected.executable,executable_args:selected.executable_args,environment_keys:selected.environment_keys,native_config:selected.native_config?.kind==='zcode'?selected.native_config:null},signal):provider==='grok'?readGrokAccount({provider:'grok',executable:selected.executable,executable_args:selected.executable_args,environment_keys:selected.environment_keys,nativeConfig:selected.native_config?.kind==='grok'?selected.native_config:null,signal}):provider==='hermes'?readHermesAccount({provider:'hermes',executable:selected.executable,executable_args:selected.executable_args,environment_keys:selected.environment_keys,nativeConfig:selected.native_config?.kind==='hermes'?selected.native_config:null,signal}):provider==='codex'?readCodexAccount(selected,signal):readClaudeAccount(selected,signal);
  // Viewing account details must never reconnect a deliberately disconnected node.
  if(!nodes.get(profile.node_id).connected)return unavailable('NODE_NOT_CONNECTED');
  const config=nodes.config(profile.node_id);
  const bundle=await readRemoteBundleText('crossnode-agent-diagnostics.mjs',new URL('../../../dist/remote/crossnode-agent-diagnostics.mjs',import.meta.url));
  if(Buffer.byteLength(bundle)>4*1024*1024)return unavailable('ACCOUNT_READER_UNAVAILABLE');
  const digest=createHash('sha256').update(bundle).digest('hex');
  const compressed=compressedAccountRunner(bundle);
  const compressedB64=compressed.payload.toString('base64');
  const profileB64=Buffer.from(JSON.stringify(selected)).toString('base64');
  const asciiStdinRunner=`import {brotliDecompressSync} from 'node:zlib';
import {spawn} from 'node:child_process';
const source=brotliDecompressSync(Buffer.from(${JSON.stringify(compressedB64)},'base64'),{maxOutputLength:4194304});
const child=spawn(process.execPath,['--input-type=module','-',...process.argv.slice(2)],{stdio:['pipe','inherit','inherit']});
child.once('error',()=>{process.exitCode=1;});
child.once('exit',code=>{process.exitCode=code??1;});
child.stdin.on('error',()=>{});child.stdin.end(source);`;
  signal=signal?AbortSignal.any([signal,AbortSignal.timeout(30000)]):AbortSignal.timeout(30000);
  type AccountReply=AgentAccount|'fallback'|{cache_status:'missing'|'unavailable'};
  const execMode=async(useWindowsLogon:boolean,mode:'cached_probe'|'cached_populate'|'inline'):Promise<AccountReply>=>{
    const nodeArgs=mode==='inline'&&!useWindowsLogon
      ?['--input-type=module','--eval',compressed.bootstrap,'--','--profile-base64',profileB64,'--account']
      :['--input-type=module','-','--profile-base64',profileB64,'--account'];
    const payload=mode==='cached_probe'
      ?cachedAccountBootstrap(digest)
      :mode==='cached_populate'
        ?cachedAccountBootstrap(digest,compressedB64)
        :useWindowsLogon?asciiStdinRunner:compressed.payload;
    const {channel,usedWindowsLogon}=await execRemoteNodeChannel(nodes,profile.node_id,nodeArgs,{useWindowsLogon,signal});
    return new Promise(resolve=>{
      const chunks:Buffer[]=[];let total=0,settled=false;
      const finish=(result:AccountReply)=>{if(settled)return;settled=true;signal!.removeEventListener('abort',abort);resolve(result);};
      const abort=()=>{finish(unavailable('ACCOUNT_READ_TIMEOUT'));channel.close();};
      signal!.addEventListener('abort',abort,{once:true});
      channel.on('data',(chunk:Buffer)=>{total+=chunk.length;if(total>65536){finish(unavailable('ACCOUNT_READ_LIMIT'));channel.close();}else chunks.push(Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk));});
      channel.stderr.resume();
      channel.once('error',()=>finish(unavailable('ACCOUNT_READ_FAILED')));
      channel.once('close',(code:number|null)=>{
        const output=Buffer.concat(chunks).toString('utf8');
        if(usedWindowsLogon&&code===WINDOWS_LOGON_EXEC_FAILED_EXIT&&!output.trim())return finish('fallback');
        if(code!==0)return finish(unavailable('ACCOUNT_READ_FAILED'));
        try{
          const raw=JSON.parse(output);
          if(raw?.cache_status==='missing'||raw?.cache_status==='unavailable')return finish({cache_status:raw.cache_status});
          const value=agentAccountSchema.parse(raw);
          const expectedSource=provider==='codex'?'codex_account_read':provider==='antigravity'?'antigravity_acp':provider==='minimax'?'minimax_acp':provider==='zcode'?'zcode_cli':provider==='grok'?'grok_acp':provider==='hermes'?'hermes_acp':'claude_auth_status';
          finish(value.source===expectedSource?value:unavailable('ACCOUNT_PROVIDER_CHANGED'));
        }catch{finish(unavailable('ACCOUNT_READ_INVALID'));}
      });
      if(signal!.aborted)abort();else channel.end(payload);
    });
  };
  let logonAllowed=provider==='antigravity'&&config.remote_platform==='windows';
  const runMode=async(mode:'cached_probe'|'cached_populate'|'inline')=>{
    const first=await execMode(logonAllowed,mode);
    if(first==='fallback'){
      logonAllowed=false;
      return await execMode(false,mode);
    }
    return first;
  };
  let result=await runMode('cached_probe');
  if(typeof result==='object'&&'cache_status' in result&&result.cache_status==='missing'&&!signal.aborted){
    result=await runMode('cached_populate');
  }
  if(typeof result==='object'&&'cache_status' in result&&!signal.aborted){
    result=await runMode('inline');
  }
  return result==='fallback'||'cache_status' in result?unavailable('ACCOUNT_READ_FAILED'):result;
}
