import type { Client, ClientChannel, SFTPWrapper } from 'ssh2';

type Ssh2Namespace = typeof import('ssh2');
let ssh2Module: Promise<Ssh2Namespace> | undefined;
export function loadSsh2(): Promise<Ssh2Namespace> {
  return (ssh2Module ??= import('ssh2').then((mod) => {
    const ns = mod as Ssh2Namespace & { default?: Ssh2Namespace };
    return ns.Client ? ns : (ns.default ?? ns);
  }));
}
import { createConnection, createServer as createTcpServer, type Socket } from 'node:net';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { fail, id, CrossnodeError } from '../../contracts/src/index.ts';
import { canonical, hash } from '../../p0-host/src/hash.ts';
import { isClientInstanceId } from './client-instance.ts';
import {SshPool,sshPoolPolicySchema} from './ssh-pool.ts';
import {sshProgressConnectOptions} from './ssh-health.ts';
import { openConfiguredSshTunnel } from './ssh-http-proxy.ts';
import type {SshPoolPolicy} from './ssh-pool.ts';
import {markRequestRejected} from '../../contracts/src/request-outcome.ts';
import { recoverNodes } from './node-recovery.ts';
import { sshTransportClose } from './runtime-transport-loss.ts';
import type { SshTransportClose } from './runtime-transport-loss.ts';
import { parseWindowsLogonAccount } from './windows-logon-exec.ts';
import type { DatabaseSync } from 'node:sqlite';
import type {
  CredentialVault,
  CredentialBinding,
  CredentialStatus,
} from '../../connection-service/src/credential-vault.ts';
const posixPath = (s: string) => /^\/[a-zA-Z0-9_./-]+$/.test(s) && !s.split('/').includes('..') && !s.endsWith('/');
const windowsPath = (s: string) => /^[A-Za-z]:\/(?:[^<>:"\\|?*\x00-\x1f/]+\/)*[^<>:"\\|?*\x00-\x1f/]+$/.test(s) &&
  !s.split('/').some(part => part === '.' || part === '..' || /[ .]$/.test(part));
const remotePath = z.string().min(1).max(1024);
const nodeBaseSchema = z
  .object({
    id,
    name: z.string().min(1).max(100),
    host: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.:-]{0,252}$/),
    port: z.number().int().min(1).max(65535).default(22),
    username: z.string().min(1).max(256),
    host_key_sha256: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
    private_key_file: z.string().optional(),
    execution_user: z.string().optional(),
    remote_platform: z.enum(['windows', 'linux']).optional(),
    remote_root: remotePath,
    remote_node: remotePath.default('/usr/bin/node'),
    remote_claude: remotePath.optional(),
    remote_codex: remotePath.optional(),
    remote_dsh: remotePath.optional(),
    remote_minimax: remotePath.optional(),
    remote_zcode: remotePath.optional(),
    remote_grok: remotePath.optional(),
    remote_hermes: remotePath.optional(),
  })
  .strict();
const validateNodePlatform = (config: z.infer<typeof nodeBaseSchema>, ctx: z.RefinementCtx) => {
  const windows = config.remote_platform === 'windows';
  const account = windows ? /^[^/\x00-\x1f]{1,256}$/ : /^[a-zA-Z_][a-zA-Z0-9_-]{0,50}$/;
  for (const field of ['username', 'execution_user'] as const) {
    if (config[field] !== undefined && !account.test(config[field]!))
      ctx.addIssue({ code: 'custom', path: [field], message: 'Invalid remote account name.' });
  }
  if (windows && config.execution_user && config.execution_user !== config.username)
    ctx.addIssue({ code: 'custom', path: ['execution_user'], message: 'Windows nodes use the SSH login account as execution user.' });
  for (const field of ['remote_root', 'remote_node', 'remote_claude', 'remote_codex', 'remote_dsh', 'remote_minimax', 'remote_zcode', 'remote_grok', 'remote_hermes'] as const) {
    if (config[field] !== undefined && !(windows ? windowsPath(config[field]!) : posixPath(config[field]!)))
      ctx.addIssue({ code: 'custom', path: [field], message: windows ? 'Expected an absolute Windows path.' : 'Expected an absolute POSIX path.' });
  }
};
export const nodeSchema = nodeBaseSchema.superRefine(validateNodePlatform);
export type NodeConfig = z.infer<typeof nodeSchema>;
export type RuntimeReadiness = {
  state:'unchecked'|'checking'|'ready'|'failed';
  user?:string;directory?:string;checked_at?:string;
  phase?:'checking'|'uploading'|'verifying'|'connecting';
  /** Desired/installed identify the full component set; running identifies the control service. */
  desired_version?:string;installed_version?:string;running_version?:string;
  service_epoch?:string;bundle_directory?:string;
  error?:{code:string;message:string};
};
export const nodeUpdateSchema = nodeBaseSchema
  .omit({ id: true })
  .extend({
    node_id: id,
    expected_revision: z.number().int().min(1),
    confirm_identity_change: z.boolean().default(false),
  })
  .strict().superRefine((value, ctx) => validateNodePlatform({ ...value, id: value.node_id }, ctx));
export const nodeIdentityFields = [
  'host',
  'port',
  'username',
  'host_key_sha256',
  'execution_user',
] as const;
const definedEntries = <T extends Record<string, unknown>>(value: T) =>
  Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
export function nodeRuntimeHash(config: NodeConfig) {
  const { id, name, private_key_file, ...runtime } = config;
  return hash(canonical(definedEntries(runtime)));
}
/** Per-client CNS control-service binding (`sha256:<64-hex>`). Isolates each
 * Coordinator installation onto its own remote CNS daemon/socket while leaving
 * `nodeRuntimeHash(config)` unchanged for persisted sessions and durable turns. */
export function cnsControlBinding(config: NodeConfig, clientInstanceId: string): string {
  return hash(canonical({ runtime_hash: nodeRuntimeHash(config), client_id: clientInstanceId }));
}
/** Derive the CNS control binding for a `Nodes` manager. Every real `Nodes`
 * instance binds per `clientInstanceId`; partial unit-test mocks lacking both
 * `controlBinding` and `clientInstanceId` fall back to `nodeRuntimeHash`. */
export function nodeControlBinding(nodes: Nodes, config: NodeConfig): string {
  const candidate = nodes as Partial<Pick<Nodes, 'controlBinding' | 'clientInstanceId'>>;
  if (typeof candidate.controlBinding === 'function') {
    return candidate.controlBinding.call(nodes, config);
  }
  if (typeof candidate.clientInstanceId === 'string' && candidate.clientInstanceId.length > 0) {
    return cnsControlBinding(config, candidate.clientInstanceId);
  }
  return nodeRuntimeHash(config);
}
/** Compare two node configs while ignoring `host_key_sha256` (and optionally unrelated provider paths). */
export function sameNodeRuntimeIgnoringHostKey(
  previous: NodeConfig,
  current: NodeConfig,
  provider?: string,
) {
  const runtime = (config: NodeConfig) => {
    const { id, name, private_key_file, host_key_sha256: _hostKey, ...value } = config;
    if (provider && ['codex', 'claude', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok', 'hermes'].includes(provider)) {
      for (const candidate of ['codex', 'claude', 'dsh', 'minimax', 'zcode', 'grok', 'hermes'])
        if (candidate !== provider) delete value[('remote_' + candidate) as 'remote_codex' | 'remote_claude' | 'remote_dsh' | 'remote_minimax' | 'remote_zcode' | 'remote_grok' | 'remote_hermes'];
    }
    return definedEntries(value);
  };
  return previous.id === current.id && canonical(runtime(previous)) === canonical(runtime(current));
}

/** Keep the global persisted fingerprint intact; compare only this provider's runtime paths. */
export function sameNodeRuntimeForProvider(
  previous: NodeConfig,
  current: NodeConfig,
  provider: string,
  options?: { allowHostKeyRotation?: boolean },
) {
  if (options?.allowHostKeyRotation) {
    return ['codex', 'claude', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok'].includes(provider) &&
      sameNodeRuntimeIgnoringHostKey(previous, current, provider);
  }
  const runtime = (config: NodeConfig) => {
    const { id, name, private_key_file, ...value } = config;
    for (const candidate of ['codex', 'claude', 'dsh', 'minimax', 'zcode', 'grok', 'hermes'])
      if (candidate !== provider) delete value[('remote_' + candidate) as 'remote_codex' | 'remote_claude' | 'remote_dsh' | 'remote_minimax' | 'remote_zcode' | 'remote_grok' | 'remote_hermes'];
    return definedEntries(value);
  };
  return ['codex', 'claude', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok'].includes(provider) &&
    previous.id === current.id && canonical(runtime(previous)) === canonical(runtime(current));
}

/** Match an observed remote execution user against the configured node user.
 * Windows `os.userInfo().username` returns the bare account name (case-insensitive)
 * even when the node was configured as `DOMAIN\\user` or `.\\user`. */
export function sameRemoteExecutionUser(actual: unknown, expected: string, platform?: 'linux' | 'windows'): boolean {
  if (typeof actual !== 'string') return false;
  if (platform !== 'windows') return actual === expected;
  const left = actual.toLowerCase(), right = expected.toLowerCase();
  return left === right ||
    (right.includes('\\') && !left.includes('\\') && left === right.split('\\').at(-1));
}

/** Old snapshots retain their exact hash; only verified unrelated path changes (or
 * explicitly owner-confirmed host-key-only rotations) are accepted. */
export function nodeRuntimeMatches(
  recorded: { node_id: string; node_runtime_hash?: string | null },
  snapshot: unknown,
  current: NodeConfig,
  provider: string,
  options?: { allowHostKeyRotation?: boolean },
): boolean {
  if (recorded.node_id !== current.id) return false;
  if (recorded.node_runtime_hash === nodeRuntimeHash(current)) return true;
  const previous = nodeSchema.safeParse(snapshot);
  return previous.success && previous.data.id === recorded.node_id &&
    nodeRuntimeHash(previous.data) === recorded.node_runtime_hash &&
    sameNodeRuntimeForProvider(previous.data, current, provider, options);
}

/** Match a persisted durable runtime's `node_runtime_hash` against `current`,
 * allowing owner-confirmed `host_key_sha256`-only rotations recorded on `nodes`. */
export function durableNodeRuntimeMatches(
  nodes: Pick<Nodes, 'config'> & Partial<Pick<Nodes, 'isConfirmedHostKeyRotation'>>,
  nodeId: string,
  recordedHash: string | null | undefined,
  current?: NodeConfig,
): boolean {
  if (!recordedHash) return false;
  const config = current ?? nodes.config(nodeId);
  if (recordedHash === nodeRuntimeHash(config)) return true;
  return (
    typeof nodes.isConfirmedHostKeyRotation === 'function' &&
    nodes.isConfirmedHostKeyRotation(nodeId, recordedHash, { current: config })
  );
}
export function publicNodeConfig(config: NodeConfig) {
  const { private_key_file, ...publicConfig } = config;
  return publicConfig;
}
export const credentialSchema = z
  .object({
    password: z.string().min(1).max(1000).optional(),
    passphrase: z.string().min(1).max(1000).optional(),
  })
  .strict();
export function resolvePrivateKeyFilePath(filePath: string, homeDir = os.homedir()): string {
  let trimmed = filePath.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}
export async function readPrivateKeyFile(filePath: string, homeDir = os.homedir()): Promise<Buffer> {
  const resolved = resolvePrivateKeyFilePath(filePath, homeDir);
  if (!resolved) {
    throw new CrossnodeError('SSH_PRIVATE_KEY_NOT_FOUND', 'SSH private key file was not found on this computer.');
  }
  try {
    return await fs.readFile(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new CrossnodeError(
        'SSH_PRIVATE_KEY_NOT_FOUND',
        'SSH private key file was not found on this computer.',
      );
    }
    throw new CrossnodeError(
      'SSH_PRIVATE_KEY_UNREADABLE',
      'SSH private key file could not be read on this computer.',
    );
  }
}
export function nodeCredentialBinding(config: NodeConfig): CredentialBinding {
  return {
    host: config.host,
    port: config.port,
    username: config.username,
    host_key_sha256: config.host_key_sha256,
    ...(config.execution_user ? { execution_user: config.execution_user } : {}),
    ...(config.private_key_file
      ? { private_key_file: path.resolve(resolvePrivateKeyFilePath(config.private_key_file)) }
      : {}),
  };
}
export function nodeTransportIdentity(config:NodeConfig){const binding=nodeCredentialBinding(config);return canonical({...binding,host:binding.host.toLowerCase()});}
interface CredentialSaveResult {
  saved: boolean;
  reason?:
    | 'RECONNECT_REQUIRED'
    | 'NO_CREDENTIALS_TO_SAVE'
    | 'CREDENTIAL_STORAGE_UNSUPPORTED'
    | 'CREDENTIAL_STORAGE_UNAVAILABLE';
}
export type NodeCredentialStatus = Omit<CredentialStatus, 'reason'> & {
  reason?: CredentialStatus['reason'] | 'NOT_CONFIGURED';
};
export const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
export const windowsPowerShell = (script: string) => 'powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ' +
  Buffer.from("$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding; " + script, 'utf16le').toString('base64');
const psQuote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
export function remoteCommand(config: NodeConfig, args: string[]) {
  if (config.remote_platform === 'windows') {
    // Windows PowerShell 5.1 rebuilds a native command line. Escape embedded
    // quotes for CommandLineToArgvW, preserve empty values, and double trailing
    // backslashes when PowerShell adds enclosing quotes around whitespace.
    const native = args.map(value => {
      let argument = value.replace(/(\\*)"/g, '$1$1\\"');
      if (/\s/.test(argument)) argument = argument.replace(/(\\+)$/, '$1$1');
      return psQuote(argument || '""');
    }).join(' ');
    return windowsPowerShell(`& ${psQuote(config.remote_node)} ${native}; if ($null -eq $LASTEXITCODE) { exit 1 }; exit $LASTEXITCODE`);
  }
  const command = [config.remote_node, ...args].map(shellQuote).join(' ');
  return (
    'exec ' +
    (config.execution_user && config.execution_user !== config.username
      ? 'runuser -u ' + shellQuote(config.execution_user) + ' -- '
      : '') +
    command
  );
}
/**
 * On Win32-OpenSSH (`sshd -> cmd -> powershell -> node`), a multiplexed channel
 * can occasionally drop stdin EOF even after all bytes are delivered, leaving
 * `node -` hung forever. Frame stdin by explicit byte length + SHA-256 so the
 * remote bootstrap stops reading the instant all bytes arrive, feeds a local
 * pipe to the target Node process, and exits cleanly without waiting for SSH EOF.
 */
export function windowsFramedNodeStdinCommand(
  config: NodeConfig,
  nodeArgs: string[],
  payload: string | Buffer,
  timeoutMs = 20000,
): { command: string; payload: Buffer; evalScript: string } {
  const bodyBytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  // Put nodeArgs on the first newline-delimited JSON line inside the SHA-256
  // framed stdin packet so the PowerShell -EncodedCommand stays compact and
  // constant-length regardless of argument size, and never waits for SSH EOF.
  const header = Buffer.from(JSON.stringify(nodeArgs) + '\n', 'utf8');
  const packet = Buffer.concat([header, bodyBytes]);
  const digest = createHash('sha256').update(packet).digest('hex');
  const guardMs = Math.max(5000, Math.min(60000, timeoutMs));
  const evalScript =
    `const c=require('node:crypto'),cp=require('node:child_process');` +
    `const len=${packet.length},dig='${digest}',b=[];let n=0,s=0;` +
    `const t=setTimeout(()=>process.exit(124),${guardMs});` +
    `const go=()=>{if(s)return;s=1;clearTimeout(t);process.stdin.pause();process.stdin.destroy();` +
    `const p=Buffer.concat(b,len);if(p.length!==len||c.createHash('sha256').update(p).digest('hex')!==dig)process.exit(1);` +
    `const i=p.indexOf(10);if(i<0)process.exit(1);` +
    `const ch=cp.spawn(process.execPath,JSON.parse(p.subarray(0,i).toString('utf8')),{stdio:['pipe','inherit','inherit'],windowsHide:true});` +
    `ch.once('error',()=>process.exit(1));ch.once('exit',x=>process.exit(x??1));` +
    `ch.stdin.on('error',()=>{});ch.stdin.end(p.subarray(i+1));};` +
    `process.stdin.on('data',d=>{b.push(d);n+=d.length;if(n>=len)go();});` +
    `process.stdin.once('end',()=>{if(!s)process.exit(1);});` +
    `process.stdin.once('error',()=>{if(!s)process.exit(1);});`;
  return { command: remoteCommand(config, ['-e', evalScript]), payload: packet, evalScript };
}
// Only fixed messages cross the API boundary; raw SSH errors may contain private data.
export function sshConnectionFailure(error: unknown, hostKeyMismatch = false) {
  const info = error as { code?: string; level?: string } | undefined;
  if (hostKeyMismatch)
    return new CrossnodeError(
      'SSH_HOST_KEY_MISMATCH',
      'Server host key does not match the pinned fingerprint. Connection rejected; do not disable verification.',
    );
  if (info?.level === 'client-authentication')
    return new CrossnodeError(
      'SSH_AUTH_FAILED',
      'SSH server rejected the supplied credentials. Verify the root password and whether password login is allowed.',
    );
  if (info?.code === 'ETIMEDOUT' || info?.level === 'client-timeout')
    return new CrossnodeError('SSH_TIMEOUT', 'SSH connection or handshake timed out.');
  if (info?.code === 'ECONNREFUSED')
    return new CrossnodeError('SSH_CONNECTION_REFUSED', 'Server refused the SSH connection.');
  if (['ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN'].includes(info?.code ?? ''))
    return new CrossnodeError(
      'SSH_NETWORK_UNREACHABLE',
      'SSH host could not be reached or resolved.',
    );
  if (info?.code === 'ECONNRESET')
    return new CrossnodeError(
      'SSH_CONNECTION_RESET',
      'SSH connection was reset before authentication completed.',
    );
  return new CrossnodeError(
    'SSH_CONNECT_FAILED',
    'SSH connection closed or failed before authentication completed.',
  );
}
const RUNTIME_RECONNECT_RETRYABLE = new Set([
  'SSH_TIMEOUT',
  'SSH_CONNECTION_REFUSED',
  'SSH_NETWORK_UNREACHABLE',
  'SSH_CONNECTION_RESET',
  'SSH_CONNECT_FAILED',
  'SERVICE_UNAVAILABLE',
  'DISCONNECTED',
]);
const DEFAULT_RUNTIME_RECONNECT_DELAYS_MS = [2_000, 5_000, 10_000, 20_000, 30_000, 60_000];
const SAFE_DIAGNOSTIC_TOKEN = /^[A-Za-z0-9_.-]{1,64}$/;
export type NodeTransportEvent = {
  node_id: string;
  kind:
    | 'transport_error'
    | 'unexpected_disconnect'
    | 'reconnect_scheduled'
    | 'runtime_connected'
    | 'reconnect_succeeded'
    | 'reconnect_stopped';
  phase?: string;
  code?: string;
  level?: string;
  attempt?: number;
  delay_ms?: number;
};

export class Nodes {
  readonly clientInstanceId: string;
  controlBinding(config: NodeConfig): string {
    return cnsControlBinding(config, this.clientInstanceId);
  }
  validateRuntimeReadiness?: (id:string,value:RuntimeReadiness)=>boolean;
  private runtimeReadiness = new Map<string,{binding:string;value:RuntimeReadiness}>();
  setRuntimeReadiness(id:string,value:RuntimeReadiness,binding=nodeRuntimeHash(this.config(id))){
    if(nodeRuntimeHash(this.config(id))!==binding)return;
    this.runtimeReadiness.set(id,{binding,value});
  }
  db: DatabaseSync;
  live = new Map<string, Client>();
  isInUse: (id: string) => boolean = () => false;
  onDisconnect: (id: string) => void = () => {};
  onConnect: (id: string) => void = () => {};
  onTransportEvent?: (event: NodeTransportEvent) => void;
  beforeAutomaticConnect?:(id:string,signal?:AbortSignal)=>Promise<void>;
  /** Only the local Owner's Coordinator opts into persistent authentication. */
  credentialVault?: CredentialVault;
  private connecting = new Set<string>();
  private generations = new Map<string, number>();
  private pools=new Map<string,SshPool>();
  private execOwners=new WeakMap<ClientChannel,{nodeId:string;client:Client;pool?:SshPool}>();
  private poolSecrets=new Map<string,{password?:string;passphrase?:string}>();
  private ensuring=new Map<string,Promise<unknown>>();
  private disabled=new Set<string>();
  private attempts=new Map<string,AbortController>();
  private closed=false;
  private recoveryAbort = new AbortController();
  private recovery?: Promise<void>;
  private autoReconnectEnabled = false;
  private readonly reconnectDelaysMs: number[];
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private reconnectAborts = new Map<string, AbortController>();
  private reconnectAttempts = new Map<string, number>();
  constructor(db: DatabaseSync, options?: { clientInstanceId?: string; reconnectDelaysMs?: number[] }) {
    if (options?.clientInstanceId !== undefined && !isClientInstanceId(options.clientInstanceId)) {
      fail('INVALID_CONFIG', 'Client instance ID must be a valid UUID.');
    }
    this.clientInstanceId = options?.clientInstanceId?.toLowerCase() ?? randomUUID();
    this.reconnectDelaysMs =
      options?.reconnectDelaysMs?.length
        ? options.reconnectDelaysMs.map((ms) => Math.max(10, Math.floor(ms)))
        : DEFAULT_RUNTIME_RECONNECT_DELAYS_MS;
    this.db = db;
    db.exec(
      'CREATE TABLE IF NOT EXISTS nodes(id TEXT PRIMARY KEY,config_json TEXT NOT NULL,created_at TEXT NOT NULL)',
    );
    db.exec('CREATE TABLE IF NOT EXISTS retired_nodes(id TEXT PRIMARY KEY)');
    db.exec('CREATE TABLE IF NOT EXISTS node_pool_policies(node_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,policy_json TEXT NOT NULL)');
    db.exec("CREATE TABLE IF NOT EXISTS node_connection_intent(node_id TEXT PRIMARY KEY,manually_stopped INTEGER NOT NULL)");
    db.exec('CREATE TABLE IF NOT EXISTS node_pending_trust(node_id TEXT PRIMARY KEY,source TEXT NOT NULL,created_at TEXT NOT NULL)');
    for(const row of db.prepare('SELECT node_id FROM node_connection_intent WHERE manually_stopped=1').all())this.disabled.add(String(row.node_id));
    if (
      !db
        .prepare('PRAGMA table_info(nodes)')
        .all()
        .some((r) => r.name === 'revision')
    )
      db.exec('ALTER TABLE nodes ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');
    db.exec(`CREATE TABLE IF NOT EXISTS node_revisions(node_id TEXT NOT NULL,revision INTEGER NOT NULL,
      config_json TEXT NOT NULL,changed_fields_json TEXT NOT NULL,identity_changed INTEGER NOT NULL,
      created_at TEXT NOT NULL,PRIMARY KEY(node_id,revision));
      CREATE TABLE IF NOT EXISTS node_grant_revocations(project_id TEXT NOT NULL,grant_id TEXT NOT NULL,
      PRIMARY KEY(project_id,grant_id));`);
    // Preserve the original configuration before the first edit, including legacy nodes.
    db.exec(`INSERT OR IGNORE INTO node_revisions
      SELECT id,revision,config_json,'[]',0,created_at FROM nodes`);
  }
  register(input: unknown) {
    const config = nodeSchema.parse(input);
    if (
      this.db.prepare('SELECT 1 FROM nodes WHERE id=?').get(config.id) ||
      this.db.prepare('SELECT 1 FROM retired_nodes WHERE id=?').get(config.id)
    )
      fail('VERSION_CONFLICT', 'Node ID is already registered.');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const now = new Date().toISOString();
      this.db
        .prepare('INSERT INTO nodes(id,config_json,created_at) VALUES(?,?,?)')
        .run(config.id, JSON.stringify(config), now);
      this.db
        .prepare('INSERT INTO node_revisions VALUES(?,?,?,?,?,?)')
        .run(config.id, 1, JSON.stringify(config), '[]', 0, now);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.get(config.id);
  }
  config(id: string) {
    const row = this.db.prepare('SELECT config_json FROM nodes WHERE id=?').get(id);
    if (!row) fail('NOT_FOUND', 'Node not found.');
    return nodeSchema.parse(JSON.parse(String(row.config_json)));
  }
  markPendingTrust(id: string, source: string): void {
    this.config(id);
    if (typeof source !== 'string' || source.trim().length === 0) {
      fail('INVALID_REQUEST', 'Pending trust source must be non-empty.');
    }
    this.db
      .prepare(
        'INSERT INTO node_pending_trust(node_id,source,created_at) VALUES(?,?,?) ON CONFLICT(node_id) DO UPDATE SET source=excluded.source,created_at=excluded.created_at',
      )
      .run(id, source.trim(), new Date().toISOString());
  }
  hasPendingTrust(id: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM node_pending_trust WHERE node_id=?').get(id));
  }
  clearPendingTrust(id: string): void {
    this.db.prepare('DELETE FROM node_pending_trust WHERE node_id=?').run(id);
  }
  get(id: string) {
    const { private_key_file, ...config } = this.config(id);
    const readiness=this.runtimeReadiness.get(id);
    return {
      ...config,
      // Empty is an explicit unconfigured value for older owner-side form DTOs.
      remote_claude: config.remote_claude ?? '',
      // A local path reference is needed to prefill the owner-side editor. Never key bytes.
      private_key_file: private_key_file ?? null,
      revision: Number(this.db.prepare('SELECT revision FROM nodes WHERE id=?').get(id)!.revision),
      authentication: private_key_file ? 'private_key_reference' : 'ephemeral_password',
      connected: this.live.has(id),
      manually_stopped: this.disabled.has(id),
      pending_trust: this.hasPendingTrust(id),
      runtime_readiness:readiness?.binding===nodeRuntimeHash(this.config(id))
        ? this.live.has(id) && (readiness.value.state!=='ready' || this.validateRuntimeReadiness?.(id,readiness.value)!==false)
          ? readiness.value : { ...readiness.value, state:'unchecked' as const, phase:undefined, service_epoch:undefined }
        : {state:'unchecked' as const},
    };
  }
  history(id: string, limit = 20) {
    return this.db
      .prepare('SELECT * FROM node_revisions WHERE node_id=? ORDER BY revision DESC LIMIT ?')
      .all(id, limit)
      .map((row) => ({
        revision: Number(row.revision),
        config: publicNodeConfig(nodeSchema.parse(JSON.parse(String(row.config_json)))),
        changed_fields: JSON.parse(String(row.changed_fields_json)) as string[],
        identity_changed: Boolean(row.identity_changed),
        created_at: String(row.created_at),
      }));
  }
  update(input: unknown) {
    let committed = false;
    try {
      const { node_id, expected_revision, confirm_identity_change, ...fields } =
        nodeUpdateSchema.parse(input);
      const previous = this.config(node_id),
        next = nodeSchema.parse({ ...fields, id: node_id });
      if (this.get(node_id).revision !== expected_revision)
        fail('VERSION_CONFLICT', 'Node configuration changed. Reload it before saving your draft.');
      const changed = [...new Set([...Object.keys(previous), ...Object.keys(next)])].filter(
        (key) => next[key as keyof NodeConfig] !== previous[key as keyof NodeConfig],
      ) as Array<keyof NodeConfig>;
      if (!changed.length) {
        committed = true;
        return this.get(node_id);
      }
      const connectionChanged = changed.some((key) => key !== 'name');
      if (
        connectionChanged &&
        (this.live.has(node_id) ||
          this.connecting.has(node_id) ||
          this.isInUse(node_id) ||
          (this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_sessions'").get() &&
            this.db
              .prepare(
                "SELECT 1 FROM agent_sessions WHERE node_id=? AND status IN ('accepted','preparing','running','cancelling')",
              )
              .get(node_id)))
      )
        fail(
          'BUSY',
          'Disconnect this node and finish active sessions before changing its connection configuration.',
        );
      const identityChanged = nodeIdentityFields.some((key) => previous[key] !== next[key]);
      if (identityChanged && !confirm_identity_change)
        fail(
          'NODE_IDENTITY_CONFIRMATION_REQUIRED',
          'Confirm the changed server identity and verify its fingerprint before saving.',
        );
      const runtimeChanged = nodeRuntimeHash(previous) !== nodeRuntimeHash(next);
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const result = this.db
          .prepare('UPDATE nodes SET config_json=?,revision=revision+1 WHERE id=? AND revision=?')
          .run(JSON.stringify(next), node_id, expected_revision);
        if (result.changes !== 1)
          fail('VERSION_CONFLICT', 'Node configuration changed. Reload before saving.');
        this.db
          .prepare('INSERT INTO node_revisions VALUES(?,?,?,?,?,?)')
          .run(
            node_id,
            expected_revision + 1,
            JSON.stringify(next),
            JSON.stringify(changed),
            Number(identityChanged),
            new Date().toISOString(),
          );
        if (
          runtimeChanged &&
          this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_sessions'").get()
        ) {
          const unaffected = ['codex', 'claude', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok'].filter(provider =>
            sameNodeRuntimeForProvider(previous, next, provider));
          this.db.prepare(
            'INSERT OR IGNORE INTO node_grant_revocations SELECT project_id,grant_id FROM agent_sessions WHERE node_id=?' +
            (unaffected.length ? ' AND provider NOT IN (' + unaffected.map(() => '?').join(',') + ')' : ''),
          ).run(node_id, ...unaffected);
        }
        this.db.exec('COMMIT');
        committed = true;
      } catch (error) {
        try { this.db.exec('ROLLBACK'); } catch { /* Transaction already rolled back. */ }
        throw error;
      }
      return this.get(node_id);
    } catch (error) {
      if (!committed) markRequestRejected(error);
      throw error;
    }
  }
  /** True iff `recordedHash` matches an earlier committed revision of `nodeId`,
   * `current` matches the latest committed revision, every identity transition
   * between them was an owner-confirmed `host_key_sha256`-only rotation, and all
   * other runtime fields (optionally scoped to `provider`) are identical. */
  isConfirmedHostKeyRotation(
    nodeId: string,
    recordedHash: string | null | undefined,
    options?: { current?: NodeConfig; provider?: string },
  ): boolean {
    if (!recordedHash) return false;
    const current = options?.current ?? this.config(nodeId);
    const currentHash = nodeRuntimeHash(current);
    if (current.id !== nodeId || recordedHash === currentHash) return false;
    const rows = this.db
      .prepare(
        'SELECT revision,config_json,changed_fields_json,identity_changed FROM node_revisions WHERE node_id=? ORDER BY revision ASC',
      )
      .all(nodeId);
    if (!rows.length) return false;
    const latestParsed = nodeSchema.safeParse(JSON.parse(String(rows[rows.length - 1]!.config_json)));
    if (!latestParsed.success || nodeRuntimeHash(latestParsed.data) !== currentHash) return false;
    let startIndex = -1;
    let startConfig: NodeConfig | undefined;
    for (let i = rows.length - 1; i >= 0; i--) {
      const parsed = nodeSchema.safeParse(JSON.parse(String(rows[i]!.config_json)));
      if (parsed.success && nodeRuntimeHash(parsed.data) === recordedHash) {
        startIndex = i;
        startConfig = parsed.data;
        break;
      }
    }
    if (startIndex < 0 || !startConfig) return false;
    let sawHostKeyRotation = false;
    for (let i = startIndex + 1; i < rows.length; i++) {
      const row = rows[i]!;
      let changed: unknown;
      try {
        changed = JSON.parse(String(row.changed_fields_json));
      } catch {
        return false;
      }
      if (!Array.isArray(changed)) return false;
      const fields = changed.filter((f): f is string => typeof f === 'string');
      for (const field of fields) {
        if ((nodeIdentityFields as readonly string[]).includes(field) && field !== 'host_key_sha256') {
          return false;
        }
      }
      if (fields.includes('host_key_sha256')) {
        if (Number(row.identity_changed) !== 1) return false;
        sawHostKeyRotation = true;
      }
    }
    if (!sawHostKeyRotation) return false;
    return sameNodeRuntimeIgnoringHostKey(startConfig, current, options?.provider);
  }
  list() {
    return this.db
      .prepare('SELECT id FROM nodes ORDER BY created_at')
      .all()
      .map((r) => this.get(String(r.id)));
  }
  async credentialStatus(id: string): Promise<NodeCredentialStatus> {
    const config = this.config(id);
    if (!this.credentialVault)
      return {
        available: false as const,
        saved: false as const,
        protection: 'windows-dpapi-current-user' as const,
        reason: 'NOT_CONFIGURED' as const,
      };
    return this.credentialVault.status('nodes:' + id, nodeCredentialBinding(config));
  }
  async forgetCredentials(id: string) {
    const config = this.config(id);
    if (this.connecting.has(id))
      fail('BUSY', 'Wait for this connection attempt before forgetting saved authentication.');
    if (!this.credentialVault)
      fail(
        'CREDENTIAL_STORAGE_UNAVAILABLE',
        'Saved authentication is not configured for this node catalogue.',
      );
    return this.credentialVault.forget('nodes:' + id, nodeCredentialBinding(config));
  }
  async connect(
    id: string,
    input: unknown = {},
    signal?: AbortSignal,
    options: { remember_credentials?: boolean; use_saved_credentials?: boolean; confirm_pending_trust?: boolean } = {},
  ) {
    let effectsStarted = false;
    let activeClient: Client | undefined;
    let privateKey: Buffer | undefined;
    let socket: Socket | undefined;
    let credentials: z.infer<typeof credentialSchema> = {};
    let attempt: AbortController | undefined;
    let abort: (() => void) | undefined;
    let registeredConnecting = false;
    try {
      if (this.closed) fail('DISCONNECTED', 'Node manager has closed.');
      signal?.throwIfAborted();
      const parsedOptions = z
        .object({
          remember_credentials: z.boolean().default(false),
          use_saved_credentials: z.boolean().default(true),
          confirm_pending_trust: z.boolean().default(false),
        })
        .strict()
        .parse(options);
      credentials = credentialSchema.parse(input);
      const explicit = credentials.password !== undefined || credentials.passphrase !== undefined;
      if (this.live.has(id)) {
        credentials.password = undefined;
        credentials.passphrase = undefined;
        return {
          ...this.get(id),
          ...(parsedOptions.remember_credentials
            ? {
                credential_save: {
                  saved: false,
                  reason: 'RECONNECT_REQUIRED',
                } as CredentialSaveResult,
              }
            : {}),
        };
      }
      if (this.connecting.has(id))
        fail('BUSY', 'A connection attempt is already in progress for this node.');
      const config = this.config(id);
      if (this.hasPendingTrust(id) && !parsedOptions.confirm_pending_trust) {
        credentials.password = undefined;
        credentials.passphrase = undefined;
        throw new CrossnodeError(
          'HOST_TRUST_CONFIRMATION_REQUIRED',
          'This node was imported without probing the server. Confirm the server host and fingerprint before connecting.',
        );
      }
      attempt = new AbortController();
      this.attempts.set(id, attempt);
      let credentialSave: CredentialSaveResult | undefined;
      this.connecting.add(id);
      registeredConnecting = true;
      abort = () => activeClient?.destroy();
      attempt.signal.addEventListener('abort', abort, { once: true });
      const ssh2 = await loadSsh2();
      signal?.throwIfAborted();
      attempt.signal.throwIfAborted();
      const client = new ssh2.Client();
      activeClient = client;
      if (!explicit && parsedOptions.use_saved_credentials && this.credentialVault?.available) {
        const saved = await this.credentialVault.resolve(
          'nodes:' + id,
          nodeCredentialBinding(config),
        );
        if (saved) {
          Object.assign(credentials, saved);
          saved.password = undefined;
          saved.passphrase = undefined;
        }
      }
      signal?.throwIfAborted();
      attempt.signal.throwIfAborted();
      privateKey = config.private_key_file ? await readPrivateKeyFile(config.private_key_file) : undefined;
      if (!privateKey && !credentials.password)
        fail(
          'AUTH_REQUIRED',
          'Provide SSH authentication or save it locally after a verified connection.',
        );
      signal?.addEventListener('abort', abort, { once: true });
      const transportSignal = signal ? AbortSignal.any([signal, attempt.signal]) : attempt.signal;
      socket = await openConfiguredSshTunnel(config.host, config.port, transportSignal);
      transportSignal.throwIfAborted();
      const generation = this.nextGeneration(id);
      await new Promise<void>((resolve, reject) => {
        let ready = false;
        let hostKeyMismatch = false;
        client.on('error', (error) => {
          this.recordTransportError(id, error, ready ? 'transport' : 'connect');
          if (!ready) reject(sshConnectionFailure(error, hostKeyMismatch));
        });
        client.once('ready', () => {
          if (this.closed || attempt!.signal.aborted || signal?.aborted || this.connectionGeneration(id) !== generation) {
            client.destroy();
            reject(new CrossnodeError('CANCELLED', 'Node connection cancelled.'));
            return;
          }
          effectsStarted = true;
          ready = true;
          this.live.set(id, client);
          resolve();
        });
        client.on('close', () => {
          if (this.connectionGeneration(id) === generation && this.live.get(id) === client) {
            const replacement=this.pools.get(id)?.peek(client);
            if(replacement)this.live.set(id,replacement);
            else {this.live.delete(id);this.handleUnexpectedDisconnect(id);}
          }
          if (!ready) reject(sshConnectionFailure(undefined, hostKeyMismatch));
        });
        client.connect({
          host: config.host,
          port: config.port,
          sock: socket,
          username: config.username,
          password: credentials.password,
          passphrase: credentials.passphrase,
          privateKey,
          readyTimeout: 15000,
          ...sshProgressConnectOptions(client),
          hostVerifier: (key: Buffer) => {
            hostKeyMismatch =
              'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '') !==
              config.host_key_sha256;
            return !hostKeyMismatch;
          },
        });
        // Control frames and commit acknowledgements are latency sensitive;
        // do not wait for TCP to batch small writes during SSH preparation.
        client.setNoDelay(true);
      });
      attempt.signal.throwIfAborted();
      this.clearPendingTrust(id);
      if (parsedOptions.remember_credentials) {
        if (!credentials.password && !credentials.passphrase)
          credentialSave = { saved: false, reason: 'NO_CREDENTIALS_TO_SAVE' };
        else if (!this.credentialVault)
          credentialSave = { saved: false, reason: 'CREDENTIAL_STORAGE_UNAVAILABLE' };
        else {
          try {
            const status = await this.credentialVault.save(
              'nodes:' + id,
              nodeCredentialBinding(config),
              credentials,
            );
            credentialSave = { saved: status.saved };
          } catch (error) {
            credentialSave = {
              saved: false,
              reason:
                (error as { code?: string }).code === 'CREDENTIAL_STORAGE_UNSUPPORTED'
                  ? 'CREDENTIAL_STORAGE_UNSUPPORTED'
                  : 'CREDENTIAL_STORAGE_UNAVAILABLE',
            };
          }
        }
      }
      attempt.signal.throwIfAborted();
      this.disabled.delete(id);
      this.clearRuntimeReconnectTimer(id);
      this.reconnectAttempts.delete(id);
      this.db.prepare('DELETE FROM node_connection_intent WHERE node_id=?').run(id);
      this.poolSecrets.set(id,{...credentials});
      const previous=this.pools.get(id);this.pools.delete(id);previous?.close();
      const pool=this.makePool(id,generation);
      pool.adopt(client);
      this.onConnect(id);
      return { ...this.get(id), ...(credentialSave ? { credential_save: credentialSave } : {}) };
    } catch (error) {
      if (!effectsStarted) markRequestRejected(error);
      activeClient?.destroy();
      socket?.destroy();
      throw error;
    } finally {
      if (registeredConnecting) {
        this.connecting.delete(id);
        this.attempts.delete(id);
      }
      if (abort) {
        attempt?.signal.removeEventListener('abort', abort);
        signal?.removeEventListener('abort', abort);
      }
      privateKey?.fill(0);
      credentials.password = undefined;
      credentials.passphrase = undefined;
    }
  }
  client(id: string) {
    const client = this.live.get(id);
    if (!client) fail('DISCONNECTED', 'Connect this node before starting a session.');
    return client;
  }
  private readPoolPolicy(id: string) {
    const defaults = sshPoolPolicySchema.parse({});
    const row = this.db.prepare('SELECT * FROM node_pool_policies WHERE node_id=?').get(id);
    const revision = Number(row?.revision ?? 0);
    if (!row) {
      return {
        revision,
        effective: defaults,
        legacy_limits: null as { max_connections?: number; channels_per_connection?: number } | null,
        legacy_original: null as SshPoolPolicy | null,
        system_defaults: {
          max_connections: defaults.max_connections,
          channels_per_connection: defaults.channels_per_connection,
          min_idle: defaults.min_idle,
          idle_timeout_ms: defaults.idle_timeout_ms,
        },
      };
    }
    const raw = JSON.parse(String(row.policy_json)) as Record<string, unknown>;
    let legacyLimits: { max_connections?: number; channels_per_connection?: number } | null = null;
    let legacyOriginal: SshPoolPolicy | null = null;
    if (raw && typeof raw === 'object' && raw.version === 2) {
      const limits = raw.legacy_limits as Record<string, unknown> | null | undefined;
      if (limits && typeof limits === 'object') {
        const next: { max_connections?: number; channels_per_connection?: number } = {};
        if (typeof limits.max_connections === 'number' && Number.isInteger(limits.max_connections) && limits.max_connections >= 1 && limits.max_connections <= 8) {
          next.max_connections = limits.max_connections;
        }
        if (typeof limits.channels_per_connection === 'number' && Number.isInteger(limits.channels_per_connection) && limits.channels_per_connection >= 1 && limits.channels_per_connection <= 32) {
          next.channels_per_connection = limits.channels_per_connection;
        }
        if (Object.keys(next).length) legacyLimits = next;
      }
      if (raw.legacy_original && typeof raw.legacy_original === 'object') {
        legacyOriginal = sshPoolPolicySchema.parse(raw.legacy_original);
      }
    } else {
      const parsedLegacy = sshPoolPolicySchema.parse(raw);
      legacyOriginal = parsedLegacy;
      const next: { max_connections?: number; channels_per_connection?: number } = {};
      if (parsedLegacy.max_connections !== defaults.max_connections)
        next.max_connections = parsedLegacy.max_connections;
      if (parsedLegacy.channels_per_connection !== defaults.channels_per_connection)
        next.channels_per_connection = parsedLegacy.channels_per_connection;
      if (Object.keys(next).length) legacyLimits = next;
    }
    const maxConnections = legacyLimits?.max_connections ?? defaults.max_connections;
    const channelsPerConnection =
      legacyLimits?.channels_per_connection ?? defaults.channels_per_connection;
    const effective = sshPoolPolicySchema.parse({
      ...defaults,
      max_connections: maxConnections,
      channels_per_connection: channelsPerConnection,
      min_idle: Math.min(defaults.min_idle, maxConnections),
    });
    return {
      revision,
      effective,
      legacy_limits: legacyLimits,
      legacy_original: legacyOriginal,
      system_defaults: {
        max_connections: defaults.max_connections,
        channels_per_connection: defaults.channels_per_connection,
        min_idle: defaults.min_idle,
        idle_timeout_ms: defaults.idle_timeout_ms,
      },
    };
  }
  poolStatus(id:string){
    this.config(id);
    const parsed=this.readPoolPolicy(id);
    const live=this.pools.get(id)?.snapshot();
    const effective=live?.policy??parsed.effective;
    const role_conflict=effective.max_connections<2
      ? {
          code:'SSH_POOL_ROLE_CAPACITY' as const,
          message:'Cloud control and tool data require at least two SSH connections. Clear the inherited pool limit to restore automatic pool sizing.',
        }
      : null;
    return {
      node_id:id,
      revision:parsed.revision,
      mode:'automatic' as const,
      ...(live??{
        policy:parsed.effective,
        connections:0,
        opening:0,
        active_channels:0,
        queued:0,
        lanes:{control:0,bulk:0,interactive:0,controller:0,data:0},
        queued_projects:[] as string[],
        last_error:null as { code: string; message: string; at: string } | null,
        closed:false,
      }),
      manually_stopped:this.disabled.has(id),
      legacy_limits:parsed.legacy_limits?{...parsed.legacy_limits}:null,
      role_conflict,
      system_defaults:parsed.system_defaults,
    };
  }
  rejectLegacyPoolConfigure():never{
    const error=new CrossnodeError(
      'UPGRADE_REQUIRED',
      'SSH connection pools are now managed automatically by Crossnode. Manual pool tuning via nodes.pool.configure is retired; use nodes.pool.clear_legacy_limits to clear inherited pool limits.',
    );
    markRequestRejected(error);
    throw error;
  }
  configurePool(_id:string,_revision:number,_input:unknown):never{
    return this.rejectLegacyPoolConfigure();
  }
  clearLegacyPoolLimits(id:string,revision:number){
    try{
      this.config(id);
    }catch(error){
      markRequestRejected(error);
      throw error;
    }
    const defaults=sshPoolPolicySchema.parse({});
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const current=this.readPoolPolicy(id);
      if(current.revision!==revision)fail('VERSION_CONFLICT','Pool policy changed.');
      const stored={
        version:2 as const,
        legacy_limits:null,
        legacy_original:current.legacy_original,
      };
      this.db.prepare('INSERT INTO node_pool_policies VALUES(?,?,?) ON CONFLICT(node_id) DO UPDATE SET revision=excluded.revision,policy_json=excluded.policy_json')
        .run(id,revision+1,JSON.stringify(stored));
      this.db.exec('COMMIT');
    }catch(error){
      try{this.db.exec('ROLLBACK');}catch{/* Transaction already rolled back. */}
      markRequestRejected(error);
      throw error;
    }
    this.pools.get(id)?.configure(defaults);
    return this.poolStatus(id);
  }
  async ensureConnected(id:string,signal?:AbortSignal){
    if(this.closed)fail('DISCONNECTED','Node manager has closed.');
    signal?.throwIfAborted();
    if(this.disabled.has(id))fail('NODE_STOPPED','This server was explicitly disconnected. Reconnect it to resume tasks.');
    if(this.beforeAutomaticConnect)await this.beforeAutomaticConnect(id,signal);
    if(this.closed)fail('DISCONNECTED','Node manager has closed.');
    if(signal?.aborted)fail('CANCELLED','Node preparation cancelled.');
    if(this.disabled.has(id))fail('NODE_STOPPED','This server was explicitly disconnected. Reconnect it to resume tasks.');
    if(this.live.has(id))return this.get(id);
    let pending=this.ensuring.get(id);
    if(!pending){pending=this.connect(id,this.poolSecrets.get(id)??{});this.ensuring.set(id,pending);void pending.finally(()=>this.ensuring.delete(id)).catch(()=>{});}
    if(signal){
      await new Promise<void>((resolve,reject)=>{
        const abort=()=>reject(new CrossnodeError('CANCELLED','Node preparation cancelled.'));
        signal.addEventListener('abort',abort,{once:true});
        pending!.then(()=>resolve(),reject).finally(()=>signal.removeEventListener('abort',abort));
        if(signal.aborted)abort();
      });
    }else await pending;
    signal?.throwIfAborted();return this.get(id);
  }
  /** Begin once per backend lifetime; never delay showing the application. */
  startRecovery(): Promise<void> {
    if (this.closed || this.recoveryAbort.signal.aborted) return Promise.resolve();
    this.autoReconnectEnabled = true;
    return (this.recovery ??= recoverNodes(this, this.recoveryAbort.signal));
  }
  stopRecovery() {
    this.autoReconnectEnabled = false;
    this.recoveryAbort.abort();
    for (const id of new Set([...this.reconnectTimers.keys(), ...this.reconnectAborts.keys()])) {
      this.cancelRuntimeReconnect(id);
    }
  }
  private emitTransportEvent(event: NodeTransportEvent) {
    try {
      this.onTransportEvent?.(event);
    } catch {
      /* Optional transport diagnostics must never disrupt SSH lifecycle. */
    }
  }
  private recordTransportError(id: string, error: unknown, phase: string) {
    const info = error as { code?: unknown; level?: unknown } | undefined;
    const code =
      typeof info?.code === 'string' && SAFE_DIAGNOSTIC_TOKEN.test(info.code) ? info.code : undefined;
    const level =
      typeof info?.level === 'string' && SAFE_DIAGNOSTIC_TOKEN.test(info.level) ? info.level : undefined;
    this.emitTransportEvent({ node_id: id, kind: 'transport_error', phase, code, level });
  }
  private clearRuntimeReconnectTimer(id: string) {
    const timer = this.reconnectTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(id);
    }
  }
  private cancelRuntimeReconnect(id: string) {
    this.clearRuntimeReconnectTimer(id);
    const abort = this.reconnectAborts.get(id);
    if (abort) {
      this.reconnectAborts.delete(id);
      abort.abort();
    }
    this.reconnectAttempts.delete(id);
  }
  private handleUnexpectedDisconnect(id: string) {
    this.emitTransportEvent({ node_id: id, kind: 'unexpected_disconnect' });
    this.onDisconnect(id);
    this.scheduleRuntimeReconnect(id);
  }
  private scheduleRuntimeReconnect(id: string) {
    if (
      this.closed ||
      !this.autoReconnectEnabled ||
      this.recoveryAbort.signal.aborted ||
      this.disabled.has(id) ||
      this.live.has(id) ||
      this.connecting.has(id) ||
      this.ensuring.has(id) ||
      this.reconnectTimers.has(id) ||
      this.reconnectAborts.has(id)
    ) {
      return;
    }
    if (!this.db.prepare('SELECT 1 FROM nodes WHERE id=?').get(id)) return;
    const attempt = (this.reconnectAttempts.get(id) ?? 0) + 1;
    const delayMs = this.reconnectDelaysMs[Math.min(attempt - 1, this.reconnectDelaysMs.length - 1)];
    this.reconnectAttempts.set(id, attempt);
    this.emitTransportEvent({ node_id: id, kind: 'reconnect_scheduled', attempt, delay_ms: delayMs });
    const timer = setTimeout(() => {
      if (this.reconnectTimers.get(id) === timer) this.reconnectTimers.delete(id);
      void this.runRuntimeReconnect(id, attempt);
    }, delayMs);
    timer.unref();
    this.reconnectTimers.set(id, timer);
  }
  private async runRuntimeReconnect(id: string, attempt: number) {
    if (
      this.closed ||
      !this.autoReconnectEnabled ||
      this.recoveryAbort.signal.aborted ||
      this.disabled.has(id) ||
      this.live.has(id) ||
      this.connecting.has(id) ||
      this.ensuring.has(id)
    ) {
      return;
    }
    let config: NodeConfig;
    try {
      config = this.config(id);
    } catch {
      this.cancelRuntimeReconnect(id);
      return;
    }
    const hasMemoryCreds = Boolean(
      this.poolSecrets.get(id)?.password || this.poolSecrets.get(id)?.passphrase,
    );
    const hasSavedCreds = config.private_key_file
      ? true
      : hasMemoryCreds || (await this.credentialStatus(id)).saved;
    if (!hasSavedCreds) {
      this.cancelRuntimeReconnect(id);
      this.emitTransportEvent({ node_id: id, kind: 'reconnect_stopped', code: 'AUTH_REQUIRED', attempt });
      return;
    }
    const abort = new AbortController();
    this.reconnectAborts.set(id, abort);
    const stopAll = () => abort.abort();
    this.recoveryAbort.signal.addEventListener('abort', stopAll, { once: true });
    try {
      await this.ensureConnected(id, abort.signal);
      if (this.reconnectAborts.get(id) === abort) this.reconnectAborts.delete(id);
      this.reconnectAttempts.delete(id);
      this.emitTransportEvent({ node_id: id, kind: 'reconnect_succeeded', attempt });
    } catch (error) {
      if (this.reconnectAborts.get(id) === abort) this.reconnectAborts.delete(id);
      if (this.closed || !this.autoReconnectEnabled || this.disabled.has(id) || abort.signal.aborted) {
        return;
      }
      const rawCode = (error as { code?: unknown })?.code;
      const code =
        typeof rawCode === 'string' && SAFE_DIAGNOSTIC_TOKEN.test(rawCode) ? rawCode : 'SSH_CONNECT_FAILED';
      if (RUNTIME_RECONNECT_RETRYABLE.has(code)) {
        this.scheduleRuntimeReconnect(id);
      } else {
        this.reconnectAttempts.delete(id);
        this.emitTransportEvent({ node_id: id, kind: 'reconnect_stopped', code, attempt });
      }
    } finally {
      this.recoveryAbort.signal.removeEventListener('abort', stopAll);
    }
  }
  isConnecting(id: string) {
    return this.connecting.has(id) || this.ensuring.has(id);
  }
  connectionGeneration(id: string): number {
    return this.generations.get(id) ?? 0;
  }
  private nextGeneration(id: string): number {
    const next = (this.generations.get(id) ?? 0) + 1;
    this.generations.set(id, next);
    return next;
  }
  private makePool(id:string,generation=this.connectionGeneration(id)){
    const pool=new SshPool(signal=>this.dialExtra(id,signal),this.readPoolPolicy(id).effective);
    pool.onChange=()=>{
      if(this.pools.get(id)!==pool||this.connectionGeneration(id)!==generation)return;
      const client=pool.peek();if(client)this.live.set(id,client);
      else if(!pool.snapshot().opening&&this.live.delete(id))this.handleUnexpectedDisconnect(id);
    };
    this.pools.set(id,pool);return pool;
  }
  private async dialExtra(id:string,signal:AbortSignal){
    const config=this.config(id),ssh2=await loadSsh2(),client=new ssh2.Client();
    const credentials={...(this.poolSecrets.get(id)??(await this.credentialVault?.resolve('nodes:'+id,nodeCredentialBinding(config)))??{})};
    let key:Buffer|undefined;
    let socket:Socket|undefined;
    const abort=()=>client.destroy();
    try{
      signal.throwIfAborted();
      key=config.private_key_file?await readPrivateKeyFile(config.private_key_file):undefined;
      socket=await openConfiguredSshTunnel(config.host,config.port,signal);
      let mismatch=false;
      await new Promise<void>((resolve,reject)=>{
        let ready=false;
        signal.addEventListener('abort',abort,{once:true});
        client.on('error',e=>{this.recordTransportError(id,e,ready?'transport':'dial_extra');if(!ready)reject(sshConnectionFailure(e,mismatch));});
        client.once('ready',()=>{ready=true;resolve();});
        client.once('close',()=>{if(!ready)reject(sshConnectionFailure(undefined,mismatch));});
        signal.throwIfAborted();
        client.connect({host:config.host,port:config.port,sock:socket,username:config.username,password:credentials.password,passphrase:credentials.passphrase,privateKey:key,readyTimeout:15000,...sshProgressConnectOptions(client),hostVerifier:(bytes:Buffer)=>{mismatch='SHA256:'+createHash('sha256').update(bytes).digest('base64').replace(/=+$/,'')!==config.host_key_sha256;return !mismatch;}});
        client.setNoDelay(true);
      });
      if(signal.aborted){client.destroy();signal.throwIfAborted();}
      return client;
    }catch(error){client.destroy();socket?.destroy();throw error;}finally{credentials.password=undefined;credentials.passphrase=undefined;key?.fill(0);signal.removeEventListener('abort',abort);}
  }
  /** Transfer an already authenticated, pinned onboarding connection without another password. */
  adoptFrom(id:string,source:Nodes,sourceId:string){
    const config=this.config(id),old=source.config(sourceId);
    if(nodeTransportIdentity(config)!==nodeTransportIdentity(old))fail('NODE_CONFIG_CHANGED','Onboarding transport identity changed.');
    if(this.live.has(id)||this.connecting.has(id))fail('BUSY','This node is already connected.');
    const client=source.client(sourceId),pool=source.pools.get(sourceId);
    if(!pool){this.adopt(id,client);source.live.delete(sourceId);return;}
    pool.rebindFactory(signal=>this.dialExtra(id,signal));
    const previous=this.pools.get(id);this.pools.delete(id);previous?.close();
    source.pools.delete(sourceId);source.live.delete(sourceId);
    const secrets=source.poolSecrets.get(sourceId);source.poolSecrets.delete(sourceId);
    if(secrets)this.poolSecrets.set(id,secrets);
    const generation=this.nextGeneration(id);
    this.pools.set(id,pool);this.live.set(id,client);this.disabled.delete(id);
    this.cancelRuntimeReconnect(id);
    this.db.prepare('DELETE FROM node_connection_intent WHERE node_id=?').run(id);
    pool.onChange=()=>{
      if(this.pools.get(id)!==pool||this.connectionGeneration(id)!==generation)return;
      const replacement=pool.peek();
      if(replacement)this.live.set(id,replacement);
      else if(!pool.snapshot().opening&&this.live.delete(id))this.handleUnexpectedDisconnect(id);
    };
    this.onConnect(id);
  }
  adopt(id: string, client: Client) {
    this.config(id);
    if (this.live.has(id) || this.connecting.has(id))
      fail('BUSY', 'This node is already connected.');
    const generation = this.nextGeneration(id);
    client.setNoDelay(true);
    this.live.set(id, client);
    this.disabled.delete(id);
    this.cancelRuntimeReconnect(id);
    this.db.prepare('DELETE FROM node_connection_intent WHERE node_id=?').run(id);
    const previous=this.pools.get(id);this.pools.delete(id);previous?.close();
    this.makePool(id,generation).adopt(client);
    this.onConnect(id);
    client.once('close', () => {
      if (this.connectionGeneration(id) === generation && this.live.get(id) === client) {
        const replacement=this.pools.get(id)?.peek(client);
        if(replacement)this.live.set(id,replacement);else {this.live.delete(id);this.handleUnexpectedDisconnect(id);}
      }
    });
  }
  async openTerminal(id:string,options:{project_id?:string;signal?:AbortSignal;cols:number;rows:number}):Promise<ClientChannel>{
    if(!Number.isInteger(options.cols)||!Number.isInteger(options.rows)||options.cols<2||options.cols>1000||options.rows<1||options.rows>1000)
      fail('INVALID_REQUEST','Invalid terminal dimensions.');
    const config=this.config(id),pool=this.pools.get(id);
    const lease=pool?await pool.acquire(options.project_id??id,'interactive',options.signal):{client:this.client(id),release:()=>{}};
    let released=false;const release=()=>{if(!released){released=true;lease.release();}};
    const command=config.remote_platform==='windows' ? 'powershell.exe -NoLogo' : config.execution_user&&config.execution_user!==config.username
      ? 'exec runuser -l '+shellQuote(config.execution_user)
      : 'cd "$HOME" && exec "${SHELL:-/bin/sh}" -l';
    return new Promise<ClientChannel>((resolve,reject)=>{
      let settled=false;const detach=()=>options.signal?.removeEventListener('abort',abort);
      const abort=()=>{if(settled)return;settled=true;detach();release();reject(new CrossnodeError('CANCELLED','Terminal opening was cancelled.'));};
      options.signal?.addEventListener('abort',abort,{once:true});if(options.signal?.aborted){abort();return;}
      try{lease.client.exec(command,{pty:{term:'xterm-256color',cols:options.cols,rows:options.rows}},(error,channel)=>{
        if(settled){channel?.on('error',()=>{});channel?.close();return;}settled=true;detach();
        if(error){release();reject(error);return;}
        channel.once('close',release);channel.on('error',release);resolve(channel);
      });}catch(error){if(!settled){settled=true;detach();release();reject(error);}}
    });
  }
  /** Stop reusing an observer's unresponsive transport without closing any
   * other active lease on it. Only channels admitted by this Nodes instance
   * and this exact node/pool can select a connection for retirement. */
  retireUnresponsiveChannel(nodeId:string,channel:ClientChannel):boolean {
    const owner=this.execOwners.get(channel);
    if(!owner||owner.nodeId!==nodeId||!owner.pool||this.pools.get(nodeId)!==owner.pool)return false;
    return owner.pool.retireUnresponsive(owner.client);
  }
  /** Only for connected Windows password-authenticated nodes: return in-memory logon
   * credentials so remote Windows processes can unlock Windows Credential Manager (DPAPI).
   * Never persisted, logged, or exposed outside Coordinator-internal SSH stdin streams. */
  async windowsLogonCredential(id: string): Promise<{ username: string; domain: string | null; password: string } | null> {
    const config = this.config(id);
    if (config.remote_platform !== 'windows') return null;
    const saved = this.poolSecrets.get(id)?.password
      ?? (await this.credentialVault?.resolve('nodes:' + id, nodeCredentialBinding(config)).catch(() => null))?.password;
    if (!saved) return null;
    const { username, domain } = parseWindowsLogonAccount(config.execution_user ?? config.username);
    return { domain, username, password: saved };
  }
  async exec(id: string, command: string,options:{project_id?:string;signal?:AbortSignal;transport?:'controller';on_disconnect?:(reason:SshTransportClose)=>void}={}) {
    const pool=this.pools.get(id);
    const lease=pool?await pool.acquire(options.project_id??id,options.transport??'control',options.signal):{client:this.client(id),release:()=>{}};
    if(options.signal?.aborted){lease.release();fail('CANCELLED','Command cancelled before SSH dispatch.');}
    return new Promise<ClientChannel>((resolve,reject)=>{
      let settled=false, connectionError:unknown,notified=false,ownedChannel:ClientChannel|undefined;
      const release=()=>{if(ownedChannel)this.execOwners.delete(ownedChannel);lease.release();detach();};
      const notify=(hadError?:boolean)=>{if(!notified){notified=true;options.on_disconnect?.(sshTransportClose(connectionError,hadError));}};
      const error=(value:unknown)=>{connectionError=value;if(settled)notify(true);};
      const closed=(hadError?:boolean)=>{
        const reason=sshTransportClose(connectionError,hadError);
        release();
        if(!settled){settled=true;reject(new CrossnodeError('DISCONNECTED','SSH connection closed while opening the command.'));}
        else notify(reason.had_error);
      };
      const abort=()=>{if(settled)return;settled=true;release();reject(new CrossnodeError('CANCELLED','Command opening was cancelled.'));};
      const detach=()=>{lease.client.off('error',error);lease.client.off('close',closed);options.signal?.removeEventListener('abort',abort);};
      lease.client.on('error',error);lease.client.once('close',closed);
      options.signal?.addEventListener('abort',abort,{once:true});
      if(options.signal?.aborted){abort();return;}
      try{lease.client.exec(command,(failure,channel)=>{
        if(settled){channel?.on('error',()=>{});channel?.close();return;}
        settled=true;options.signal?.removeEventListener('abort',abort);
        if(failure){release();reject(failure);return;}
        ownedChannel=channel;
        this.execOwners.set(channel,{nodeId:id,client:lease.client,pool});
        // An error is not proof that the remote process/channel has ended. Keep
        // its pool lease until close so idle retirement cannot kill live work.
        channel.on('error',()=>{});channel.once('close',release);resolve(channel);
      });}catch(failure){if(!settled){settled=true;release();reject(failure);}}
    }).catch(error=>{lease.release();throw error;});
  }
  async sftp(id: string,options:{project_id?:string;signal?:AbortSignal}={}) {
    const pool=this.pools.get(id);
    const lease=pool?await pool.acquire(options.project_id??id,'bulk',options.signal):{client:this.client(id),release:()=>{}};
    if(options.signal?.aborted){lease.release();fail('CANCELLED','File transfer cancelled before SSH dispatch.');}
    return new Promise<SFTPWrapper>((resolve,reject)=>{
      let settled=false,released=false;
      const release=()=>{if(!released){released=true;lease.release();}};
      const detach=()=>options.signal?.removeEventListener('abort',abort);
      const abort=()=>{
        if(settled)return;
        settled=true;detach();release();
        reject(options.signal?.reason??new Error('File transfer cancelled while opening SSH subsystem.'));
      };
      options.signal?.addEventListener('abort',abort,{once:true});
      // The signal may have fired after acquire and before the listener was installed.
      if(options.signal?.aborted){abort();return;}
      try {
        lease.client.sftp((error,sftp)=>{
          // A late server acknowledgement cannot retain a channel or the released lease.
          if(settled){sftp?.end();return;}
          settled=true;detach();
          if(error){release();reject(error);return;}
          sftp.once('close',release);sftp.once('end',release);sftp.once('error',release);resolve(sftp);
        });
      } catch(error) {
        if(!settled){settled=true;detach();release();reject(error);}
      }
    });
  }
  async forward(id: string, localPort: number, requestedPort = 0,options:{project_id?:string;signal?:AbortSignal;on_disconnect?:(reason:SshTransportClose)=>void}={}) {
    if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535)
      fail('INVALID_REQUEST', 'Invalid remote forwarding port.');
    const pool=this.pools.get(id);
    const lease=pool?await pool.acquire(options.project_id??id,'data',options.signal):{client:this.client(id),release:()=>{}};
    if(options.signal?.aborted){lease.release();fail('CANCELLED','Tunnel cancelled before SSH dispatch.');}
    const client=lease.client;
    // Reuse the normal close acknowledgement deadline for a late successful
    // open after cancellation. Only this connection's allocated port is removed.
    const unforward = (port: number) => new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1000);
      const done = () => { clearTimeout(timer); resolve(); };
      try { client.unforwardIn('127.0.0.1', port, done); } catch {
        // A synchronously rejected unforward was never dispatched (for example
        // "Not connected" just before ssh2 emits close). Do not release this
        // lease back into reusable capacity for an immediate endpoint rebind.
        pool?.retireUnresponsive(client);done();
      }
    });
    let connectionClosed = false;
    let openingClosed = () => {};
    const remotePort = await new Promise<number>((resolve, reject) => {
      let settled = false, rejected = false;
      const finish = (error?: unknown, port?: number) => {
        if (settled) {
          if (rejected && !error && port !== undefined) void unforward(port);
          return;
        }
        settled = true;
        options.signal?.removeEventListener('abort', abort);
        if (error) {
          rejected = true;
          client.off('close', openingClosed);
          reject(error);
        } else resolve(port!);
      };
      const abort = () => finish(new CrossnodeError('CANCELLED', 'Tunnel opening was cancelled.'));
      openingClosed = () => {
        connectionClosed = true;
        finish(new CrossnodeError('DISCONNECTED', 'SSH connection closed while opening the tunnel.'));
      };
      client.once('close', openingClosed);
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) { abort(); return; }
      try { client.forwardIn('127.0.0.1', requestedPort, (error, port) => finish(error, port)); }
      catch (error) { finish(error); }
    }).catch(error=>{lease.release();throw error;});
    if (options.signal?.aborted || connectionClosed) {
      client.off('close', openingClosed);
      void unforward(remotePort);
      lease.release();
      fail(options.signal?.aborted ? 'CANCELLED' : 'DISCONNECTED', 'Tunnel opening was interrupted.');
    }
    const sockets = new Set<ReturnType<typeof createConnection>>();
    const channels = new Set<ClientChannel>();
    const destroyTransfers = () => {
      for (const socket of sockets) socket.destroy();
      for (const channel of channels) channel.destroy();
    };
    const listener = (
      info: { destIP: string; destPort: number },
      accept: () => ClientChannel,
      reject: () => void,
    ) => {
      if (info.destPort !== remotePort) return;
      if (info.destIP !== '127.0.0.1') {
        reject();
        return;
      }
      const socket = createConnection({ host: '127.0.0.1', port: localPort, allowHalfOpen: true });
      sockets.add(socket);
      const channel = accept();
      channels.add(channel);
      socket.pipe(channel).pipe(socket);
      const failed = () => { socket.destroy(); channel.destroy(); };
      socket.on('error', failed);
      channel.on('error', failed);
      socket.on('close', (hadError: boolean) => {
        sockets.delete(socket);
        // pipe has queued end() after the last local byte. ssh2 may still be
        // waiting for a remote window update: destroy() would send CLOSE now
        // and discard that queued response instead of flushing it before EOF.
        if (hadError || !socket.readableEnded || !channel.writableEnded) channel.destroy();
      });
      channel.on('close', () => {
        channels.delete(channel);
        // The opposite direction has the same half-close rule: let an already
        // ended TCP write drain, but abort an unexpected SSH close promptly.
        if (!channel.readableEnded || !socket.writableEnded) socket.destroy();
      });
    };
    client.on('tcp connection', listener);
    let intentional=false,closing:Promise<void>|undefined,connectionError:unknown,notified=false;
    const notify=(hadError?:boolean)=>{if(!intentional&&!notified){notified=true;options.on_disconnect?.(sshTransportClose(connectionError,hadError));}};
    const failed=(error:unknown)=>{connectionError=error;notify(true);};
    const lost=(hadError?:boolean)=>{
      client.off('error',failed);client.off('tcp connection',listener);
      destroyTransfers();lease.release();notify(hadError);
    };
    client.on('error',failed);
    client.once('close',lost);
    client.off('close',openingClosed);
    return {
      remotePort,
      close: () => closing??=(async () => {
        intentional=true;client.off('close',lost);client.off('error',failed);
        client.off('tcp connection', listener);
        destroyTransfers();
        if (!this.live.has(id)){lease.release();return;}
        try{await unforward(remotePort);}finally{lease.release();}
      })(),
    };
  }
  /** Owner-requested development preview: a local loopback listener to one SSH node. */
  async forwardToRemote(id:string,remotePort:number,options:{project_id?:string;signal?:AbortSignal;host?:'127.0.0.1'|'::1';local_port?:number}={}) {
    if(!Number.isInteger(remotePort)||remotePort<1||remotePort>65535)fail('INVALID_REQUEST','Invalid development server port.');
    if(options.local_port!==undefined&&(!Number.isInteger(options.local_port)||options.local_port<1||options.local_port>65535))fail('INVALID_REQUEST','Invalid local callback port.');
    options.signal?.throwIfAborted();
    const destination=options.host??'127.0.0.1';
    if(!['127.0.0.1','::1'].includes(destination))fail('SCOPE_DENIED','Preview forwarding requires a loopback target.');
    const abort=new AbortController();
    const sockets=new Set<ReturnType<typeof createConnection>>();
    const channels=new Set<ClientChannel>();
    let closing:Promise<void>|undefined;
    const server=createTcpServer(socket=>{
      sockets.add(socket);socket.pause();
      socket.on('error',()=>{});
      socket.once('close',()=>sockets.delete(socket));
      const requestAbort=new AbortController();
      let releaseLease:(()=>void)|undefined,ownedChannel:ClientChannel|undefined,released=false,ended=false;
      const firstBytes:Buffer[]=[];let firstByteCount=0;
      // Read the small initial request while SSH opens so a browser that has
      // already sent its HTTP headers can still deliver EOF/close. A completely
      // paused socket hides that EOF behind unread headers. Larger uploads
      // simply apply backpressure until forwarding is ready; no body is dropped.
      const collectFirstBytes=(data:Buffer)=>{
        firstBytes.push(data);firstByteCount+=data.length;
        if(firstByteCount>=65536)socket.pause();
      };
      const release=()=>{if(releaseLease&&!released){released=true;releaseLease();}};
      const cancelRequest=()=>{
        if(ended)return;ended=true;
        requestAbort.abort();release();
        abort.signal.removeEventListener('abort',cancelRequest);
        socket.off('close',cancelRequest);
        socket.off('data',collectFirstBytes);firstBytes.length=0;
        ownedChannel?.destroy();socket.destroy();
      };
      socket.once('close',cancelRequest);
      abort.signal.addEventListener('abort',cancelRequest,{once:true});
      if(abort.signal.aborted)cancelRequest();
      else {socket.on('data',collectFirstBytes);socket.resume();}
      void (async()=>{
        if(requestAbort.signal.aborted)return;
        const pool=this.pools.get(id);
        const lease=pool?await pool.acquire(options.project_id??id,'interactive',requestAbort.signal):{client:this.client(id),release:()=>{}};
        releaseLease=lease.release;
        if(socket.destroyed||requestAbort.signal.aborted){release();cancelRequest();return;}
        lease.client.forwardOut(socket.remoteAddress??'127.0.0.1',socket.remotePort??0,destination,remotePort,(error,channel)=>{
          if(error){cancelRequest();return;}
          // The browser can disappear while SSH is still deciding whether to
          // open this channel. Its pool lease must not wait for that decision.
          channel.on('error',cancelRequest);
          if(ended||socket.destroyed||requestAbort.signal.aborted){channel.destroy();release();return;}
          ownedChannel=channel;channels.add(channel);
          channel.once('close',()=>{channels.delete(channel);cancelRequest();});
          socket.pause();socket.off('data',collectFirstBytes);
          for(let index=firstBytes.length-1;index>=0;index--)socket.unshift(firstBytes[index]);
          firstBytes.length=0;
          socket.pipe(channel).pipe(socket);socket.resume();
        });
      })().catch(cancelRequest);
    });
    const close=(optionsClose:{drain?:boolean}={})=>{
      if(!optionsClose.drain){
        abort.abort();
        for(const socket of sockets)socket.destroy();
        for(const channel of channels)channel.destroy();
      }
      return closing??=(async()=>{
        await new Promise<void>(resolve=>server.close(()=>resolve()));
        options.signal?.removeEventListener('abort',cancel);
      })();
    };
    const cancel=()=>{void close();};
    options.signal?.addEventListener('abort',cancel,{once:true});
    try {
      await new Promise<void>((resolve,reject)=>{
        server.once('error',reject);
        server.listen(options.local_port??0,options.local_port===undefined?'127.0.0.1':destination,()=>{server.off('error',reject);resolve();});
      });
      server.on('error',cancel);
      if(options.signal?.aborted||abort.signal.aborted){await close();fail('CANCELLED','Preview forwarding cancelled.');}
      const address=server.address();
      if(!address||typeof address==='string')fail('STATE_UNKNOWN','Preview listener is unavailable.');
      return {localPort:address.port,close};
    }catch(error){await close();throw error;}
  }
  disconnect(id: string,manual=false) {
    this.nextGeneration(id);
    this.cancelRuntimeReconnect(id);
    if(manual){this.disabled.add(id);this.db.prepare('INSERT INTO node_connection_intent VALUES(?,1) ON CONFLICT(node_id) DO UPDATE SET manually_stopped=1').run(id);}
    this.attempts.get(id)?.abort();
    const pool=this.pools.get(id);this.pools.delete(id);pool?.close();
    const secret=this.poolSecrets.get(id);if(secret){secret.password=undefined;secret.passphrase=undefined;}this.poolSecrets.delete(id);
    this.live.get(id)?.end();
    this.live.delete(id);
    this.onDisconnect(id);
    return { disconnected: true };
  }
  assertRemovable(id: string) {
    this.config(id);
    if (this.live.has(id) || this.connecting.has(id))
      fail('BUSY', 'Disconnect this node before removing its registration.');
    if (this.isInUse(id)) fail('BUSY', 'Stop active sessions before removing this node.');
    // Retain session evidence and reserve historical node identities.
    if (
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_sessions'").get() &&
      this.db
        .prepare(
          "SELECT 1 FROM agent_sessions WHERE node_id=? AND status IN ('accepted','preparing','running','cancelling')",
        )
        .get(id)
    )
      fail('BUSY', 'Stop active sessions before removing this node.');
  }
  remove(id: string) {
    this.assertRemovable(id);
    this.cancelRuntimeReconnect(id);
    this.db.prepare('INSERT OR IGNORE INTO retired_nodes VALUES(?)').run(id);
    this.db.prepare('DELETE FROM node_pending_trust WHERE node_id=?').run(id);
    this.db.prepare('DELETE FROM nodes WHERE id=?').run(id);
    return { removed: true, remote_files_deleted: false };
  }
  close() {
    this.closed=true;
    this.stopRecovery();
    for (const id of new Set([...this.live.keys(),...this.pools.keys(),...this.attempts.keys()])) this.disconnect(id);
  }
}
