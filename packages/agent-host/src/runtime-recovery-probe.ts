import * as fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import { readRuntimeStopDiagnostic, type RuntimeStopDiagnostic } from '../../contracts/src/runtime-stop-diagnostic.ts';
import { runtimeCgroupPopulated, type RuntimeCgroupIo } from './runtime-cgroup.ts';
import { releaseRuntimeLease } from './runtime-lease.ts';
import { samePlatformPath, scanWindowsRuntimeProcesses, windowsPrivateAclCheckMany } from './windows-control-platform.ts';

export interface RemoteRuntimeRecoveryInput {
  expected_lease_sha256?: string;
  provider: string;
  runtime_directory: string;
  dsh_home?: string;
}
export interface RemoteRuntimeRecoveryResult {
  stopped: boolean;
  reason: string;
  lease_released?: boolean;
  diagnostic?: RuntimeStopDiagnostic;
}
const missing = (error: unknown) => ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException)?.code ?? '');
const accessDenied = (error: unknown) => ['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException)?.code ?? '');
const samePath = (left: unknown, right: string) => typeof left === 'string' && samePlatformPath(left, right);
const NON_DUMPABLE_SYSTEM_BINARIES = new Set([
  'sshd',
  'sshd-session',
  'sshd-auth',
  'ssh-agent',
  'gpg-agent',
  'scdaemon',
  'keyboxd',
  'dirmngr',
  'gnome-keyring-daemon',
  'dbus-daemon',
  'dbus-broker',
  'polkit-agent-helper-1',
  'sudo',
  'su',
  'login',
  'fusermount',
  'fusermount3',
  'newuidmap',
  'newgidmap',
  'bwrap',
  'slirp4netns',
  'passt',
  'pasta',
  'chrome-sandbox',
]);
const SYSTEM_BINARY_PREFIXES = ['/usr/', '/bin/', '/sbin/', '/lib/', '/lib64/'];

/** On modern Linux (OpenSSH 9.8+, systemd --user, ssh-agent), session daemons
 * belonging to the SSH login user run with PR_SET_DUMPABLE=0 or setgid, so
 * /proc/<pid>/cmdline is readable while readlink(/proc/<pid>/cwd) returns EACCES.
 * Only skip cwd EACCES for these known non-provider OS daemons after confirming
 * their cmdline does not reference this runtime. */
function isNonDumpableLinuxSessionDaemon(command: string): boolean {
  const parts = command.split('\0').filter(Boolean);
  const argv0 = (parts[0] ?? '').trim();
  if (!argv0) return false;
  if (argv0 === '(sd-pam)') return true;
  if (/^(?:sshd|sshd-session|sshd-auth)(?::|\s|$)/.test(argv0)) return true;
  const base = path.posix.basename(argv0);
  const isSystemPath = SYSTEM_BINARY_PREFIXES.some((prefix) => argv0.startsWith(prefix));
  if (base === 'systemd' && isSystemPath && parts.includes('--user')) return true;
  return NON_DUMPABLE_SYSTEM_BINARIES.has(base) && (isSystemPath || !argv0.includes('/'));
}

export function matchesExecutionUser(expected: unknown, actual: string, platform: string = process.platform): boolean {
  if (typeof expected !== 'string' || !expected || !actual) return false;
  if (platform !== 'win32') return expected === actual;
  const lower = actual.toLowerCase();
  if (expected.toLowerCase() === lower) return true;
  return expected.includes('\\') && expected.split('\\').at(-1)?.toLowerCase() === lower;
}

const providerExecutable = /^(?:claude|codex|dsh|deepseek|node(?:js)?|antigravity|agy|gemini|mcode|minimax|zcode|grok|hermes|python(?:3(?:\.\d+)?)?)(?:$|[-_.])/i;
const providerWrapper = /^(?:env|sg|newgrp)$/i;

function isPossibleProviderCommand(command: string): boolean {
  if (command.includes('runtime-bootstrap.json')) return true;
  const parts = command.split('\0').map((part) => part.trim()).filter(Boolean);
  const argv0 = parts[0] ?? '';
  if (!argv0) return true;
  const base0 = path.posix.basename(argv0);
  if (providerExecutable.test(base0)) return true;
  if (providerWrapper.test(base0)) {
    for (let i = 1; i < parts.length; i++) {
      const token = parts[i]!;
      if (token.startsWith('-') || token.includes('=')) continue;
      if (base0.toLowerCase() === 'sg' && i === 1) continue;
      const wrapped = path.posix.basename(token);
      if (providerExecutable.test(wrapped)) return true;
      if (!providerWrapper.test(wrapped)) break;
    }
  }
  return false;
}

function systemServiceCgroup(target: string, self: string): boolean {
  for (const rawLine of target.split('\n')) {
    const line = rawLine.trim();
    const entry = /^(0:|[1-9]\d*:name=systemd):(\/.*)$/.exec(line);
    if (!entry) continue;
    const [, hierarchy, group] = entry;
    const service = /^(\/system\.slice(?:\/[\w.-]+\.slice)*\/[\w@.:\\-]+\.service)(?:\/|$)/.exec(group)?.[1];
    if (!service) continue;
    const prefix = hierarchy + ':';
    const own = self.split('\n').map((row) => row.trim()).find((row) => row.startsWith(prefix))?.slice(prefix.length);
    if (own?.startsWith('/') && own !== '/' && own !== service && !own.startsWith(service + '/')) return true;
  }
  return false;
}

function credentialMatch(status: string, field: 'Uid' | 'Gid', expected: number | undefined): boolean | undefined {
  if (expected === undefined) return;
  const values = new RegExp('^' + field + ':[\\t ]+(\\d+)[\\t ]+(\\d+)[\\t ]+(\\d+)[\\t ]+(\\d+)[\\t ]*$', 'm').exec(status);
  if (values) return values.slice(1).every(value => Number(value) === expected);
}

export class LinuxRuntimeScanError extends Error {
  readonly code?: string;
  readonly diagnostic: RuntimeStopDiagnostic;
  constructor(diagnostic: RuntimeStopDiagnostic) {
    super('Linux runtime process verification failed.');
    this.diagnostic = diagnostic;
    this.code = diagnostic.errno;
  }
}

export function runtimeScanDiagnostic(error: unknown, stage: RuntimeStopDiagnostic['stage']): RuntimeStopDiagnostic {
  if (error instanceof LinuxRuntimeScanError) return error.diagnostic;
  return readRuntimeStopDiagnostic({stage, errno:(error as NodeJS.ErrnoException)?.code}) ?? {stage};
}

/** Arguments and working directories remain inside this process; only a result
 * of matches crosses the SSH boundary. Foreign-user /proc entries are skipped
 * by their directory UID before reading their restricted cmdline/cwd. */
export async function scanLinuxRuntimeProcesses(input: RemoteRuntimeRecoveryInput, options: {
  uid: number; gid?: number; selfPid: number; procRoot?: string;
  io?: Pick<typeof fs, 'readdir' | 'stat' | 'readFile' | 'readlink'> & Partial<Pick<typeof fs, 'lstat'>>;
}): Promise<boolean> {
  const io = options.io ?? fs, procRoot = options.procRoot ?? '/proc';
  const bootstrap = path.join(input.runtime_directory, 'runtime-bootstrap.json');
  const gid = options.gid ?? process.getgid?.();
  const entries = await io.readdir(procRoot).catch(error => {
    throw new LinuxRuntimeScanError(runtimeScanDiagnostic(error, 'proc_list'));
  });
  const optionalText = (file: string) => io.readFile(file, 'utf8').catch(() => undefined);
  let selfCgroup: Promise<string | undefined> | undefined;
  for (const name of entries) {
    if (!/^\d+$/.test(String(name)) || Number(name) === options.selfPid) continue;
    const directory = path.join(procRoot, String(name));
    let stage: RuntimeStopDiagnostic['stage'] = 'proc_stat';
    try {
      if ((await io.stat(directory)).uid !== options.uid) continue;
      stage = 'proc_cmdline';
      const command = await io.readFile(path.join(directory, 'cmdline'), 'utf8');
      // An empty command line is an exited/zombie process or a kernel thread,
      // not a live userspace runtime waiting to execute another instruction.
      if (!command.length) continue;
      if (command.includes(bootstrap) || (input.dsh_home && command.includes(input.dsh_home))) return true;
      const cwdPath = path.join(directory, 'cwd');
      stage = 'proc_cwd';
      let cwd: string;
      try {
        cwd = await io.readlink(cwdPath);
      } catch (cwdError) {
        if (accessDenied(cwdError)) {
          if (isNonDumpableLinuxSessionDaemon(command)) continue;
          const diagnostic = runtimeScanDiagnostic(cwdError, stage);
          const possibleProvider = isPossibleProviderCommand(command);
          const cwdStat = await io.lstat?.(cwdPath).catch(() => undefined);
          const uidMatch = cwdStat ? cwdStat.uid === options.uid : undefined;
          if (!possibleProvider && uidMatch === false) continue;
          const target = await optionalText(path.join(directory, 'cgroup'));
          if (target) selfCgroup ??= optionalText(path.join(procRoot, 'self', 'cgroup'));
          const self = await selfCgroup;
          diagnostic.cgroup_checked = !!target && !!self;
          diagnostic.cgroup_isolated = !!target && !!self && systemServiceCgroup(target, self);
          // A user-session worker or provider (even node/claude via setsid/sg/setgid)
          // can never move into a foreign /system.slice/*.service unit.
          if (diagnostic.cgroup_isolated) continue;
          const status = await optionalText(path.join(directory, 'status'));
          diagnostic.uid_match = (status ? credentialMatch(status, 'Uid', options.uid) : undefined) ?? uidMatch;
          diagnostic.gid_match = (status ? credentialMatch(status, 'Gid', gid) : undefined) ??
            (cwdStat && gid !== undefined && Number.isInteger(cwdStat.gid) ? cwdStat.gid === gid : undefined);
          if (!possibleProvider && (diagnostic.uid_match === false || diagnostic.gid_match === false)) continue;
          try { await io.stat(directory); } catch (error) { if (missing(error)) continue; }
          throw new LinuxRuntimeScanError(diagnostic);
        }
        throw cwdError;
      }
      if (samePath(cwd, input.runtime_directory) || cwd.startsWith(input.runtime_directory + path.sep)) return true;
    } catch (error) {
      if (missing(error)) {
        // A process may exit between enumeration and readlink. Do not turn a
        // permission error or a still-live unreadable process into absence.
        try { await io.stat(directory); } catch (again) { if (missing(again)) continue; }
      }
      throw new LinuxRuntimeScanError(runtimeScanDiagnostic(error, stage));
    }
  }
  return false;
}

async function readRecord(file: string, optional = false, maxBytes = 8192) {
  const stat = await fs.lstat(file).catch(error => {
    if (optional && missing(error)) return null;
    throw error;
  });
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > maxBytes)
    throw new Error('Invalid recovery record.');
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

/** Confirm a stopped remote worker under the authenticated execution user.
 * This resumes neither a model nor its old input. An exact DSH lease can be
 * removed only after both bootstrap binding and process absence are verified. */
export async function probeRemoteRuntimeStopped(input: RemoteRuntimeRecoveryInput, options: {
  platform?: string; uid?: number; scan?: (input: RemoteRuntimeRecoveryInput) => Promise<boolean>;
  cgroupIo?: RuntimeCgroupIo;
} = {}): Promise<RemoteRuntimeRecoveryResult> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'linux' && platform !== 'win32')
    return {stopped:false,reason:'REMOTE_PLATFORM_UNSUPPORTED'};
  let stage: RuntimeStopDiagnostic['stage'] = 'runtime_binding';
  try {
    if (!['dsh','claude','codex','antigravity','minimax','zcode','grok','hermes'].includes(input.provider) || !path.isAbsolute(input.runtime_directory) ||
        (input.dsh_home !== undefined && !path.isAbsolute(input.dsh_home))) throw new Error('Invalid binding.');
    const uid = platform === 'linux' ? (options.uid ?? process.getuid?.()) : 0;
    if (uid === undefined) throw new Error('Execution user unavailable.');
    const directory = await fs.lstat(input.runtime_directory);
    if (!directory.isDirectory() || directory.isSymbolicLink() || (platform === 'linux' && directory.uid !== uid))
      throw new Error('Runtime directory is not owned by this execution user.');
    const bootstrapFile = path.join(input.runtime_directory, 'runtime-bootstrap.json');
    const ownerFile = path.join(input.runtime_directory, 'runtime-durable-owner.json');
    let checkedWindowsOwnerAcl = false;
    if (platform === 'win32') {
      const aclPaths = [input.runtime_directory];
      const bootstrapStat = await fs.lstat(bootstrapFile);
      if (!bootstrapStat.isFile() || bootstrapStat.isSymbolicLink() || bootstrapStat.nlink !== 1 || bootstrapStat.size > 8192)
        throw new Error('Invalid recovery record.');
      aclPaths.push(bootstrapFile);
      const ownerStat = await fs.lstat(ownerFile).catch(error => {
        if (missing(error)) return null;
        throw error;
      });
      if (ownerStat) {
        if (!ownerStat.isFile() || ownerStat.isSymbolicLink() || ownerStat.nlink !== 1 || ownerStat.size > 8192)
          throw new Error('Invalid recovery record.');
        aclPaths.push(ownerFile);
        checkedWindowsOwnerAcl = true;
      }
      if (!windowsPrivateAclCheckMany(aclPaths))
        throw new Error('Runtime directory is not owned by this execution user.');
    }
    const bootstrap = await readRecord(bootstrapFile);
    const durable=bootstrap?.durable===true;
    if (input.expected_lease_sha256 !== undefined &&
        (!durable || typeof bootstrap.control_lease !== 'string' ||
          createHash('sha256').update(bootstrap.control_lease).digest('hex') !== input.expected_lease_sha256))
      throw new Error('The selected runtime changed.');
    if (bootstrap?.protocol_version !== 3 || (durable?bootstrap.parent_stdin!==false:bootstrap.parent_stdin!==true) ||
        !samePath(bootstrap.runtime_directory,input.runtime_directory) || !/^[a-f0-9]{48}$/.test(bootstrap.control_lease))
      throw new Error('Invalid runtime bootstrap.');
    let owner: Record<string, unknown> | undefined;
    if(durable){
      if(platform==='win32'&&!checkedWindowsOwnerAcl)
        throw new Error('Durable runtime owner file is not private.');
      const saved=await readRecord(ownerFile);
      if(saved?.version!==1||saved.lease_sha256!==createHash('sha256').update(bootstrap.control_lease).digest('hex')||
        !['running','closed'].includes(saved.state)||!Number.isSafeInteger(saved.pid)||saved.pid<1)
        throw new Error('Durable runtime ownership changed.');
      owner=saved;
      if(process.platform==='linux')for(const name of ['runtime-bootstrap.json','runtime-durable-owner.json']){
        const stat=await fs.lstat(path.join(input.runtime_directory,name));
        if(stat.uid!==uid||(stat.mode&0o077))throw new Error('Durable runtime owner file is not private.');
      }
    }
    const commandFile=path.join(input.runtime_directory,'runtime-command-'+bootstrap.control_lease+'.json');
    if (!samePath(bootstrap.command_file,commandFile)) throw new Error('Runtime inbox binding changed.');
    const command=await readRecord(commandFile,true,64*1024*1024);
    // Normal cleanup may already have removed the old inbox. If still present,
    // it must belong to this exact bootstrap and provider, never another run.
    if (command && (command.input?.provider!==input.provider || command.input?.dsh_lease_id!==bootstrap.control_lease ||
        (input.provider==='dsh' && !samePath(command.input?.runtime?.swarm?.ephemeral_dsh_home ?? command.input?.runtime?.dsh?.home,input.dsh_home??''))))
      throw new Error('Runtime command binding changed.');
    const scan=options.scan ?? (value=>platform==='win32'
      ?scanWindowsRuntimeProcesses(value,process.pid)
      :scanLinuxRuntimeProcesses(value,{uid,selfPid:process.pid}));
    stage = platform === 'win32' ? 'windows_processes' : 'proc_scan';
    const populated = platform === 'linux' && owner
      ? runtimeCgroupPopulated(owner, createHash('sha256').update(bootstrap.control_lease).digest('hex'), uid, options.cgroupIo)
      : undefined;
    if(populated === true)return{stopped:false,reason:'RUNTIME_STILL_RUNNING',
      diagnostic:{stage:'cgroup_events',cgroup_checked:true,cgroup_isolated:true}};
    if(populated === undefined && await scan(input))return{stopped:false,reason:'RUNTIME_STILL_RUNNING'};
    let released=false;
    if(input.provider==='dsh') {
      stage = 'runtime_lease';
      if(!input.dsh_home)throw new Error('Missing DSH home binding.');
      released=await releaseRuntimeLease({home:input.dsh_home,leaseId:bootstrap.control_lease,
        marker:'crossnode-dsh-controlled-home-v1\n'});
      if(await fs.lstat(path.join(input.dsh_home,'.crossnode-running')).then(()=>true,error=>{
        if(missing(error))return false;throw error;
      }))
        return{stopped:false,reason:'RUNTIME_HOME_IN_USE',lease_released:released};
    }
    return{stopped:true,reason:'OWNED_RUNTIME_STOPPED',lease_released:released};
  } catch (error) {
    return {stopped:false,reason:'REMOTE_RUNTIME_UNCONFIRMED',diagnostic:runtimeScanDiagnostic(error,stage)};
  }
}
