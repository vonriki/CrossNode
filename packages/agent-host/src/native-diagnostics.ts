import path from 'node:path';
import os from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import { agentProfileSchema } from './profile.ts';
import type { AgentProfile } from './profile.ts';
import { resolveAgentExecutableUpdate } from './agent-executable-update.ts';
import { runtimeSettings, agentEnvironment } from './runtime-settings.ts';
import { codexOverrides } from './codex.ts';
import { terminateOwned } from './owned-process.ts';
import {
  executionHome,
  inspectNativeConfiguration,
  nativeAgentEnvironment,
  nativeCodexArguments,
  supportsNamedCodexConfiguration,
} from './native-config.ts';
import { dshNativeResolutionOptions } from './dsh-native.ts';

const reasonSchema = z.enum([
  'EXECUTABLE_CHECK_FAILED',
  'VERSION_UNRECOGNIZED',
  'ENVIRONMENT_UNAVAILABLE',
  'NATIVE_CONFIG_UNAVAILABLE',
  'NATIVE_CONFIG_INVALID',
  'NATIVE_CONFIG_UNSUPPORTED',
  'NATIVE_CONFIG_CHANGED',
  'NATIVE_CONFIG_UNPINNED',
  'NATIVE_PROVIDER_UNAVAILABLE',
  'NATIVE_PROFILE_UNSUPPORTED',
  'INVALID_CONFIG',
  'SCOPE_DENIED',
  'NATIVE_INSPECTION_FAILED',
  'IMPLICIT_NATIVE_CONFIGURATION_NOT_INSPECTED',
  'AUTH_DIRECTORY_ONLY_SETTINGS_SOURCES_DISABLED',
  'NATIVE_CONFIG_DIRECTORY_REFERENCE',
  'AUTH_STATUS_UNSUPPORTED',
  'CODEX_ACCOUNT_CHECK_FAILED',
  'CODEX_ACCOUNT_CHECK_TIMEOUT',
  'CODEX_ACCOUNT_CHECK_LIMIT',
  'CODEX_ACCOUNT_STATUS_UNRECOGNIZED',
  'CLAUDE_AUTH_CHECK_FAILED',
  'CLAUDE_AUTH_CHECK_TIMEOUT',
  'CLAUDE_AUTH_CHECK_LIMIT',
  'CLAUDE_AUTH_STATUS_UNRECOGNIZED',
  'CLAUDE_AUTH_CONFIG_MISMATCH',
  'EXTERNAL_PROVIDER_CREDENTIALS_NOT_VERIFIED',
  'NATIVE_ACCOUNT_NOT_VALIDATED_WITH_PROVIDER',
  'NATIVE_ACCOUNT_MISSING',
  'NATIVE_CONFIGURATION_NOT_PINNED',
  'NODE_DISCONNECTED',
  'NODE_STOPPED',
  'DISCONNECTED',
  'AUTH_REQUIRED',
  'CANCELLED',
  'BUSY',
  'SSH_HOST_KEY_MISMATCH',
  'SSH_AUTH_FAILED',
  'SSH_TIMEOUT',
  'SSH_CONNECTION_REFUSED',
  'SSH_NETWORK_UNREACHABLE',
  'SSH_CONNECTION_RESET',
  'SSH_CONNECT_FAILED',
  'CREDENTIAL_BINDING_MISMATCH',
  'CREDENTIAL_STORAGE_UNAVAILABLE',
  'CREDENTIAL_STORAGE_UNSUPPORTED',
  'CREDENTIAL_CORRUPT',
  'DIAGNOSTIC_RUNNER_UNAVAILABLE',
  'DIAGNOSTIC_OUTPUT_INVALID',
  'DIAGNOSTIC_TIMEOUT',
]);
export { reasonSchema as nativeDiagnosticReasonSchema };
export const nativeDiagnosticResultSchema = z
  .object({
    model_called: z.literal(false),
    model_verified: z.literal(false),
    tool_roundtrip_verified: z.literal(false),
    checked_at: z.string().datetime(),
    executable: z
      .object({
        available: z.boolean(),
        version: z.string().max(100).nullable(),
        reason: reasonSchema.nullable(),
      })
      .strict(),
    execution: z
      .object({
        checked: z.boolean(),
        actual_user: z.string().max(256).nullable(),
        actual_uid: z.number().int().nullable(),
        home_source: z.enum(['HOME', 'USERPROFILE', 'os_homedir', 'unknown']),
        home_matches_os_account: z.boolean().nullable(),
      })
      .strict(),
    environment: z
      .array(
        z
          .object({
            name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/),
            present: z.boolean().nullable(),
            selected: z.boolean(),
          })
          .strict(),
      )
      .max(128),
    native_configuration: z
      .object({
        kind: z.enum(['codex', 'claude', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok', 'hermes', 'implicit']),
        reference: z.string().max(4096).nullable(),
        profile: z.string().max(100).nullable(),
        status: z.enum(['valid', 'unavailable', 'invalid', 'unknown']),
        binding_status: z.enum(['pinned', 'unpinned', 'changed', 'not_applicable', 'unknown']),
        content_hash: z
          .string()
          .regex(/^sha256:[a-f0-9]{64}$/)
          .nullable(),
        reason: reasonSchema.nullable(),
        environment_keys: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)).max(64),
      })
      .strict(),
    authentication: z
      .object({
        state: z.enum([
          'unknown',
          'native_account_present',
          'native_account_absent',
          'external_provider',
        ]),
        source: z.enum(['codex_account_read', 'claude_auth_status', 'unsupported', 'not_checked']),
        mechanism: z.enum([
          'chatgpt',
          'claude_ai',
          'oauth_token',
          'api_key',
          'api_key_helper',
          'third_party',
          'unknown',
        ]),
        requires_openai_auth: z.boolean().nullable(),
        credential_usability_verified: z.literal(false),
        reason: reasonSchema.nullable(),
      })
      .strict(),
  })
  .strict();
export type NativeDiagnosticResult = z.infer<typeof nativeDiagnosticResultSchema>;
type Authentication = NativeDiagnosticResult['authentication'];

const unknownAuth = (
  reason: Authentication['reason'],
  source: Authentication['source'] = 'not_checked',
): Authentication => ({
  state: 'unknown',
  source,
  mechanism: 'unknown',
  requires_openai_auth: null,
  credential_usability_verified: false,
  reason,
});

/** Projects native status into a closed, non-PII shape; never returns email, tokens or raw frames. */
export function redactCodexAccountStatus(value: unknown): Authentication {
  if (!value || typeof value !== 'object')
    return unknownAuth('CODEX_ACCOUNT_STATUS_UNRECOGNIZED', 'codex_account_read');
  const row = value as Record<string, any>;
  if (typeof row.requiresOpenaiAuth !== 'boolean')
    return unknownAuth('CODEX_ACCOUNT_STATUS_UNRECOGNIZED', 'codex_account_read');
  const mechanism =
    row.account?.type === 'chatgpt' || row.account?.type === 'chatgptAuthTokens'
      ? 'chatgpt'
      : row.account?.type === 'apiKey'
        ? 'api_key'
        : 'unknown';
  if (!row.requiresOpenaiAuth)
    return {
      state: 'external_provider',
      source: 'codex_account_read',
      mechanism,
      requires_openai_auth: false,
      credential_usability_verified: false,
      reason: 'EXTERNAL_PROVIDER_CREDENTIALS_NOT_VERIFIED',
    };
  if (row.account === null)
    return {
      state: 'native_account_absent',
      source: 'codex_account_read',
      mechanism: 'unknown',
      requires_openai_auth: true,
      credential_usability_verified: false,
      reason: 'NATIVE_ACCOUNT_MISSING',
    };
  if (mechanism === 'unknown')
    return unknownAuth('CODEX_ACCOUNT_STATUS_UNRECOGNIZED', 'codex_account_read');
  return {
    state: 'native_account_present',
    source: 'codex_account_read',
    mechanism,
    requires_openai_auth: true,
    credential_usability_verified: false,
    reason: 'NATIVE_ACCOUNT_NOT_VALIDATED_WITH_PROVIDER',
  };
}

/** Auth status is local credential discovery, not a provider/model usability check. */
export function redactClaudeAuthStatus(
  value: unknown,
  environment: NodeJS.ProcessEnv,
): Authentication {
  const unknown = (reason: Authentication['reason']) => unknownAuth(reason, 'claude_auth_status');
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return unknown('CLAUDE_AUTH_STATUS_UNRECOGNIZED');
  const row = value as Record<string, unknown>;
  if (typeof row.loggedIn !== 'boolean') return unknown('CLAUDE_AUTH_STATUS_UNRECOGNIZED');
  // configDirectory was added in 2.1.268. Older CLI results can still be read;
  // when the field exists it must describe the configuration actually selected.
  if (row.configDirectory !== undefined) {
    if (typeof row.configDirectory !== 'string' || !path.isAbsolute(row.configDirectory))
      return unknown('CLAUDE_AUTH_STATUS_UNRECOGNIZED');
    const selected =
      environment.CLAUDE_CONFIG_DIR ?? path.join(executionHome(environment).directory, '.claude');
    const normalize = (value: string) =>
      process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
    if (normalize(selected) !== normalize(row.configDirectory))
      return unknown('CLAUDE_AUTH_CONFIG_MISMATCH');
  }
  const mechanisms: Record<string, Authentication['mechanism']> = {
    'claude.ai': 'claude_ai',
    oauth_token: 'oauth_token',
    api_key: 'api_key',
    api_key_helper: 'api_key_helper',
    third_party: 'third_party',
    none: 'unknown',
  };
  if (typeof row.authMethod !== 'string' || !Object.hasOwn(mechanisms, row.authMethod))
    return unknown('CLAUDE_AUTH_STATUS_UNRECOGNIZED');
  if (row.loggedIn === (row.authMethod === 'none'))
    return unknown('CLAUDE_AUTH_STATUS_UNRECOGNIZED');
  const external =
    row.authMethod === 'third_party' ||
    (typeof row.apiProvider === 'string' && !['firstParty', 'anthropic'].includes(row.apiProvider));
  return {
    state: !row.loggedIn
      ? 'native_account_absent'
      : external
        ? 'external_provider'
        : 'native_account_present',
    source: 'claude_auth_status',
    mechanism: mechanisms[row.authMethod]!,
    requires_openai_auth: null,
    credential_usability_verified: false,
    reason: !row.loggedIn
      ? 'NATIVE_ACCOUNT_MISSING'
      : external
        ? 'EXTERNAL_PROVIDER_CREDENTIALS_NOT_VERIFIED'
        : 'NATIVE_ACCOUNT_NOT_VALIDATED_WITH_PROVIDER',
  };
}

/** Only `auth status`: no login, token refresh, session, MCP or model request. */
export async function readClaudeNativeAccount(options: {
  executable: string;
  executableArgs: string[];
  environment: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<Authentication> {
  return new Promise((resolve) => {
    execFile(
      options.executable,
      [...options.executableArgs, 'auth', 'status'],
      {
        env: options.environment,
        cwd: os.tmpdir(),
        windowsHide: true,
        encoding: 'utf8',
        timeout: Math.min(options.timeoutMs ?? 10000, 10000),
        maxBuffer: 65536,
      },
      (error, stdout, stderr) => {
        const unknown = (reason: Authentication['reason']) =>
          unknownAuth(reason, 'claude_auth_status');
        if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
          return resolve(unknown('CLAUDE_AUTH_CHECK_LIMIT'));
        if (error?.killed) return resolve(unknown('CLAUDE_AUTH_CHECK_TIMEOUT'));
        const code = error?.code ?? 0;
        // Official unauthenticated JSON exits 1, so parse it before classifying a failure.
        if (code === 0 || code === 1) {
          try {
            const value = JSON.parse(stdout);
            if (value?.loggedIn !== (code === 0))
              return resolve(unknown('CLAUDE_AUTH_STATUS_UNRECOGNIZED'));
            return resolve(redactClaudeAuthStatus(value, options.environment));
          } catch {
            /* stderr is examined only for unsupported old commands, never returned. */
          }
        }
        if (
          /unknown (?:command|subcommand)[^\r\n]*(?:auth|status)|unrecognized (?:command|subcommand)[^\r\n]*(?:auth|status)/i.test(
            stderr,
          )
        )
          return resolve(unknownAuth('AUTH_STATUS_UNSUPPORTED', 'unsupported'));
        resolve(
          unknown(
            code === 0 || code === 1
              ? 'CLAUDE_AUTH_STATUS_UNRECOGNIZED'
              : 'CLAUDE_AUTH_CHECK_FAILED',
          ),
        );
      },
    );
  });
}

/** No thread/turn/login/refresh request is ever sent by this diagnostic. */
export interface CodexAccountQueryOptions {
  executable: string;
  executableArgs: string[];
  environment: NodeJS.ProcessEnv;
  nativeConfig?: AgentProfile['native_config'];
  timeoutMs?: number;
  signal?: AbortSignal;
}

export async function readCodexNativeAccount(options:CodexAccountQueryOptions):Promise<Authentication>{
  return queryCodexNativeAccount(options,redactCodexAccountStatus,reason=>unknownAuth(reason,'codex_account_read'));
}

export async function queryCodexNativeAccount<T>(options:CodexAccountQueryOptions,project:(value:unknown)=>T,
  unavailable:(reason:'CODEX_ACCOUNT_CHECK_TIMEOUT'|'CODEX_ACCOUNT_CHECK_FAILED'|'CODEX_ACCOUNT_CHECK_LIMIT')=>T):Promise<T>{
  const args = [
    ...options.executableArgs,
    ...nativeCodexArguments(options.nativeConfig),
    'app-server',
    '--listen',
    'stdio://',
  ];
  for (const [key, value] of Object.entries(codexOverrides))
    args.push('-c', key + '=' + JSON.stringify(value));
  return new Promise((resolve) => {
    const child = spawn(options.executable, args, {
      env: options.environment,
      cwd: os.tmpdir(),
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let settled = false;
    let finalResult: T | undefined;
    let phase: 'initialize' | 'account' = 'initialize';
    let bytes = 0;
    let buffer = '';
    const decoder = new StringDecoder('utf8');
    const finish = (result: T) => {
      if (settled) return;
      settled = true;
      finalResult = result;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort',abort);
      void terminateOwned(child).catch(() => {});
    };
    const timer = setTimeout(
      () => finish(unavailable('CODEX_ACCOUNT_CHECK_TIMEOUT')),
      Math.min(options.timeoutMs ?? 10000, 10000),
    );
    const abort=()=>finish(unavailable('CODEX_ACCOUNT_CHECK_FAILED'));
    options.signal?.addEventListener('abort',abort,{once:true});
    const send = (message: unknown) => {
      if (!child.stdin.destroyed) child.stdin.write(JSON.stringify(message) + '\n');
    };
    child.stdin.on('error', () => {});
    // Native stderr can contain account details. It is deliberately discarded, not logged.
    child.stderr.resume();
    child.once('error', () =>
      finish(unavailable('CODEX_ACCOUNT_CHECK_FAILED')),
    );
    child.once('close', () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort',abort);
      settled = true;
      resolve(finalResult ?? unavailable('CODEX_ACCOUNT_CHECK_FAILED'));
    });
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      buffer += decoder.write(chunk);
      if (bytes > 256 * 1024 || buffer.length > 65536) {
        finish(unavailable('CODEX_ACCOUNT_CHECK_LIMIT'));
        return;
      }
      let newline: number;
      while (!settled && (newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message: Record<string, any>;
        try {
          message = JSON.parse(line);
        } catch {
          finish(unavailable('CODEX_ACCOUNT_CHECK_FAILED'));
          return;
        }
        if (!message || typeof message !== 'object') {
          finish(unavailable('CODEX_ACCOUNT_CHECK_FAILED'));
          return;
        }
        if (message.method && message.id !== undefined) {
          send({
            id: message.id,
            error: { code: -32601, message: 'Read-only diagnostics do not execute requests.' },
          });
        } else if (message.id === 1 && phase === 'initialize') {
          if (message.error) {
            finish(unavailable('CODEX_ACCOUNT_CHECK_FAILED'));
            return;
          }
          send({ method: 'initialized', params: {} });
          phase = 'account';
          send({ id: 2, method: 'account/read', params: { refreshToken: false } });
        } else if (message.id === 2 && phase === 'account') {
          try {finish(message.error?unavailable('CODEX_ACCOUNT_CHECK_FAILED'):project(message.result));}
          catch {finish(unavailable('CODEX_ACCOUNT_CHECK_FAILED'));}
        }
      }
    });
    if(options.signal?.aborted){abort();return;}
    send({
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: {
          name: 'crossnode_native_diagnostics',
          title: 'Crossnode diagnostics',
          version: '0.1.0',
        },
        capabilities: { experimentalApi: true },
      },
    });
  });
}

export function unavailableNativeDiagnostic(
  profile: AgentProfile,
  reason: NativeDiagnosticResult['executable']['reason'],
): NativeDiagnosticResult {
  return {
    model_called: false,
    model_verified: false,
    tool_roundtrip_verified: false,
    checked_at: new Date().toISOString(),
    executable: { available: false, version: null, reason },
    execution: {
      checked: false,
      actual_user: null,
      actual_uid: null,
      home_source: 'unknown',
      home_matches_os_account: null,
    },
    environment: profile.environment_keys.map((name) => ({ name, present: null, selected: true })),
    native_configuration: {
      kind: profile.native_config?.kind ?? 'implicit',
      reference: null,
      profile: null,
      status: 'unknown',
      binding_status: 'unknown',
      content_hash: null,
      reason,
      environment_keys: [],
    },
    authentication: unknownAuth(reason),
  };
}

/** Strip all case variants of `AGY_CLI_DISABLE_AUTO_UPDATE` and force `'true'`. */
function disableAntigravityAutoUpdate(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (key.toUpperCase() === 'AGY_CLI_DISABLE_AUTO_UPDATE') continue;
    next[key] = value;
  }
  next.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  return next;
}

/** Version-only probe on the execution node. No account or native configuration reads. */
export async function checkNativeExecutable(
  profile: AgentProfile,
  options: { environment?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<NativeDiagnosticResult['executable']> {
  const selected = await resolveAgentExecutableUpdate({
    provider: profile.provider,
    executable: profile.executable ?? '',
    executable_args: profile.executable_args,
  });
  if (options.signal?.aborted) return { available: false, version: null, reason: 'CANCELLED' };
  const baseEnv = options.environment ?? agentEnvironment(profile.environment_keys);
  const env =
    profile.provider === 'antigravity'
      ? disableAntigravityAutoUpdate(baseEnv)
      : profile.provider === 'minimax'
        ? { ...baseEnv, MCODE_DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1' }
        : baseEnv;
  let launchExecutable = selected.executable;
  let launchArgs: string[] = [...profile.executable_args];
  if (profile.provider === 'minimax' && launchExecutable) {
    try {
      const { resolveMinimaxLaunchExecutable } = await import('./minimax-runtime.ts');
      const resolved = await resolveMinimaxLaunchExecutable(launchExecutable, launchArgs);
      launchExecutable = resolved.executable;
      launchArgs = resolved.executableArgs;
    } catch {}
  } else if (profile.provider === 'zcode' && /\.(?:cmd|bat|cjs|js|mjs)$/i.test(launchExecutable)) {
    try {
      const { resolveZcodeLaunchExecutable } = await import('./zcode-credentials.ts');
      const resolved = await resolveZcodeLaunchExecutable(launchExecutable, launchArgs, env);
      launchExecutable = resolved.executable;
      launchArgs = resolved.executableArgs;
    } catch {}
  }
  return new Promise((resolve) => {
    execFile(
      launchExecutable,
      [...launchArgs, '--version'],
      {
        env,
        timeout: options.timeoutMs ?? 10000,
        signal: options.signal,
        maxBuffer: 16384,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout) => {
        const version =
          stdout?.match(/\bv?(\d{1,4}\.\d{1,4}\.\d{1,4}(?:[-+][A-Za-z0-9.-]{1,60})?)\b/)?.[1] ??
          null;
        resolve({
          available: !error && !!version,
          version,
          reason: error ? 'EXECUTABLE_CHECK_FAILED' : version ? null : 'VERSION_UNRECOGNIZED',
        });
      },
    );
  });
}

/** Runs on the execution node. DSH may resolve its one explicitly referenced native credential. */
export async function diagnoseLocalAgent(
  profileInput: AgentProfile,
): Promise<NativeDiagnosticResult> {
  const profile = agentProfileSchema.parse(profileInput);
  const report = unavailableNativeDiagnostic(profile, null);
  const home = executionHome();
  let account: os.UserInfo<string> | undefined;
  try {
    account = os.userInfo();
  } catch {}
  report.execution = {
    checked: true,
    actual_user: account?.username ?? null,
    actual_uid: typeof process.getuid === 'function' ? process.getuid() : null,
    home_source: home.source,
    home_matches_os_account: account
      ? path.resolve(home.directory) === path.resolve(account.homedir)
      : null,
  };
  const dshOptions = profile.provider === 'dsh' ? dshNativeResolutionOptions(profile) : undefined;
  try {
    report.native_configuration = nativeDiagnosticResultSchema.shape.native_configuration.parse(
      await inspectNativeConfiguration(
        profile.provider,
        profile.native_config,
        process.env,
        false,
        dshOptions,
      ),
    );
  } catch (error) {
    const code = (error as { code?: string }).code;
    const reason = reasonSchema.safeParse(code);
    report.native_configuration = {
      ...report.native_configuration,
      status: code === 'NATIVE_CONFIG_UNAVAILABLE' ? 'unavailable' : 'invalid',
      binding_status: code === 'NATIVE_CONFIG_CHANGED' ? 'changed' : 'unknown',
      reason: reason.success ? reason.data : 'NATIVE_INSPECTION_FAILED',
    };
  }
  const selected = new Set(profile.environment_keys);
  report.environment = [
    ...new Set([...profile.environment_keys, ...report.native_configuration.environment_keys]),
  ].map((name) => ({ name, present: !!process.env[name], selected: selected.has(name) }));
  let resolvedDshEnvironment: NodeJS.ProcessEnv | undefined;
  if (profile.native_config?.kind === 'dsh' && profile.native_config.home) {
    try {
      resolvedDshEnvironment = await nativeAgentEnvironment(
        'dsh',
        runtimeSettings(profile),
        process.env,
        dshOptions,
      );
      report.environment = report.environment.map((entry) => ({
        ...entry,
        present: !!resolvedDshEnvironment![entry.name],
      }));
    } catch {}
  }
  if (report.environment.some((entry) => !entry.present || !entry.selected)) {
    report.executable.reason = 'ENVIRONMENT_UNAVAILABLE';
    report.authentication = unknownAuth('ENVIRONMENT_UNAVAILABLE');
    return nativeDiagnosticResultSchema.parse(report);
  }
  const environment = resolvedDshEnvironment ?? agentEnvironment(profile.environment_keys);
  report.executable = await checkNativeExecutable(profile, { environment });
  if (profile.provider === 'claude' && report.executable.available) {
    try {
      const selectedExecutable = await resolveAgentExecutableUpdate({
        provider: profile.provider,
        executable: profile.executable!,
        executable_args: profile.executable_args,
      });
      report.authentication = await readClaudeNativeAccount({
        executable: selectedExecutable.executable,
        executableArgs: profile.executable_args,
        environment: await nativeAgentEnvironment('claude', runtimeSettings(profile)),
      });
    } catch {
      report.authentication = unknownAuth('NATIVE_INSPECTION_FAILED');
    }
  } else if (profile.provider === 'claude') {
    report.authentication = unknownAuth(report.executable.reason);
  } else if (profile.provider !== 'codex') {
    report.authentication = unknownAuth('AUTH_STATUS_UNSUPPORTED', 'unsupported');
  } else if (profile.native_config && report.native_configuration.binding_status !== 'pinned') {
    report.authentication = unknownAuth('NATIVE_CONFIGURATION_NOT_PINNED');
  } else if (
    profile.native_config?.kind === 'codex' &&
    profile.native_config.profile &&
    !supportsNamedCodexConfiguration(report.executable.version)
  ) {
    report.authentication = unknownAuth('NATIVE_PROFILE_UNSUPPORTED');
  } else if (report.executable.available) {
    try {
      report.authentication = await readCodexNativeAccount({
        executable: profile.executable!,
        executableArgs: profile.executable_args,
        nativeConfig: profile.native_config,
        environment: await nativeAgentEnvironment('codex', runtimeSettings(profile)),
      });
    } catch {
      report.authentication = unknownAuth('NATIVE_INSPECTION_FAILED');
    }
  }
  return nativeDiagnosticResultSchema.parse(report);
}
