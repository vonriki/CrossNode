import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { StringDecoder } from 'node:string_decoder';
import { acpSelectIncludes } from './acp-config-options.ts';
import { resumeAcpSession } from './acp-session-resume.ts';
import type { DashboardUpdate } from '../../contracts/src/dashboard.ts';
import { CrossnodeError } from '../../contracts/src/index.ts';
import { HermesDashboardCollector } from './dashboard-hermes.ts';
import {
  hermesHomeDirectory,
  prepareHermesChildEnvironment,
  type HermesNativeConfig,
} from './hermes-account.ts';
import { hermesLaunchArgs } from './hermes-acp-probe.ts';
import { classifyHermesRpcError, classifyHermesText } from './hermes-diagnostics.ts';
import type { AgentImageInput } from './image-input.ts';
import {
  attachmentTransportLimits,
  imageLimitsForProvider,
  isCanonicalBase64,
} from './image-input.ts';
import type { NativeApprovalHandler } from './native-controls.ts';
import type { NativeForkSpec } from './native-fork.ts';
import type {
  NativeInterjectionCapability,
  NativeInterjectionInput,
  NativeInterjectionResult,
} from './native-interjection.ts';
import type { HermesNativeMetadata } from './native-metadata.ts';
import { formatNativeToolRedirectMessage } from './native-tool-redirects.ts';
import type { NativeUserInputHandler } from './native-user-input.ts';
import { terminateOwned } from './owned-process.ts';
import { SUBAGENT_POLICY_OFF_DENY_REASON } from './subagent-policy.ts';
import {
  SWARM_UNATTENDED_DENY_MESSAGE,
  isNativeInteractivePromptTool,
  isNativeSubagentTool,
  isNativeSwarmOrchestrationTool,
  type SwarmRuntimeControls,
} from './swarm-controls.ts';

type ObjectValue = Record<string, unknown>;
const record = (value: unknown): value is ObjectValue =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_INTERRUPT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_FRAME_BYTES = 32 * 1024 * 1024;
const STDERR_DIAGNOSTIC_LIMIT = 16 * 1024;
const VALID_ID = /^[A-Za-z0-9._:@/-]{1,200}$/;
const TERMINAL_SETUP_AUTH_METHOD_ID = 'hermes-setup';
const HERMES_POISON_ERROR_CODES = new Set([
  'RUNTIME_TRANSPORT_LOST',
  'EXECUTABLE_UNAVAILABLE',
  'ACP_PROTOCOL_INVALID',
  'RUNTIME_FRAME_LIMIT',
  'INTERRUPT_TIMEOUT',
  'RUNTIME_TIMEOUT',
  'RUNTIME_CLOSED',
]);

const validId = (value: unknown): value is string =>
  typeof value === 'string' && VALID_ID.test(value);

const safeLabel = (value: unknown, max = 200): string | null =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value)
    ? value.trim()
    : null;

function makeError(code: string, message: string): CrossnodeError {
  return new CrossnodeError(code, message);
}

export type HermesMcpServer =
  | {
      name: string;
      command: string;
      args: string[];
      env: Array<{ name: string; value: string }>;
    }
  | {
      type: 'http' | 'sse';
      name: string;
      url: string;
      headers: Array<{ name: string; value: string }>;
    };

export type { HermesNativeMetadata };

export interface HermesRuntimeOptions {
  executable: string;
  executableArgs?: string[];
  cwd: string;
  imageOutputDir?: string;
  env?: NodeJS.ProcessEnv;
  mcpConfig?: string;
  mcpServers?: HermesMcpServer[];
  resume?: string;
  fork?: NativeForkSpec;
  initialMode?: 'default' | 'plan';
  model?: string;
  reasoningEffort?: string;
  subagentPolicy?: 'off' | 'balanced' | 'aggressive';
  swarm?: SwarmRuntimeControls;
  nativeControls?: { permission_mode?: string; provider?: string };
  nativeConfig?: HermesNativeConfig;
  nativeApproval?: NativeApprovalHandler;
  nativeUserInput?: NativeUserInputHandler;
  dashboard?: (update: DashboardUpdate) => void;
  onDashboard?: (update: DashboardUpdate) => void;
  onSessionInfo?: (info: { sessionId: string; title: string }) => void;
  progress?: (
    phase: 'starting_cli' | 'initializing_agent' | 'restoring_session' | 'forking_session',
  ) => void;
  signal?: AbortSignal;
  emit?: (event: ObjectValue) => void;
  stderr?: (chunk: Buffer) => void;
  appendSystemPrompt?: string;
  requestTimeoutMs?: number;
  interruptTimeoutMs?: number;
  maxFrameBytes?: number;
}

export interface HermesRuntimePrompt {
  prompt: string;
  mode?: 'default' | 'plan';
  subagentPolicy?: 'off' | 'balanced' | 'aggressive';
  nativeControls?: { permission_mode?: string; provider?: string };
  nativeGoal?: string;
  nativeApproval?: NativeApprovalHandler;
  nativeUserInput?: NativeUserInputHandler;
  images?: AgentImageInput[];
  signal: AbortSignal;
  onSubmissionStarted?: () => void;
  emit: (event: ObjectValue) => void;
}

export interface HermesRuntimeControl {
  action: 'compact';
  instructions?: string;
  signal: AbortSignal;
  emit: (event: ObjectValue) => void;
  onSubmissionStarted?: () => void;
}

export interface HermesRuntimeResult {
  status: string;
  sessionId: string | null;
  reusable: boolean;
  interrupt_receipt?: { cancelled_message_ids: string[]; native_input_id: string };
}

export interface HermesInterruptResult {
  status: 'stopped' | 'unconfirmed' | 'idle';
  reusable: boolean;
  sessionId: string | null;
  cancelledMessageIds: string[];
  reason?: string;
}

export interface HermesRuntime {
  readonly alive: boolean;
  readonly sessionId: string | undefined;
  readonly capabilities: { compact: boolean; plan: boolean };
  readonly interjectionCapability: NativeInterjectionCapability;
  readonly nativeSession: ObjectValue;
  configureTurn(
    settings: {
      model?: string;
      reasoningEffort?: string;
      subagentPolicy?: 'off' | 'balanced' | 'aggressive';
    },
    signal: AbortSignal,
  ): Promise<boolean>;
  readMetadata?(
    selection?: { title?: boolean },
    signal?: AbortSignal,
  ): Promise<HermesNativeMetadata | undefined>;
  interruptCurrent(signal?: AbortSignal): Promise<HermesInterruptResult>;
  interject(input: NativeInterjectionInput): Promise<NativeInterjectionResult>;
  prompt(options: HermesRuntimePrompt): Promise<HermesRuntimeResult>;
  control(options: HermesRuntimeControl): Promise<HermesRuntimeResult>;
  close(): Promise<void>;
}

export type PreparedHermesRuntime = {
  readonly alive: boolean;
  readonly sessionId: undefined;
  activateSession(options: HermesRuntimeOptions): Promise<HermesRuntime>;
  close(): Promise<void>;
};

async function parseMcpConfig(mcpConfigPath: string | undefined): Promise<{
  servers: HermesMcpServer[];
  bridgeNames: string[];
}> {
  if (!mcpConfigPath) return { servers: [], bridgeNames: [] };
  let parsed: unknown;
  try {
    const raw = await fs.readFile(mcpConfigPath, 'utf8');
    parsed = JSON.parse(raw);
  } catch {
    return { servers: [], bridgeNames: [] };
  }
  const map = record(parsed) && record(parsed.mcpServers) ? parsed.mcpServers : null;
  if (!map) return { servers: [], bridgeNames: [] };

  const servers: HermesMcpServer[] = [];
  const bridgeNames: string[] = [];
  for (const [name, entry] of Object.entries(map)) {
    if (!record(entry) || !name.trim()) continue;
    bridgeNames.push(name);
    if (typeof entry.url === 'string' && entry.url.trim()) {
      const type = entry.type === 'sse' ? 'sse' : 'http';
      const headersObj = record(entry.headers) ? entry.headers : {};
      const headers = Object.entries(headersObj)
        .filter(([, v]) => typeof v === 'string')
        .map(([k, v]) => ({ name: k, value: String(v) }));
      servers.push({ type, name, url: entry.url.trim(), headers });
    } else if (typeof entry.command === 'string' && entry.command.trim()) {
      const args = Array.isArray(entry.args)
        ? entry.args.filter((a): a is string => typeof a === 'string')
        : [];
      const envObj = record(entry.env) ? entry.env : {};
      const env = Object.entries(envObj)
        .filter(([, v]) => typeof v === 'string')
        .map(([k, v]) => ({ name: k, value: String(v) }));
      servers.push({ name, command: entry.command.trim(), args, env });
    }
  }
  return { servers, bridgeNames };
}

function isCrossnodeBridgeTool(
  toolName: string | null | undefined,
  rawInput: ObjectValue,
  hasCrossnodeBridge: boolean,
): string | null {
  if (!hasCrossnodeBridge) return null;
  const candidate =
    typeof rawInput.tool_name === 'string' && rawInput.tool_name.trim()
      ? rawInput.tool_name.trim()
      : typeof toolName === 'string' && toolName.trim()
        ? toolName.trim()
        : '';
  if (!candidate) return null;
  if (
    candidate.startsWith('crossnode__') ||
    candidate.startsWith('mcp__crossnode__') ||
    candidate.startsWith('mcp_crossnode_')
  ) {
    return candidate;
  }
  return null;
}

function findPermissionOptionByKind(
  options: unknown[],
  preferredKind: string,
): ObjectValue | undefined {
  for (const item of options) {
    if (record(item) && item.kind === preferredKind && validId(item.optionId)) return item;
  }
  return undefined;
}

export interface HermesPermissionGateInput {
  toolName: string | null | undefined;
  isBridge: boolean;
  activePermission: string;
  isCompact?: boolean;
  subagentPolicy?: 'off' | 'balanced' | 'aggressive' | null;
  swarm?: SwarmRuntimeControls;
}

export type HermesPermissionGateDecision =
  | { action: 'allow'; reason: 'CROSSNODE_BRIDGE' | 'FULL_ACCESS' }
  | {
      action: 'deny';
      reason:
        | 'READ_ONLY'
        | 'SWARM_NATIVE_ORCHESTRATION_DENIED'
        | 'SUBAGENT_POLICY_OFF'
        | 'SWARM_UNATTENDED';
      message: string;
    }
  | { action: 'delegate' };

const HERMES_ORCHESTRATION_TOOLS = new Set(['cronjob', 'send_message']);
const HERMES_INTERACTIVE_TOOLS = new Set(['clarify']);
const HERMES_SUBAGENT_TOOLS = new Set(['delegate_task']);

/**
 * Pure permission gate for Hermes ACP `session/request_permission` requests.
 * Priority order mirrors Crossnode's Grok ACP gate:
 *   1. Crossnode bridge MCP tools -> allow (`CROSSNODE_BRIDGE`)
 *   2. `read_only` / `crossnode_read_only` / `isCompact` -> deny (`READ_ONLY`)
 *   3. Swarm orchestration / interactive-prompt tools -> deny (`SWARM_NATIVE_ORCHESTRATION_DENIED`)
 *   4. `subagentPolicy === 'off'` or Swarm worker + native subagent tool (`delegate_task`, etc.) -> deny (`SUBAGENT_POLICY_OFF`)
 *   5. `full_access` -> allow (`FULL_ACCESS`)
 *   6. `swarm.unattended` without `full_access` -> deny (`SWARM_UNATTENDED`)
 *   7. Otherwise -> delegate to Crossnode `nativeApproval`
 */
export function evaluateHermesPermissionGate(
  input: HermesPermissionGateInput,
): HermesPermissionGateDecision {
  if (input.isBridge) {
    return { action: 'allow', reason: 'CROSSNODE_BRIDGE' };
  }

  const toolLabel = input.toolName?.trim() || 'hermes_tool';
  const normalizedName = toolLabel.toLowerCase();

  if (
    input.isCompact ||
    input.activePermission === 'read_only' ||
    input.activePermission === 'crossnode_read_only'
  ) {
    return {
      action: 'deny',
      reason: 'READ_ONLY',
      message: formatNativeToolRedirectMessage(
        toolLabel,
        'Read-only mode disables native Hermes tools; use Crossnode MCP tools instead.',
      ),
    };
  }

  if (input.swarm) {
    if (
      isNativeSwarmOrchestrationTool(input.toolName) ||
      HERMES_ORCHESTRATION_TOOLS.has(normalizedName)
    ) {
      return {
        action: 'deny',
        reason: 'SWARM_NATIVE_ORCHESTRATION_DENIED',
        message: formatNativeToolRedirectMessage(
          toolLabel,
          `Native Hermes orchestration tool "${toolLabel}" is disabled in Crossnode Swarm mode; use Crossnode MCP Swarm tools instead.`,
        ),
      };
    }
    if (
      input.swarm.unattended &&
      (isNativeInteractivePromptTool(input.toolName) ||
        HERMES_INTERACTIVE_TOOLS.has(normalizedName))
    ) {
      return {
        action: 'deny',
        reason: 'SWARM_NATIVE_ORCHESTRATION_DENIED',
        message: SWARM_UNATTENDED_DENY_MESSAGE,
      };
    }
  }

  if (
    (input.subagentPolicy === 'off' || input.swarm?.role === 'worker') &&
    (isNativeSubagentTool(input.toolName) || HERMES_SUBAGENT_TOOLS.has(normalizedName))
  ) {
    return {
      action: 'deny',
      reason: 'SUBAGENT_POLICY_OFF',
      message: SUBAGENT_POLICY_OFF_DENY_REASON,
    };
  }

  if (input.activePermission === 'full_access') {
    return { action: 'allow', reason: 'FULL_ACCESS' };
  }

  if (input.swarm?.unattended) {
    return {
      action: 'deny',
      reason: 'SWARM_UNATTENDED',
      message: formatNativeToolRedirectMessage(toolLabel, SWARM_UNATTENDED_DENY_MESSAGE),
    };
  }

  return { action: 'delegate' };
}

/**
 * Best-effort read-only lookup of a persisted Hermes session title from `$HERMES_HOME/state.db`.
 */
export async function readHermesSessionTitle(
  sessionId: string,
  _cwd: string | undefined,
  nativeConfig?: HermesNativeConfig | null,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<{ value: string; source: 'provider' } | undefined> {
  if (!sessionId || signal?.aborted) return undefined;
  const dbPath = path.join(hermesHomeDirectory(nativeConfig, env), 'state.db');
  try {
    await fs.access(dbPath);
  } catch {
    return undefined;
  }
  let db: DatabaseSync | undefined;
  try {
    const sqlite = await import('node:sqlite');
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare('SELECT title FROM sessions WHERE id = ? LIMIT 1').get(sessionId) as
      | { title?: unknown }
      | undefined;
    const title = safeLabel(row?.title, 200);
    return title ? { value: title, source: 'provider' } : undefined;
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}

function selectRuntimeAuthMethod(authMethods: unknown): string | null {
  if (!Array.isArray(authMethods)) return null;
  for (const item of authMethods) {
    if (!record(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const type = typeof item.type === 'string' ? item.type.trim().toLowerCase() : '';
    if (!id || id.toLowerCase() === TERMINAL_SETUP_AUTH_METHOD_ID || type === 'terminal') continue;
    return id;
  }
  return null;
}

function buildPromptBlocks(prompt: string, images?: AgentImageInput[]): ObjectValue[] {
  const blocks: ObjectValue[] = [];
  if (prompt) blocks.push({ type: 'text', text: prompt });
  if (images && images.length > 0) {
    const limits = imageLimitsForProvider('hermes');
    const transport = attachmentTransportLimits;
    if (limits.maxImages !== null && images.length > limits.maxImages) {
      throw makeError(
        'IMAGE_LIMIT_EXCEEDED',
        `Hermes accepts at most ${limits.maxImages} images per message.`,
      );
    }
    let totalBytes = 0;
    for (const img of images) {
      if (!img.image_base64 || !isCanonicalBase64(img.image_base64)) {
        throw makeError('INVALID_IMAGE', 'Image attachment must contain canonical base64 data.');
      }
      const byteLen = Buffer.byteLength(img.image_base64, 'base64');
      totalBytes += byteLen;
      if (byteLen > limits.maxImageBytes || totalBytes > transport.imageTotalBytes) {
        throw makeError('IMAGE_LIMIT_EXCEEDED', 'Image attachment exceeds size limit.');
      }
      blocks.push({
        type: 'image',
        data: img.image_base64,
        mimeType: img.mime_type,
      });
    }
  }
  return blocks;
}

function mapPermissionToHermesMode(permissionMode: string | undefined): string {
  if (permissionMode === 'full_access') return 'dont_ask';
  if (permissionMode === 'auto') return 'accept_edits';
  return 'default';
}

function formatErrorMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message) return cause.message.slice(0, 400);
  if (record(cause) && typeof cause.message === 'string') return cause.message.slice(0, 400);
  return 'Hermes runtime request failed.';
}

type TurnTerminalOutcome = {
  status: 'completed' | 'cancelled' | 'failed' | 'unconfirmed';
  stopReason?: string;
  reusable: boolean;
};

interface ActiveTurn {
  options: HermesRuntimePrompt;
  abort: AbortController;
  nativeInputId: string;
  promptRequestId?: number;
  cancelling: boolean;
  cancelTimer?: ReturnType<typeof setTimeout>;
  isCompact: boolean;
  blockedTools: string[];
  settled: Promise<TurnTerminalOutcome>;
  resolveSettled: (outcome: TurnTerminalOutcome) => void;
}

async function startHermesProcess(
  initialOptions: HermesRuntimeOptions,
  startup: {
    executable: string;
    env: NodeJS.ProcessEnv;
    parkAfterAuth: boolean;
  },
): Promise<{
  readonly alive: boolean;
  activateSession: (
    turnOptions: HermesRuntimeOptions,
    precomputedMcpServers?: HermesMcpServer[],
  ) => Promise<HermesRuntime>;
  close: () => Promise<void>;
}> {
  let options = initialOptions;
  let requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  let interruptTimeoutMs = options.interruptTimeoutMs ?? DEFAULT_INTERRUPT_TIMEOUT_MS;
  let maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  let currentSubagentPolicy = options.subagentPolicy;
  let hasCrossnodeBridge = false;
  let closed = false;
  let poisoned = false;
  let parked = startup.parkAfterAuth;
  let replaying = false;
  let preparingPrompt = false;
  let configuring = false;
  let sessionId: string | undefined;
  let session: ObjectValue = {};
  let initialized: ObjectValue = {};
  let observedSessionTitle: string | undefined;
  let availableCommands = new Set<string>();
  let stderrTail = '';
  let nextId = 1;
  let active: ActiveTurn | undefined;

  const pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (cause: unknown) => void;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  const pendingPermissions = new Map<string | number, () => void>();
  const jsonRpcErrors = new WeakSet<object>();

  const currentModel = (): string | undefined => {
    if (Array.isArray(session.configOptions)) {
      for (const opt of session.configOptions) {
        if (
          record(opt) &&
          (opt.id === 'model' || opt.category === 'model') &&
          typeof opt.currentValue === 'string' &&
          opt.currentValue.trim()
        ) {
          return opt.currentValue.trim();
        }
      }
    }
    if (record(session.models) && typeof session.models.currentModelId === 'string') {
      return session.models.currentModelId.trim() || undefined;
    }
    return options.model;
  };

  const emitDashboard = (update: DashboardUpdate) => {
    options.dashboard?.(update);
    options.onDashboard?.(update);
  };

  const dashboard = new HermesDashboardCollector({
    emit: emitDashboard,
    sessionId: () => sessionId,
    model: currentModel,
  });

  const child = spawn(
    startup.executable,
    hermesLaunchArgs(startup.executable, options.executableArgs ?? []),
    {
      cwd: options.cwd,
      env: startup.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    },
  );

  const sendFrame = (frame: ObjectValue) => {
    if (closed || !child.stdin || child.stdin.destroyed) {
      throw makeError('RUNTIME_TRANSPORT_LOST', 'Hermes ACP stdin is closed.');
    }
    child.stdin.write(`${JSON.stringify(frame)}\n`);
  };

  const notify = (method: string, params: ObjectValue) => {
    try {
      sendFrame({ jsonrpc: '2.0', method, params });
    } catch {
      // ignore notification write error during teardown
    }
  };

  const finishPending = (err: Error) => {
    for (const entry of pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  };

  const cancelAllPendingPermissions = () => {
    for (const cancelFn of pendingPermissions.values()) {
      try {
        cancelFn();
      } catch {
        // ignore
      }
    }
    pendingPermissions.clear();
  };

  const mapDiagnosticError = (cause: unknown): Error => {
    if (cause instanceof CrossnodeError) return cause;
    const classified = classifyHermesRpcError(cause) ?? classifyHermesText(stderrTail);
    if (classified === 'AUTHENTICATION_REQUIRED') {
      return makeError(
        'AUTHENTICATION_REQUIRED',
        'Hermes Agent requires a configured model provider. Run `hermes setup` or `hermes model` and retry.',
      );
    }
    if (classified === 'NETWORK_UNREACHABLE') {
      return makeError('NETWORK_UNREACHABLE', 'Hermes Agent could not reach the model provider.');
    }
    if (classified === 'HERMES_RATE_LIMITED') {
      return makeError('HERMES_RATE_LIMITED', 'Hermes model provider rate limit reached.');
    }
    if (classified === 'CONFIGURATION_ERROR') {
      return makeError('CONFIGURATION_ERROR', formatErrorMessage(cause));
    }
    if (cause instanceof Error) return cause;
    return makeError('HERMES_RUNTIME_ERROR', formatErrorMessage(cause));
  };

  const request = (
    method: string,
    params: ObjectValue,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    if (closed || poisoned) {
      return Promise.reject(makeError('RUNTIME_TRANSPORT_LOST', 'Hermes ACP transport is closed.'));
    }
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : makeError('CANCELLED', 'Request aborted.'),
      );
    }
    return new Promise<unknown>((resolve, reject) => {
      const id = nextId++;
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        pending.delete(id);
        fn();
      };
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              done(() => reject(makeError('RUNTIME_TIMEOUT', `Hermes ACP ${method} timed out.`)));
            }, timeoutMs)
          : undefined;
      const onAbort = () => {
        done(() =>
          reject(
            signal?.reason instanceof Error
              ? signal.reason
              : makeError('CANCELLED', `Hermes ACP ${method} aborted.`),
          ),
        );
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      pending.set(id, {
        resolve: (value) => done(() => resolve(value)),
        reject: (err) => done(() => reject(err)),
        timer,
      });
      try {
        sendFrame({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        done(() => reject(err));
      }
    });
  };

  const close = async () => {
    if (closed) return;
    closed = true;
    cancelAllPendingPermissions();
    finishPending(makeError('RUNTIME_CLOSED', 'Hermes runtime closed.'));
    await terminateOwned(child, { gracefulMs: 1_500 }).catch(() => undefined);
  };

  child.stderr.on('data', (chunk: Buffer) => {
    options.stderr?.(chunk);
    const text = chunk.toString('utf8');
    if (text) {
      stderrTail = `${stderrTail}${text}`.slice(-STDERR_DIAGNOSTIC_LIMIT);
    }
  });

  child.on('error', (err: NodeJS.ErrnoException) => {
    poisoned = true;
    const mapped =
      err?.code === 'ENOENT'
        ? makeError('EXECUTABLE_UNAVAILABLE', `Hermes CLI executable not found: ${startup.executable}`)
        : makeError('RUNTIME_TRANSPORT_LOST', err?.message || 'Hermes process error.');
    finishPending(mapped);
  });

  child.on('close', () => {
    if (!closed) {
      poisoned = true;
      cancelAllPendingPermissions();
      finishPending(
        makeError(
          'RUNTIME_TRANSPORT_LOST',
          stderrTail.trim()
            ? `Hermes ACP process exited unexpectedly: ${stderrTail.trim().slice(-300)}`
            : 'Hermes ACP process exited unexpectedly.',
        ),
      );
    }
  });

  const emitEvent = (event: ObjectValue) => {
    const target = active?.options.emit ?? options.emit;
    if (!target) return;
    if (replaying) {
      target({ ...event, crossnode: { provider: 'hermes', replay: true } });
    } else {
      target(event);
    }
  };

  const emitLifecycle = (eventName: string, payload: ObjectValue = {}) => {
    emitEvent({
      method: 'crossnode/hermes',
      params: { event: eventName, sessionId: sessionId ?? null, ...payload },
    });
  };

  const handlePermissionRequest = (id: string | number, params: ObjectValue) => {
    const toolCall = record(params.toolCall) ? params.toolCall : {};
    const offered = Array.isArray(params.options) ? params.options : [];
    const rawInput = record(toolCall.rawInput) ? toolCall.rawInput : {};

    const nativeToolName =
      safeLabel(rawInput.tool_name) ??
      safeLabel(toolCall.name) ??
      safeLabel(toolCall.title) ??
      'hermes_tool';
    const bridgeToolName = isCrossnodeBridgeTool(nativeToolName, rawInput, hasCrossnodeBridge);

    // Strict allow_once / reject_once selection: never fall back to offered[0] (which could be allow_always).
    const allowOnce = findPermissionOptionByKind(offered, 'allow_once');
    const denyOpt = findPermissionOptionByKind(offered, 'reject_once');

    let replied = false;
    const reply = (outcome: ObjectValue) => {
      if (replied) return;
      replied = true;
      pendingPermissions.delete(id);
      try {
        sendFrame({ jsonrpc: '2.0', id, result: { outcome } });
      } catch {
        // ignore if transport already closed
      }
    };
    const allow = () => {
      if (allowOnce && validId(allowOnce.optionId)) {
        reply({ outcome: 'selected', optionId: allowOnce.optionId });
      } else {
        reply({ outcome: 'cancelled' });
      }
    };
    const deny = (reason: string, message?: string) => {
      active?.blockedTools.push(nativeToolName);
      emitLifecycle('native_permission_blocked', {
        toolCallId: toolCall.toolCallId ?? null,
        tool: nativeToolName,
        reason,
        ...(message ? { message } : {}),
      });
      if (denyOpt && validId(denyOpt.optionId)) {
        reply({ outcome: 'selected', optionId: denyOpt.optionId });
      } else {
        reply({ outcome: 'cancelled' });
      }
    };

    if (active?.cancelling || active?.abort.signal.aborted || active?.options.signal.aborted) {
      reply({ outcome: 'cancelled' });
      return;
    }

    const activePermission =
      active?.options.nativeControls?.permission_mode ??
      options.nativeControls?.permission_mode ??
      'default';
    const activeSubagentPolicy = active?.options.subagentPolicy ?? currentSubagentPolicy;

    const gate = evaluateHermesPermissionGate({
      toolName: nativeToolName,
      isBridge: bridgeToolName !== null,
      activePermission,
      isCompact: Boolean(active?.isCompact),
      subagentPolicy: activeSubagentPolicy,
      swarm: options.swarm,
    });

    if (gate.action === 'allow') {
      allow();
      return;
    }
    if (gate.action === 'deny') {
      deny(gate.reason, gate.message);
      return;
    }

    const approvalHandler = active?.options.nativeApproval ?? options.nativeApproval;
    if (!approvalHandler) {
      deny('APPROVAL_REQUIRED');
      return;
    }
    const signal = active
      ? AbortSignal.any([active.options.signal, active.abort.signal])
      : new AbortController().signal;
    pendingPermissions.set(id, () => reply({ outcome: 'cancelled' }));
    void approvalHandler(
      {
        request_id: `${sessionId ?? 'hermes'}:${String(toolCall.toolCallId ?? id)}`,
        tool_name: nativeToolName,
        input: rawInput,
      },
      signal,
    ).then(
      (decision) => {
        if (replied) return;
        if (decision.behavior === 'allow') allow();
        else deny('USER_DENIED');
      },
      () => {
        if (replied) return;
        deny('APPROVAL_FAILED');
      },
    );
  };

  const handleIncomingFrame = (frame: ObjectValue) => {
    if (
      (typeof frame.id === 'number' || typeof frame.id === 'string') &&
      typeof frame.method === 'string'
    ) {
      if (frame.method === 'session/request_permission' && record(frame.params)) {
        handlePermissionRequest(frame.id, frame.params);
        return;
      }
      try {
        sendFrame({
          jsonrpc: '2.0',
          id: frame.id,
          error: { code: -32601, message: `Unsupported client method: ${frame.method}` },
        });
      } catch {
        // ignore
      }
      return;
    }

    if (typeof frame.id === 'number' && pending.has(frame.id)) {
      const entry = pending.get(frame.id)!;
      pending.delete(frame.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (record(frame.error)) {
        jsonRpcErrors.add(frame.error);
        entry.reject(frame.error);
      } else {
        entry.resolve(frame.result);
      }
      return;
    }

    const method = typeof frame.method === 'string' ? frame.method : '';
    const params = record(frame.params) ? frame.params : {};

    if (method === 'session/update' && record(params.update)) {
      const update = params.update;
      const kind = update.sessionUpdate;
      if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
        session.configOptions = update.configOptions;
      } else if (kind === 'current_mode_update' && typeof update.currentModeId === 'string') {
        const modes = record(session.modes) ? session.modes : (session.modes = {});
        modes.currentModeId = update.currentModeId;
      } else if (kind === 'available_commands_update' && Array.isArray(update.availableCommands)) {
        const next = new Set<string>();
        for (const cmd of update.availableCommands) {
          if (record(cmd) && typeof cmd.name === 'string' && cmd.name.trim()) {
            next.add(cmd.name.trim().toLowerCase());
          }
        }
        availableCommands = next;
      } else if (kind === 'usage_update') {
        dashboard.onUsageUpdate(update);
      } else if (kind === 'session_info_update') {
        const title = safeLabel(update.title);
        if (title && title !== observedSessionTitle) {
          observedSessionTitle = title;
          if (sessionId) options.onSessionInfo?.({ sessionId, title });
        }
      } else if (
        !replaying &&
        (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') &&
        record(update.content) &&
        typeof update.content.text === 'string'
      ) {
        dashboard.onStreamDelta(update.content.text);
      }
      emitEvent(frame);
      return;
    }

    emitEvent(frame);
  };

  let buffer = '';
  const decoder = new StringDecoder('utf8');
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += decoder.write(chunk);
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      if (Buffer.byteLength(line, 'utf8') > maxFrameBytes) {
        poisoned = true;
        finishPending(makeError('RUNTIME_FRAME_LIMIT', 'Hermes ACP frame exceeded limit.'));
        void terminateOwned(child, { gracefulMs: 500 }).catch(() => {});
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        poisoned = true;
        finishPending(makeError('ACP_PROTOCOL_INVALID', 'Hermes CLI emitted malformed JSON frame.'));
        void terminateOwned(child, { gracefulMs: 500 }).catch(() => {});
        return;
      }
      if (record(parsed)) handleIncomingFrame(parsed);
    }
    if (Buffer.byteLength(buffer, 'utf8') > maxFrameBytes) {
      poisoned = true;
      finishPending(makeError('RUNTIME_FRAME_LIMIT', 'Hermes ACP frame exceeded limit.'));
      void terminateOwned(child, { gracefulMs: 500 }).catch(() => {});
    }
  });

  const findConfigOption = (idOrCategory: string): ObjectValue | undefined => {
    if (!Array.isArray(session.configOptions)) return undefined;
    const found = session.configOptions.find(
      (row) =>
        record(row) &&
        (!row.type || row.type === 'select') &&
        Array.isArray(row.options) &&
        (row.id === idOrCategory || row.category === idOrCategory),
    );
    return record(found) ? found : undefined;
  };

  const findEffortOption = (): ObjectValue | undefined =>
    findConfigOption('reasoning_effort') ??
    findConfigOption('thought_level') ??
    findConfigOption('thinking_effort');

  const applyConfigOption = async (option: ObjectValue, value: string, signal?: AbortSignal) => {
    if (!sessionId || typeof option.id !== 'string') return;
    const result = await request(
      'session/set_config_option',
      {
        sessionId,
        configId: option.id,
        value,
      },
      requestTimeoutMs,
      signal,
    );
    if (record(result) && Array.isArray(result.configOptions) && result.configOptions.length > 0) {
      session.configOptions = result.configOptions;
    } else {
      option.currentValue = value;
    }
  };

  const applyModel = async (wantedModel: string, signal?: AbortSignal): Promise<boolean> => {
    if (!sessionId) return false;
    const trimmed = wantedModel.trim();
    if (!trimmed) return true;
    if (currentModel() === trimmed) return true;

    const modelOption = findConfigOption('model');
    if (modelOption && acpSelectIncludes(modelOption, trimmed)) {
      await applyConfigOption(modelOption, trimmed, signal);
      return true;
    }

    try {
      await request(
        'session/set_model',
        { sessionId, modelId: trimmed },
        requestTimeoutMs,
        signal,
      );
      const modelsObj = record(session.models) ? session.models : (session.models = {});
      modelsObj.currentModelId = trimmed;
      return true;
    } catch (cause) {
      const rpcCode = record(cause) ? (cause.rpcCode ?? cause.code) : undefined;
      if (rpcCode === -32602 || rpcCode === -32601) {
        throw makeError(
          'MODEL_UNAVAILABLE',
          `Requested Hermes model "${trimmed}" was rejected by this session.`,
        );
      }
      throw cause;
    }
  };

  const applyHermesMode = async (wantedModeId: string, signal?: AbortSignal) => {
    if (!sessionId || !record(session.modes) || !Array.isArray(session.modes.availableModes)) {
      return;
    }
    const available = session.modes.availableModes.some(
      (m) => record(m) && m.id === wantedModeId,
    );
    if (!available || session.modes.currentModeId === wantedModeId) return;
    await request(
      'session/set_mode',
      { sessionId, modeId: wantedModeId },
      requestTimeoutMs,
      signal,
    );
    session.modes.currentModeId = wantedModeId;
  };

  const configureTurn: HermesRuntime['configureTurn'] = async (settings, signal) => {
    if (closed || poisoned || !sessionId || active || preparingPrompt) return false;
    configuring = true;
    try {
      signal.throwIfAborted();
      if (settings.model !== undefined && settings.model !== currentModel()) {
        try {
          const ok = await applyModel(settings.model, signal);
          if (!ok) return false;
        } catch {
          return false;
        }
      }
      signal.throwIfAborted();
      if (settings.reasoningEffort !== undefined) {
        const effortOption = findEffortOption();
        if (!effortOption || !acpSelectIncludes(effortOption, settings.reasoningEffort)) {
          return false;
        }
        if (effortOption.currentValue !== settings.reasoningEffort) {
          await applyConfigOption(effortOption, settings.reasoningEffort, signal);
        }
      }
      if (settings.subagentPolicy !== undefined) {
        currentSubagentPolicy = settings.subagentPolicy;
      }
      return true;
    } finally {
      configuring = false;
    }
  };

  const beginCancelTurn = (turn: ActiveTurn) => {
    if (turn.cancelling) return;
    turn.cancelling = true;
    turn.abort.abort();
    cancelAllPendingPermissions();
    if (sessionId) notify('session/cancel', { sessionId });
    turn.cancelTimer = setTimeout(() => {
      turn.cancelTimer = undefined;
      if (active !== turn) return;
      poisoned = true;
      const err = makeError(
        'INTERRUPT_TIMEOUT',
        'Hermes CLI did not confirm cancellation within timeout.',
      );
      if (turn.promptRequestId !== undefined) {
        const entry = pending.get(turn.promptRequestId);
        if (entry) {
          pending.delete(turn.promptRequestId);
          if (entry.timer) clearTimeout(entry.timer);
          entry.reject(err);
        }
      } else {
        finishPending(err);
      }
      void terminateOwned(child, { gracefulMs: 500 }).catch(() => {});
    }, interruptTimeoutMs);
  };

  const interruptCurrent = async (signal?: AbortSignal): Promise<HermesInterruptResult> => {
    const turn = active;
    if (!turn || !sessionId) {
      return {
        status: 'idle',
        reusable: !closed && !poisoned,
        sessionId: sessionId ?? null,
        cancelledMessageIds: [],
      };
    }
    beginCancelTurn(turn);

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const outcome = await Promise.race<TurnTerminalOutcome | 'timeout' | 'aborted'>([
      turn.settled,
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), interruptTimeoutMs);
      }),
      ...(signal
        ? [
            new Promise<'aborted'>((resolve) => {
              onAbort = () => resolve('aborted');
              if (signal.aborted) resolve('aborted');
              else signal.addEventListener('abort', onAbort, { once: true });
            }),
          ]
        : []),
    ]);
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);

    if (outcome !== 'timeout' && outcome !== 'aborted') {
      if (outcome.status === 'cancelled') {
        return {
          status: 'stopped',
          reusable: outcome.reusable && !closed && !poisoned,
          sessionId,
          cancelledMessageIds: [turn.nativeInputId],
        };
      }
      if (outcome.status === 'completed') {
        return {
          status: 'idle',
          reusable: outcome.reusable && !closed && !poisoned,
          sessionId,
          cancelledMessageIds: [],
        };
      }
      return {
        status: 'unconfirmed',
        reusable: false,
        sessionId,
        cancelledMessageIds: [],
        reason: 'INTERRUPT_UNCONFIRMED',
      };
    }
    poisoned = true;
    void terminateOwned(child, { gracefulMs: 500 }).catch(() => {});
    return {
      status: 'unconfirmed',
      reusable: false,
      sessionId,
      cancelledMessageIds: [],
      reason: outcome === 'aborted' ? 'CANCELLED' : 'INTERRUPT_TIMEOUT',
    };
  };

  const runPrompt = async (
    promptOpts: HermesRuntimePrompt,
    meta?: { isCompact?: boolean },
  ): Promise<HermesRuntimeResult> => {
    promptOpts.signal.throwIfAborted();
    if (closed || poisoned || !sessionId) {
      throw makeError('RUNTIME_TRANSPORT_LOST', 'Hermes runtime is unavailable.');
    }
    if (active || preparingPrompt || configuring) {
      throw makeError('CONVERSATION_BUSY', 'Hermes runtime is already running a turn.');
    }
    preparingPrompt = true;
    const abort = new AbortController();
    const nativeInputId = randomUUID();
    let resolveSettled!: (outcome: TurnTerminalOutcome) => void;
    const settled = new Promise<TurnTerminalOutcome>((resolve) => {
      resolveSettled = resolve;
    });
    let outcomeResolved = false;
    const settle = (outcome: TurnTerminalOutcome) => {
      if (outcomeResolved) return;
      outcomeResolved = true;
      resolveSettled(outcome);
    };
    try {
      const targetPerm =
        promptOpts.nativeControls?.permission_mode ?? options.nativeControls?.permission_mode;
      const wantedMode = promptOpts.mode === 'plan' ? 'default' : mapPermissionToHermesMode(targetPerm);
      await applyHermesMode(wantedMode, promptOpts.signal);
      promptOpts.signal.throwIfAborted();

      const blocks = buildPromptBlocks(promptOpts.prompt, promptOpts.images);
      const turn: ActiveTurn = {
        options: promptOpts,
        abort,
        nativeInputId,
        cancelling: false,
        isCompact: Boolean(meta?.isCompact),
        blockedTools: [],
        settled,
        resolveSettled: settle,
      };
      active = turn;
      preparingPrompt = false;
      dashboard.startTurn();
      emitLifecycle('session_started', { model: currentModel() ?? null });

      const onAbort = () => beginCancelTurn(turn);
      promptOpts.signal.addEventListener('abort', onAbort, { once: true });

      try {
        promptOpts.signal.throwIfAborted();
        const promptReqId = nextId++;
        turn.promptRequestId = promptReqId;
        const promptPromise = new Promise<unknown>((resolve, reject) => {
          pending.set(promptReqId, { resolve, reject });
          try {
            sendFrame({
              jsonrpc: '2.0',
              id: promptReqId,
              method: 'session/prompt',
              params: { sessionId, prompt: blocks },
            });
            promptOpts.onSubmissionStarted?.();
            emitLifecycle('turn_started', { nativeInputId });
          } catch (cause) {
            pending.delete(promptReqId);
            reject(cause);
          }
        });

        const result = await promptPromise;
        if (turn.cancelTimer) {
          clearTimeout(turn.cancelTimer);
          turn.cancelTimer = undefined;
        }
        const stopReason =
          record(result) && typeof result.stopReason === 'string' && result.stopReason.trim()
            ? result.stopReason.trim()
            : '';
        dashboard.finishTurn(result);

        let status: TurnTerminalOutcome['status'];
        if (stopReason === 'cancelled') {
          status = 'cancelled';
        } else if (stopReason === 'end_turn') {
          status = 'completed';
        } else {
          status = 'unconfirmed';
        }
        const reusable = !closed && !poisoned && (status === 'completed' || status === 'cancelled');
        if (!reusable) poisoned = true;

        emitLifecycle('turn_finished', {
          status,
          stopReason: stopReason || 'missing',
          model: currentModel() ?? null,
        });
        settle({ status, stopReason: stopReason || undefined, reusable });
        return {
          status,
          sessionId,
          reusable,
          ...(status === 'cancelled'
            ? {
                interrupt_receipt: {
                  cancelled_message_ids: [nativeInputId],
                  native_input_id: nativeInputId,
                },
              }
            : {}),
        };
      } catch (cause) {
        if (turn.cancelTimer) {
          clearTimeout(turn.cancelTimer);
          turn.cancelTimer = undefined;
        }
        const fromJsonRpcError = record(cause) && jsonRpcErrors.has(cause);
        const mapped = mapDiagnosticError(cause);
        const errCode = mapped instanceof CrossnodeError ? mapped.code : 'HERMES_TURN_FAILED';
        const errMessage = formatErrorMessage(mapped);
        const processAlive = !closed && !poisoned && child.exitCode === null && child.signalCode === null;
        const shouldPoison =
          !processAlive ||
          turn.cancelling ||
          HERMES_POISON_ERROR_CODES.has(errCode) ||
          !fromJsonRpcError;
        if (shouldPoison) poisoned = true;
        const reusable = !poisoned && !closed && child.exitCode === null && child.signalCode === null;
        emitLifecycle('turn_finished', {
          status: 'failed',
          stopReason: 'error',
          error: { code: errCode, message: errMessage },
        });
        settle({ status: 'failed', stopReason: 'error', reusable });
        throw mapped;
      } finally {
        promptOpts.signal.removeEventListener('abort', onAbort);
        cancelAllPendingPermissions();
        if (turn.cancelTimer) {
          clearTimeout(turn.cancelTimer);
          turn.cancelTimer = undefined;
        }
        active = undefined;
      }
    } finally {
      preparingPrompt = false;
    }
  };

  const control = async (controlOpts: HermesRuntimeControl): Promise<HermesRuntimeResult> => {
    const slashName = availableCommands.has('compress')
      ? 'compress'
      : availableCommands.has('compact')
        ? 'compact'
        : 'compress';
    const commandText = controlOpts.instructions?.trim()
      ? `/${slashName} ${controlOpts.instructions.trim()}`
      : `/${slashName}`;
    return runPrompt(
      {
        prompt: commandText,
        nativeControls: { provider: 'hermes', permission_mode: 'crossnode_read_only' },
        signal: controlOpts.signal,
        emit: controlOpts.emit,
        onSubmissionStarted: controlOpts.onSubmissionStarted,
      },
      { isCompact: true },
    );
  };

  const runtimeHandle: HermesRuntime = {
    get alive() {
      return !closed && !poisoned && child.exitCode === null && child.signalCode === null;
    },
    get sessionId() {
      return sessionId;
    },
    get capabilities() {
      return {
        compact:
          availableCommands.size === 0 ||
          availableCommands.has('compress') ||
          availableCommands.has('compact'),
        plan:
          record(session.modes) &&
          Array.isArray(session.modes.availableModes) &&
          session.modes.availableModes.some((m) => record(m) && m.id === 'plan'),
      };
    },
    get interjectionCapability(): NativeInterjectionCapability {
      return { supported: false, reason: 'HERMES_INTERJECTION_UNSUPPORTED' };
    },
    get nativeSession() {
      return { ...session };
    },
    configureTurn,
    async readMetadata(selection, signal) {
      if (!selection?.title || !sessionId) return undefined;
      if (observedSessionTitle) {
        return {
          source: 'hermes_session_store',
          native_session_id: sessionId,
          title: { value: observedSessionTitle, source: 'provider' },
        };
      }
      const fromDisk = await readHermesSessionTitle(
        sessionId,
        options.cwd,
        options.nativeConfig ?? initialOptions.nativeConfig,
        startup.env,
        signal,
      );
      return fromDisk
        ? { source: 'hermes_session_store', native_session_id: sessionId, title: fromDisk }
        : undefined;
    },
    interruptCurrent,
    async interject(): Promise<NativeInterjectionResult> {
      return {
        status: 'rejected',
        delivery: 'current_turn',
        reason: 'HERMES_INTERJECTION_UNSUPPORTED',
      };
    },
    prompt: runPrompt,
    control,
    close,
  };

  // Handshake: initialize -> authenticate
  try {
    options.progress?.('initializing_agent');
    const init = await request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'crossnode', version: '0.4.0' },
      },
      requestTimeoutMs,
      options.signal,
    );
    if (!record(init) || init.protocolVersion !== 1) {
      throw makeError(
        'ACP_PROTOCOL_UNSUPPORTED',
        'Hermes CLI did not negotiate ACP protocol version 1.',
      );
    }
    initialized = init;

    const authMethodId = selectRuntimeAuthMethod(init.authMethods);
    if (!authMethodId) {
      throw makeError(
        'AUTHENTICATION_REQUIRED',
        'Hermes Agent has no configured model provider. Run `hermes setup` or `hermes model` and retry.',
      );
    }
    const authRes = await request(
      'authenticate',
      { methodId: authMethodId },
      requestTimeoutMs,
      options.signal,
    );
    if (authRes === null || authRes === undefined) {
      throw makeError(
        'AUTHENTICATION_REQUIRED',
        'Hermes Agent authentication failed. Verify credentials with `hermes setup`.',
      );
    }
  } catch (cause) {
    await close();
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : makeError('CANCELLED', 'Hermes runtime initialization was aborted.');
    }
    throw mapDiagnosticError(cause);
  }

  let activated = false;
  const activateSession = async (
    turnOptions: HermesRuntimeOptions,
    precomputedMcpServers?: HermesMcpServer[],
  ): Promise<HermesRuntime> => {
    if (activated) {
      throw makeError('INVALID_STATE', 'Prepared Hermes runtime has already been activated.');
    }
    if (closed || poisoned || child.exitCode !== null || child.signalCode !== null) {
      throw makeError('RUNTIME_TRANSPORT_LOST', 'Prepared Hermes runtime is closed.');
    }
    activated = true;
    parked = false;
    options = turnOptions;
    currentSubagentPolicy = turnOptions.subagentPolicy;
    requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    interruptTimeoutMs = options.interruptTimeoutMs ?? DEFAULT_INTERRUPT_TIMEOUT_MS;
    maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;

    const activateSignal = options.signal;
    const onActivateAbort = () => {
      void close();
    };
    if (activateSignal) {
      if (activateSignal.aborted) {
        await close();
        activateSignal.throwIfAborted();
      }
      activateSignal.addEventListener('abort', onActivateAbort, { once: true });
    }

    try {
      const mcpServers: HermesMcpServer[] =
        precomputedMcpServers !== undefined
          ? precomputedMcpServers
          : options.mcpServers ?? (await parseMcpConfig(options.mcpConfig)).servers;
      hasCrossnodeBridge = mcpServers.some((server) => server.name === 'crossnode');

      if (options.fork?.source_native_session_id) {
        if (options.fork.boundary !== 'after') {
          throw makeError(
            'NATIVE_FORK_UNSUPPORTED',
            'Hermes native fork only supports branching after the latest turn.',
          );
        }
        options.progress?.('forking_session');
        const caps = record(initialized.agentCapabilities) ? initialized.agentCapabilities : {};
        const sessionCaps = record(caps.sessionCapabilities) ? caps.sessionCapabilities : {};
        if (!sessionCaps.fork) {
          throw makeError(
            'NATIVE_FORK_UNSUPPORTED',
            'Installed Hermes Agent did not advertise ACP session/fork capability.',
          );
        }
        const forked = await request(
          'session/fork',
          {
            sessionId: options.fork.source_native_session_id,
            cwd: options.cwd,
            mcpServers,
          },
          requestTimeoutMs,
          activateSignal,
        );
        if (!record(forked) || typeof forked.sessionId !== 'string' || !forked.sessionId.trim()) {
          throw makeError('NATIVE_FORK_FAILED', 'Hermes session/fork did not return a sessionId.');
        }
        sessionId = forked.sessionId;
        session = forked;
      } else if (options.resume) {
        options.progress?.('restoring_session');
        sessionId = options.resume;
        replaying = true;
        try {
          const caps = record(initialized.agentCapabilities) ? initialized.agentCapabilities : {};
          const loaded = await resumeAcpSession(
            caps,
            { sessionId, cwd: options.cwd, mcpServers },
            (method, params) => request(method, params, requestTimeoutMs, activateSignal),
            activateSignal,
          );
          if (!record(loaded) || (loaded.sessionId !== undefined && loaded.sessionId !== sessionId)) {
            throw makeError(
              'NATIVE_SESSION_MISMATCH',
              'Hermes returned an unexpected resumed session identity.',
            );
          }
          session = loaded;
        } finally {
          replaying = false;
        }
      } else {
        const created = await request(
          'session/new',
          {
            cwd: options.cwd,
            mcpServers,
          },
          requestTimeoutMs,
          activateSignal,
        );
        if (!record(created) || typeof created.sessionId !== 'string' || !created.sessionId.trim()) {
          throw makeError('SESSION_START_FAILED', 'Hermes session/new did not return sessionId.');
        }
        sessionId = created.sessionId;
        session = created;
      }

      if (session.models) dashboard.recordModelWindows(session.models);

      if (options.model) {
        await applyModel(options.model, activateSignal);
      }
      if (options.reasoningEffort) {
        const effortOption = findEffortOption();
        if (
          effortOption &&
          effortOption.currentValue !== options.reasoningEffort &&
          acpSelectIncludes(effortOption, options.reasoningEffort)
        ) {
          await applyConfigOption(effortOption, options.reasoningEffort, activateSignal);
        }
      }
      const initialHermesMode =
        options.initialMode === 'plan'
          ? 'default'
          : mapPermissionToHermesMode(options.nativeControls?.permission_mode);
      await applyHermesMode(initialHermesMode, activateSignal);

      emitLifecycle('session_started', { model: currentModel() ?? null });
    } catch (cause) {
      await close();
      if (activateSignal?.aborted) {
        throw activateSignal.reason instanceof Error
          ? activateSignal.reason
          : makeError('CANCELLED', 'Hermes runtime startup was aborted.');
      }
      throw mapDiagnosticError(cause);
    } finally {
      if (activateSignal) activateSignal.removeEventListener('abort', onActivateAbort);
    }

    return runtimeHandle;
  };

  return {
    get alive() {
      return !closed && !poisoned && child.exitCode === null && child.signalCode === null;
    },
    activateSession,
    close,
  };
}

export async function prepareHermesRuntime(
  options: HermesRuntimeOptions,
): Promise<PreparedHermesRuntime> {
  const executable = options.executable?.trim();
  if (!executable) {
    throw makeError('EXECUTABLE_REQUIRED', 'Hermes CLI executable path is required.');
  }
  options.signal?.throwIfAborted();
  options.progress?.('starting_cli');

  const baseEnv = options.env ?? process.env;
  const env = await prepareHermesChildEnvironment(baseEnv, options.nativeConfig);
  options.signal?.throwIfAborted();

  const core = await startHermesProcess(options, {
    executable,
    env,
    parkAfterAuth: true,
  });
  return {
    get alive() {
      return core.alive;
    },
    get sessionId() {
      return undefined;
    },
    activateSession(turnOptions) {
      return core.activateSession(turnOptions);
    },
    close: core.close,
  };
}

export async function createHermesRuntime(options: HermesRuntimeOptions): Promise<HermesRuntime> {
  const executable = options.executable?.trim();
  if (!executable) {
    throw makeError('EXECUTABLE_REQUIRED', 'Hermes CLI executable path is required.');
  }
  options.signal?.throwIfAborted();
  options.progress?.('starting_cli');

  const baseEnv = options.env ?? process.env;
  const [env, parsedMcp] = await Promise.all([
    prepareHermesChildEnvironment(baseEnv, options.nativeConfig),
    parseMcpConfig(options.mcpConfig),
  ]);
  options.signal?.throwIfAborted();
  const mcpServers: HermesMcpServer[] = options.mcpServers ?? parsedMcp.servers;

  const core = await startHermesProcess(options, {
    executable,
    env,
    parkAfterAuth: false,
  });
  return core.activateSession(options, mcpServers);
}
