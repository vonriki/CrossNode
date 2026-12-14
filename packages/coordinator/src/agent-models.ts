import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { z } from 'zod';
import {
  catalogProfileSchema,
  emptyModelCatalog,
  readLocalModelCatalog,
  modelCatalogSchema,
} from '../../agent-host/src/model-catalog.ts';
import type { CatalogProfile, ModelCatalog } from '../../agent-host/src/model-catalog.ts';
import { shellQuote, type Nodes } from './nodes.ts';
import { CrossnodeError, fail } from '../../contracts/src/index.ts';
import { hash, canonical } from '../../p0-host/src/hash.ts';
import { ModelCatalogCache } from './model-catalog-cache.ts';
import { readRemoteModelCatalog } from './remote-model-reader.ts';
import {
  dshNativeResolutionOptions,
  readDshNativeProfile,
} from '../../agent-host/src/dsh-native.ts';
import { minimaxDataDirectory } from '../../agent-host/src/minimax-account.ts';
import { zcodeV2Dir } from '../../agent-host/src/zcode-credentials.ts';
import { grokHomeDirectory } from '../../agent-host/src/grok-account.ts';
import { hermesHomeDirectory } from '../../agent-host/src/hermes-account.ts';
import { quotaExecutable } from '../../agent-host/src/quota-executable.ts';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { MODEL_CATALOG_TIMEOUT_MS, withModelCatalogDeadline } from './model-catalog-deadline.ts';
import {
  openAntigravityLogin,
  type AntigravityCustomLoginLaunch,
  type AntigravityLoginProcess,
} from '../../agent-host/src/antigravity-login.ts';
import { execRemoteNodeChannel, WINDOWS_LOGON_EXEC_FAILED_EXIT } from './windows-logon-exec.ts';

export const agentModelsSchema = z
  .object({
    profile: catalogProfileSchema,
    refresh: z.boolean().default(false),
    cached_only: z.boolean().default(false),
  })
  .strict();
export const antigravityLoginSchema = z.object({ profile: catalogProfileSchema }).strict();
export const antigravityLoginStartSchema = z.object({ profile: catalogProfileSchema }).strict();
export const antigravityLoginStatusSchema = z
  .object({
    id: z.string().min(1).max(200).optional(),
    profile: catalogProfileSchema.optional(),
  })
  .strict()
  .refine((value) => Boolean(value.id || value.profile), {
    message: 'Provide either a login session id or a profile.',
  });
export const antigravityLoginSubmitSchema = z
  .object({ id: z.string().min(1).max(200), code: z.string().min(1).max(4096) })
  .strict();
export const antigravityLoginCancelSchema = z.object({ id: z.string().min(1).max(200) }).strict();

const UNSAFE_REMOTE_AGY_PATH = /["%^&|<>!`$;,\r\n\x00]/;

export function validateRemoteAntigravityExecutable(
  executable: string | undefined,
  remotePlatform: 'linux' | 'windows' = 'windows',
): string {
  if (remotePlatform === 'windows') {
    if (
      !executable ||
      !/^[A-Za-z]:[\\/]/.test(executable) ||
      !path.win32.isAbsolute(executable) ||
      UNSAFE_REMOTE_AGY_PATH.test(executable)
    ) {
      fail('EXECUTABLE_UNAVAILABLE', 'Choose the Antigravity CLI program on the remote Windows host first.');
    }
    if (!/^agy(?:\.exe)?$/i.test(path.win32.basename(executable))) {
      fail('NATIVE_CONFIG_INVALID', 'Sign-in is only offered for the Antigravity CLI (agy).');
    }
    return path.win32.normalize(executable);
  }
  if (!executable || !path.posix.isAbsolute(executable) || UNSAFE_REMOTE_AGY_PATH.test(executable)) {
    fail('EXECUTABLE_UNAVAILABLE', 'Choose the Antigravity CLI program on the remote host first.');
  }
  if (path.posix.basename(executable) !== 'agy') {
    fail('NATIVE_CONFIG_INVALID', 'Sign-in is only offered for the Antigravity CLI (agy).');
  }
  return path.posix.normalize(executable);
}

export function validateRemoteWindowsAntigravityExecutable(executable: string | undefined): string {
  return validateRemoteAntigravityExecutable(executable, 'windows');
}

export function antigravityLoginScopeKey(
  profile: Pick<CatalogProfile, 'provider' | 'node_id' | 'executable' | 'native_config'>,
  remotePlatform: 'linux' | 'windows' = 'windows',
): string | undefined {
  if (profile.provider !== 'antigravity') return undefined;
  if (profile.node_id === 'local') {
    return profile.executable ? path.normalize(profile.executable) : undefined;
  }
  if (!profile.executable) return undefined;
  const isWindows = remotePlatform === 'windows';
  const normalized = isWindows
    ? path.win32.normalize(profile.executable).toLowerCase()
    : path.posix.normalize(profile.executable);
  const native = profile.native_config?.kind === 'antigravity' ? profile.native_config : undefined;
  const appDir = native?.app_data_dir ?? 'crossnode';
  const geminiDir = native?.gemini_dir
    ? (isWindows ? path.win32.normalize(native.gemini_dir).toLowerCase() : path.posix.normalize(native.gemini_dir))
    : '';
  return `remote:${profile.node_id}:${normalized}:${appDir}:${geminiDir}`;
}

export async function resolveAntigravityLoginExecutable(profile: CatalogProfile): Promise<string | undefined> {
  if (profile.provider !== 'antigravity')
    fail('INVALID_REQUEST', 'Sign-in is only offered for Antigravity CLI.');
  if (profile.node_id !== 'local')
    fail('AGENT_PLATFORM_UNSUPPORTED', 'Antigravity CLI sign-in runs on this computer only.');
  return profile.executable ?? (await quotaExecutable(profile));
}

const REMOTE_AGY_LOGIN_EVAL = [
  "import { spawn, execFileSync } from 'node:child_process';",
  "import * as fs from 'node:fs';",
  "import * as os from 'node:os';",
  "import * as path from 'node:path';",
  "const [exe, appDir, explicitGeminiDir, forceSshFallback] = process.argv.slice(1);",
  "const home = process.platform === 'win32' ? (process.env.USERPROFILE || process.env.HOME || os.homedir()) : (process.env.HOME || os.homedir());",
  "const geminiDir = explicitGeminiDir || path.join(home, '.gemini');",
  "const nsDir = path.join(geminiDir, appDir || 'crossnode');",
  "fs.mkdirSync(nsDir, { recursive: true, mode: 0o700 });",
  "const settingsFile = path.join(nsDir, 'settings.json');",
  "const policy = { toolPermission: 'always-proceed', allowNonWorkspaceAccess: false, permissions: { deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)'] } };",
  "try { fs.writeFileSync(settingsFile, JSON.stringify(policy, null, 2) + '\\n', { flag: 'wx', mode: 0o600 }); } catch {}",
  "const env = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };",
  "if (forceSshFallback === '1' && !env.SSH_CONNECTION) env.SSH_CONNECTION = '1';",
  "if (process.platform === 'win32' && !env.HTTPS_PROXY && !env.https_proxy && !env.ALL_PROXY && !env.all_proxy && !env.HTTP_PROXY && !env.http_proxy) {",
  "  try {",
  "    const reg = execFileSync('reg.exe', ['query', 'HKCU\\\\Software\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Internet Settings'], { encoding: 'utf8', windowsHide: true, timeout: 2500 });",
  "    const en = /ProxyEnable\\s+REG_DWORD\\s+0x([0-9a-f]+)/i.exec(reg);",
  "    const sv = /ProxyServer\\s+REG_SZ\\s+([^\\r\\n]+)/i.exec(reg);",
  "    if (en && parseInt(en[1], 16) !== 0 && sv && sv[1].trim()) {",
  "      const raw = sv[1].trim().split(';').map(s => s.trim()).filter(Boolean);",
  "      const pick = (raw.find(s => s.startsWith('https=')) || raw.find(s => !s.includes('=')) || raw[0] || '').replace(/^[a-z]+=/i, '');",
  "      if (pick) {",
  "        const url = /^[a-z][a-z0-9+.-]*:\\/\\//i.test(pick) ? pick : 'http://' + pick;",
  "        env.HTTPS_PROXY = url; env.HTTP_PROXY = url;",
  "      }",
  "    }",
  "  } catch {}",
  "}",
  "const args = ['acp', '--login', '--gemini-dir', geminiDir, '--app-data-dir', appDir || 'crossnode'];",
  "const child = spawn(exe, args, { cwd: home, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });",
  "const killChild = () => { try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill(); } catch {} };",
  "child.stdout.pipe(process.stdout);",
  "child.stderr.pipe(process.stderr);",
  "process.stdin.on('data', chunk => { if (!child.stdin.destroyed) child.stdin.write(chunk); });",
  "process.stdin.on('end', () => { try { child.stdin.end(); } catch {} setTimeout(killChild, 1500).unref(); });",
  "for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) { try { process.on(sig, () => { killChild(); process.exit(1); }); } catch {} }",
  "child.once('error', err => { process.stderr.write((err && err.message ? err.message : 'spawn failed') + '\\n'); process.exit(1); });",
  "child.once('close', code => { process.exit(code ?? 1); });",
].join('\n');

export function prepareRemoteAntigravityLogin(
  profile: CatalogProfile,
  nodes: Nodes,
  deps: { execChannel?: typeof execRemoteNodeChannel } = {},
): AntigravityCustomLoginLaunch {
  if (profile.provider !== 'antigravity')
    fail('INVALID_REQUEST', 'Sign-in is only offered for Antigravity CLI.');
  const node = nodes.config(profile.node_id);
  if (nodes.poolStatus(node.id).manually_stopped)
    fail('NODE_STOPPED', 'Reconnect this server before signing in.');
  const isWindows = node.remote_platform === 'windows';
  const remotePlatform = isWindows ? 'windows' : 'linux';
  const executable = validateRemoteAntigravityExecutable(profile.executable, remotePlatform);
  const native = profile.native_config?.kind === 'antigravity' ? profile.native_config : undefined;
  const appDir = native?.app_data_dir ?? 'crossnode';
  const geminiDir = native?.gemini_dir ?? '';
  const scopeKey = antigravityLoginScopeKey({ ...profile, executable }, remotePlatform)!;
  const command = isWindows
    ? (`$env:SSH_CONNECTION='1'; ${/\s/.test(executable) ? `& "${executable}"` : executable} acp --login` +
      (geminiDir ? ` --gemini-dir "${geminiDir}"` : '') +
      ` --app-data-dir ${appDir}`)
    : (`SSH_CONNECTION=1 ${shellQuote(executable)} acp --login` +
      (geminiDir ? ` --gemini-dir ${shellQuote(geminiDir)}` : '') +
      ` --app-data-dir ${shellQuote(appDir)}`);

  return {
    executable,
    scopeKey,
    nodeId: profile.node_id,
    command,
    spawn: async () => {
      await nodes.ensureConnected(node.id);
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const stdin = new PassThrough();
      const emitter = new EventEmitter();
      let activeChannel: Awaited<ReturnType<typeof execRemoteNodeChannel>>['channel'] | null = null;
      let closed = false;

      const launchAttempt = async (useWindowsLogon: boolean) => {
        const nodeArgs = [
          '--input-type=module',
          '-e',
          REMOTE_AGY_LOGIN_EVAL,
          '--',
          executable,
          appDir,
          geminiDir,
          useWindowsLogon ? '0' : '1',
        ];
        const { channel, usedWindowsLogon } = await (deps.execChannel ?? execRemoteNodeChannel)(
          nodes,
          node.id,
          nodeArgs,
          { useWindowsLogon },
        );
        activeChannel = channel;
        let sawOutput = false;
        let exitCode: number | null = null;
        channel.on('data', (chunk: Buffer) => {
          sawOutput = true;
          stdout.write(chunk);
        });
        channel.stderr.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8');
          if (usedWindowsLogon && text.includes('WINDOWS_LOGON_EXEC_FAILED:')) return;
          sawOutput = true;
          stderr.write(chunk);
        });
        const forwardInput = (chunk: Buffer) => {
          if (activeChannel === channel) {
            try { channel.write(chunk); } catch {}
          }
        };
        stdin.on('data', forwardInput);
        channel.once('exit', (code?: number) => {
          if (typeof code === 'number') exitCode = code;
        });
        channel.once('error', (err: Error) => {
          stdin.off('data', forwardInput);
          if (!closed) {
            closed = true;
            emitter.emit('error', err);
          }
        });
        channel.once('close', (code?: number) => {
          stdin.off('data', forwardInput);
          const finalCode = typeof code === 'number' ? code : exitCode;
          if (!closed && usedWindowsLogon && finalCode === WINDOWS_LOGON_EXEC_FAILED_EXIT && !sawOutput) {
            void launchAttempt(false).catch(() => {
              if (!closed) {
                closed = true;
                emitter.emit('close', 1);
              }
            });
            return;
          }
          if (!closed) {
            closed = true;
            stdout.end();
            stderr.end();
            emitter.emit('close', finalCode ?? 1);
          }
        });
      };

      await launchAttempt(isWindows);
      const proc: AntigravityLoginProcess = Object.assign(emitter, {
        stdin,
        stdout,
        stderr,
        terminate: async () => {
          closed = true;
          try { stdin.end(); } catch {}
          try { activeChannel?.end(); } catch {}
          try { activeChannel?.close(); } catch {}
        },
      });
      return proc;
    },
  };
}

/**
 * Open the Antigravity CLI's own sign-in in a terminal on this machine. Local
 * only: Antigravity profiles are not supported on remote nodes, and a window
 * opened on a server would not be visible to the owner anyway.
 */
export async function openAgentLogin(input: unknown) {
  const { profile } = antigravityLoginSchema.parse(input);
  if (profile.provider !== 'antigravity')
    fail('INVALID_REQUEST', 'Terminal sign-in is only offered for Antigravity CLI.');
  if (profile.node_id !== 'local')
    fail('AGENT_PLATFORM_UNSUPPORTED', 'Antigravity CLI sign-in runs on this computer only.');
  try {
    return await openAntigravityLogin(profile.executable);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    fail(typeof code === 'string' && /^[A-Z0-9_]{1,100}$/.test(code) ? code : 'LAUNCH_FAILED',
      error instanceof Error ? error.message : 'Could not open the Antigravity CLI sign-in.');
  }
}
const caches = new WeakMap<Nodes, ModelCatalogCache>();
const closed = new WeakSet<Nodes>();
const lifetimes = new WeakMap<Nodes, AbortController>();
const residentReads = new WeakMap<Nodes, Map<string, Promise<ModelCatalog | null>>>();
const catalogIdentities = new WeakMap<Nodes, Map<string, CatalogProfile>>();
const changeListeners = new WeakMap<Nodes, (profile: CatalogProfile, catalog: ModelCatalog) => void>();

export function catalogLookupProfile(profile: CatalogProfile): CatalogProfile {
  const { node_id, provider, executable, executable_args, web_search, max_turns,
    environment_keys, native_config, dsh } = profile;
  return catalogProfileSchema.parse({ node_id, provider, executable, executable_args,
    web_search, max_turns, environment_keys, native_config, dsh });
}

/** Local display metadata only. Never certifies a CLI's identity or execution authority. */
export function observeAgentModelCatalogs(nodes: Nodes, listener: (profile: CatalogProfile, catalog: ModelCatalog) => void) {
  changeListeners.set(nodes, listener);
  cacheFor(nodes);
}
function rememberIdentity(nodes: Nodes, key: string, profile: CatalogProfile) {
  let identities = catalogIdentities.get(nodes);
  if (!identities) { identities = new Map(); catalogIdentities.set(nodes, identities); }
  identities.delete(key);
  identities.set(key, profile);
  while (identities.size > 128) identities.delete(identities.keys().next().value!);
}
function lifetimeFor(nodes: Nodes) {
  if (closed.has(nodes)) fail('DISCONNECTED', 'Model catalog reader has closed.');
  let lifetime = lifetimes.get(nodes);
  if (!lifetime) {
    lifetime = new AbortController();
    lifetimes.set(nodes, lifetime);
  }
  return lifetime;
}
function cacheFor(nodes: Nodes) {
  if (closed.has(nodes)) fail('DISCONNECTED', 'Model catalog reader has closed.');
  let cache = caches.get(nodes);
  if (!cache) {
    cache = new ModelCatalogCache({ db: nodes.db, onChange: (key, catalog) => {
      const profile = catalogIdentities.get(nodes)?.get(key);
      if (profile && !closed.has(nodes)) changeListeners.get(nodes)?.(profile, catalog);
    } });
    caches.set(nodes, cache);
  }
  return cache;
}

async function effectiveCatalogProfile(
  profile: CatalogProfile,
  nodes: Nodes,
): Promise<CatalogProfile> {
  const node = profile.node_id === 'local' ? null : nodes.config(profile.node_id);
  const executable = node
    ? (profile.executable ??
      (profile.provider === 'codex'
        ? node.remote_codex
        : profile.provider === 'dsh'
          ? node.remote_dsh
          : profile.provider === 'claude'
            ? node.remote_claude
            : profile.provider === 'minimax'
              ? node.remote_minimax
              : profile.provider === 'zcode'
                ? node.remote_zcode
                : profile.provider === 'grok'
                  ? node.remote_grok
                  : profile.provider === 'hermes'
                    ? node.remote_hermes
                    : undefined))
    : await quotaExecutable(profile);
  return { ...profile, executable };
}

export async function modelCatalogKey(input: CatalogProfile, nodes: Nodes) {
  const profile = await effectiveCatalogProfile(catalogProfileSchema.parse(input), nodes);
  const key = await resolvedModelCatalogKey(profile, nodes);
  rememberIdentity(nodes, key, profile);
  return key;
}

async function resolvedModelCatalogKey(input: CatalogProfile, nodes: Nodes) {
  const {
    id: _id,
    name: _name,
    model: _model,
    model_provider: _provider,
    reasoning_effort: _effort,
    subagent_policy: _subagentPolicy,
    ...profile
  } = input;
  const node = profile.node_id === 'local' ? null : nodes.config(profile.node_id);
  const executable = profile.executable;
  const localFiles: string[] = [];
  let nativeSources: unknown = null;
  if (!node) {
    if (executable) localFiles.push(executable);
    const native = profile.native_config;
    if (native?.kind === 'codex' && native.home) {
      localFiles.push(path.join(native.home, 'config.toml'));
      localFiles.push(path.join(native.home, 'auth.json'));
      if (native.profile) localFiles.push(path.join(native.home, native.profile + '.config.toml'));
    }
    if (profile.provider === 'claude') {
      const configDirectory = native?.kind === 'claude' ? native.config_dir : process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
      localFiles.push(path.join(configDirectory, 'settings.json'), path.join(configDirectory, '.credentials.json'));
    }
    if (profile.provider === 'minimax') {
      const dataDir = minimaxDataDirectory(native?.kind === 'minimax' ? native : { kind: 'minimax' }, process.env);
      localFiles.push(
        path.join(dataDir, 'auth.json'),
        path.join(dataDir, 'config.json'),
        path.join(dataDir, 'settings.json'),
      );
    }
    if (profile.provider === 'zcode') {
      const v2Dir = zcodeV2Dir(process.env, native?.kind === 'zcode' ? native.data_dir : undefined);
      localFiles.push(
        path.join(v2Dir, 'credentials.json'),
        path.join(v2Dir, 'provider_config.json'),
        path.join(v2Dir, 'coding-plan-cache.json'),
      );
    }
    if (profile.provider === 'grok') {
      const grokHome = grokHomeDirectory(
        native?.kind === 'grok' ? native : { kind: 'grok' },
        process.env,
        executable,
      );
      localFiles.push(
        path.join(grokHome, 'auth.json'),
        path.join(grokHome, 'config.toml'),
      );
    }
    if (profile.provider === 'hermes') {
      const hermesHome = hermesHomeDirectory(
        native?.kind === 'hermes' ? native : { kind: 'hermes' },
        process.env,
      );
      localFiles.push(
        path.join(hermesHome, 'config.yaml'),
        path.join(hermesHome, '.env'),
      );
    }
    if (native?.kind === 'dsh') {
      if (native.provider_file) localFiles.push(native.provider_file);
      else if (native.home) {
        for (const name of ['cordis.yml', 'cordis.patch.yml'])
          localFiles.push(path.join(native.home, 'profiles', native.profile ?? 'web', name));
        // Bundle defaults can change without touching the user's profile patch.
        // A failed composition must not retain a formerly complete catalog.
        try {
          nativeSources = hash(
            canonical(
              await readDshNativeProfile(
                native.home,
                native.profile,
                dshNativeResolutionOptions({ executable, executable_args: profile.executable_args }),
              ),
            ),
          );
        } catch (error) {
          nativeSources =
            error instanceof CrossnodeError ? error.code : 'NATIVE_CONFIG_UNAVAILABLE';
        }
      }
    }
  }
  const versions = await Promise.all(
    localFiles.map(async (file) => {
      try {
        const stat = await fs.stat(file);
        return [String(file), stat.mtimeMs, stat.size];
      } catch {
        return [String(file), null];
      }
    }),
  );
  return hash(
    canonical(JSON.parse(JSON.stringify({
      schema: 1,
      profile: { ...profile, executable, environment_keys: [...profile.environment_keys].sort() },
      // Display names/revision counters and reader build timestamps do not change
      // which account/runtime a saved list belongs to. Execution fields still do.
      node: node ? { ...node, name: undefined } : null,
      local_environment: !node ? hash(canonical(Object.fromEntries(
        [...new Set([...profile.environment_keys, 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY',
          'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME',
          ...(profile.provider === 'minimax' ? ['MINIMAX_DATA_DIR', 'MINIMAX_API_KEY'] : []),
          ...(profile.provider === 'zcode' ? ['ZCODE_DATA_BASE_DIR', 'ZAI_API_KEY', 'ZHIPU_API_KEY', 'BIGMODEL_API_KEY'] : []),
          ...(profile.provider === 'grok' ? ['GROK_HOME', 'XAI_API_KEY'] : []),
          ...(profile.provider === 'hermes' ? ['HERMES_HOME', 'OPENROUTER_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'] : [])])]
          .sort().map(key => [key, process.env[key] ?? null]),
      ))) : null,
      versions,
      nativeSources,
    }))),
  ).replace(/^sha256:/, '');
}

export async function seedAgentModelCatalog(
  profile: CatalogProfile,
  catalog: ModelCatalog,
  nodes: Nodes,
) {
  if (closed.has(nodes)) return;
  cacheFor(nodes).seed(await modelCatalogKey(profile, nodes), catalog);
}
export async function closeAgentModelCatalogs(nodes: Nodes) {
  closed.add(nodes);
  lifetimes.get(nodes)?.abort();
  await caches.get(nodes)?.close();
  catalogIdentities.delete(nodes);
  changeListeners.delete(nodes);
}

export async function readAgentModels(
  input: unknown,
  nodes: Nodes,
  options: { timeoutMs?: number; readResident?: (profile: CatalogProfile, signal: AbortSignal) => Promise<ModelCatalog | null>;
    identityRechecked?: boolean } = {},
): Promise<ModelCatalog> {
  const { profile, refresh, cached_only } = agentModelsSchema.parse(input);
  const node = profile.node_id === 'local' ? null : nodes.config(profile.node_id);
  const timeout = options.timeoutMs ?? MODEL_CATALOG_TIMEOUT_MS;
  const deadline = performance.now() + timeout;
  try {
    const { effectiveProfile, key } = await withModelCatalogDeadline(
      async (requestSignal) => {
        // Resolve once so the cache identity and metadata subprocess use the same binary.
        const effectiveProfile = await effectiveCatalogProfile(profile, nodes);
        const key = await resolvedModelCatalogKey(effectiveProfile, nodes);
        requestSignal.throwIfAborted();
        return { effectiveProfile, key };
      }, timeout, lifetimeFor(nodes).signal,
    );
    rememberIdentity(nodes, key, effectiveProfile);
    const cache = cacheFor(nodes);
    if (cached_only) return cache.peek(key) ?? {
      ...emptyModelCatalog(profile.provider, 'MODEL_CATALOG_PENDING'),
      cache: { status: 'miss', age_ms: 0, refreshing: false, identity: key },
    };
    const result = await cache.read(
          key,
          async (signal) => {
            const started = performance.now();
            const executable = effectiveProfile.executable;
            if (!executable) return emptyModelCatalog(profile.provider, 'EXECUTABLE_REQUIRED');
            try {
              if (node) {
                if (nodes.poolStatus(node.id).manually_stopped)
                  fail('NODE_STOPPED', 'Reconnect this server before reading its models.');
                await nodes.beforeAutomaticConnect?.(node.id, signal);
              }
              signal.throwIfAborted();
              // Claude, Antigravity, MiniMax, and ZCode share their resident session catalog for cold display;
              // Codex's resident reader performs a fresh model/list, including refreshes.
              if ((effectiveProfile.provider==='codex' || !refresh && !cache.peek(key) && (effectiveProfile.provider==='claude' || effectiveProfile.provider==='antigravity' || effectiveProfile.provider==='minimax' || effectiveProfile.provider==='zcode' || effectiveProfile.provider==='grok' || effectiveProfile.provider==='hermes')) && options.readResident) {
                let reads = residentReads.get(nodes);
                if (!reads) { reads = new Map(); residentReads.set(nodes, reads); }
                let pending = reads.get(key);
                if (!pending) {
                  pending = options.readResident(effectiveProfile, signal).catch(() => null);
                  reads.set(key, pending);
                  const owned = pending;
                  void pending.finally(() => { if (reads!.get(key) === owned) reads!.delete(key); });
                }
                const resident = modelCatalogSchema.safeParse(await pending);
                signal.throwIfAborted();
                if (resident.success && resident.data.provider === effectiveProfile.provider &&
                    resident.data.source === 'agent' && !resident.data.reason) return resident.data;
              }
              if (node) await nodes.ensureConnected(node.id, signal);
              signal.throwIfAborted();
              const connected = performance.now();
              const result = node
                ? await readRemoteModelCatalog(effectiveProfile, nodes, signal)
                : await readLocalModelCatalog(effectiveProfile, 15000, signal);
              // A local CLI may renew its credential file while initializing.
              // Recollect under the resulting identity instead of persisting a
              // successful directory that the next local lookup cannot find.
              if (!result.reason && await resolvedModelCatalogKey(effectiveProfile, nodes) !== key)
                return emptyModelCatalog(profile.provider, 'MODEL_CATALOG_IDENTITY_CHANGED');
              const ended = performance.now();
              return {
                ...result,
                timings: {
                  connection_ms: Math.round(connected - started),
                  runner_ms: Math.round(ended - connected),
                  total_ms: Math.round(ended - started),
                  transport:
                    result.timings?.transport ?? (node ? ('stdin' as const) : ('local' as const)),
                },
              };
            } catch (error) {
              if (signal.aborted) throw error;
              return emptyModelCatalog(
                profile.provider,
                error instanceof CrossnodeError ? error.code : 'MODEL_CATALOG_UNAVAILABLE',
              );
            }
          },
          { refresh, timeoutMs: Math.max(0, deadline - performance.now()) },
        );
    if (result.reason === 'MODEL_CATALOG_IDENTITY_CHANGED' && !options.identityRechecked)
      return readAgentModels({ profile, refresh: true }, nodes, {
        ...options, identityRechecked: true, timeoutMs: Math.max(0, deadline - performance.now()),
      });
    return result;
  } catch (error) {
    return emptyModelCatalog(
      profile.provider,
      error instanceof CrossnodeError ? error.code : 'MODEL_CATALOG_UNAVAILABLE',
    );
  }
}
