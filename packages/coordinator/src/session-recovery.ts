/** Facts supplied by the owning coordinator, never by a conversation request. */
export interface SessionRecoveryEvidence {
  status: string;
  provider: string;
  native_session_id: string | null;
  runtime_directory: string | null;
  /** Provenance of the interruption; an arbitrary STATE_UNKNOWN is insufficient. */
  interruption:
    | 'host_restart'
    | 'runtime_transport_lost'
    | 'runtime_exited'
    | 'node_disconnected'
    | 'unclassified';
  /** A disconnected channel or absent in-memory entry does not prove process termination. */
  worker: 'stopped' | 'running' | 'unconfirmed';
  host_operations: readonly RecoveryOperation[];
  /** Includes provider-native tools and descendants that bypass the Crossnode Host. */
  native_effects: 'settled' | 'read_only' | 'unconfirmed';
  pending_approval: boolean;
  /** Unconfirmed steering, queued input, or a user question must not be silently replayed. */
  uncertain_input: boolean;
}

export interface RecoveryOperation {
  id: string;
  tool: string;
  status: string;
  /** A committed operations.reconcile record, not an Agent's assertion. */
  reconciled?: boolean;
}

/** Stored separately from the original session result and its unknown/error evidence. */
export interface InterruptedSessionRecovery {
  version: 1;
  status: 'interrupted';
  original_status: 'unknown';
  requires_explicit_message: true;
  replay_previous_prompt: false;
  model_completion_confirmed: false;
}

export type SessionRecoveryBlockReason =
  | 'unsupported_provider'
  | 'native_context_unavailable'
  | 'interruption_unclassified'
  | 'worker_running'
  | 'worker_termination_unconfirmed'
  | 'pending_approval'
  | 'uncertain_input'
  | 'operation_active'
  | 'operation_outcome_unconfirmed'
  | 'native_effects_unconfirmed';

export type SessionRecoveryDecision =
  | { state: 'not_applicable'; reason: 'session_not_unknown' }
  | { state: 'blocked'; reason: SessionRecoveryBlockReason; operation_id?: string }
  | {
      state: 'resumable_interrupted';
      reason: 'interruption_confirmed';
      recovery: InterruptedSessionRecovery;
    };

type ObjectValue = Record<string, any>;
const object = (value: unknown): value is ObjectValue =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** Interpret only coordinator/adapter lifecycle fields, never model text. */
export function classifySessionInterruption(
  result: unknown,
  hasRestartEvent = false,
): SessionRecoveryEvidence['interruption'] {
  const value = object(result) ? result : {};
  const error = object(value.error) ? value.error : {};
  if (
    value.cancelled === true ||
    [
      'cancelled',
      'session_cancelled',
      'owner_revoked',
      'permission_changed',
      'authorization_invalid',
      'output_frame_limit',
      'output_limit',
    ].includes(value.stop_reason) ||
    [
      'CANCELLED',
      'GRANT_REVOKED',
      'SCOPE_DENIED',
      'NATIVE_SESSION_MISMATCH',
      'NATIVE_SESSION_UNCONFIRMED',
    ].includes(error.code)
  )
    return 'unclassified';
  if (hasRestartEvent && ['STATE_UNKNOWN', 'COORDINATOR_RESTARTED', undefined].includes(error.code))
    return 'host_restart';
  if (error.code === 'COORDINATOR_RESTARTED') return 'host_restart';
  if (error.code === 'RUNTIME_TRANSPORT_LOST') return 'runtime_transport_lost';
  if (error.code === 'DISCONNECTED' || value.stop_reason === 'disconnected')
    return 'node_disconnected';
  if (
    [
      'RUNTIME_RESULT_UNCONFIRMED',
      'NATIVE_RUNTIME_EXITED',
      'NATIVE_RUNTIME_CLOSED',
      'NATIVE_INPUT_IO_FAILED',
    ].includes(error.code) ||
    ['NATIVE_RUNTIME_EXITED', 'NATIVE_RUNTIME_CLOSED', 'NATIVE_INPUT_IO_FAILED'].includes(
      error.underlying_code,
    )
  )
    return 'runtime_exited';
  return 'unclassified';
}

/** Exact adapter tool names with no file mutation, process execution, or user decisions. */
function nativeReadOnly(provider: string, name: unknown): boolean {
  if (typeof name !== 'string') return false;
  if (name.startsWith('mcp__crossnode__')) return readOnlyOperations.has(name.slice(16));
  if ((provider === 'antigravity' || provider === 'minimax' || provider === 'zcode' || provider === 'grok' || provider === 'hermes') && name.startsWith('mcp_crossnode_'))
    return readOnlyOperations.has(name.slice(14));
  if ((provider === 'grok' || provider === 'hermes') && name.startsWith('crossnode__'))
    return readOnlyOperations.has(name.slice(11));
  if (provider === 'codex' && name.startsWith('crossnode_'))
    return readOnlyOperations.has(name.slice(10));
  if (provider === 'claude')
    return ['Read', 'Glob', 'Grep', 'LS', 'WebSearch', 'WebFetch'].includes(name);
  if (provider === 'dsh') return ['read', 'glob', 'grep', 'read_image'].includes(name);
  return provider === 'codex' && ['webSearch', 'imageView'].includes(name);
}

/**
 * Project native tool lifecycle evidence without reading tool arguments or text.
 * Pass the complete, ordered payload_json values for one session. A bounded DB
 * query must set truncated when it omitted rows; a suffix cannot prove absence
 * of an earlier unfinished write. No original payload is changed or returned.
 */
export function deriveNativeRecoveryEffects(
  provider: string,
  persistedEventPayloads: readonly unknown[],
  options: { truncated?: boolean } = {},
): SessionRecoveryEvidence['native_effects'] {
  if (!providers.has(provider) || options.truncated) return 'unconfirmed';
  const pending = new Map<string, boolean>();
  const finished = new Set<string>();
  const antigravityToolNames = new Map<string, string | null>();
  const antigravityBlockedByHost = new Set<string>();
  let invalid = false;
  const key = (scope: unknown, id: unknown) =>
    (typeof id === 'string' && id.length > 0) || typeof id === 'number'
      ? JSON.stringify([scope ?? '', id])
      : null;
  const begin = (scope: unknown, id: unknown, name: unknown) => {
    const identity = key(scope, id);
    if (!identity) {
      invalid = true;
      return;
    }
    if (finished.has(identity)) return; // streamed and complete forms can repeat a tool use.
    const readonly = nativeReadOnly(provider, name);
    pending.set(identity, (pending.get(identity) ?? true) && readonly);
  };
  const end = (scope: unknown, id: unknown) => {
    const identity = key(scope, id);
    if (!identity) {
      invalid = true;
      return;
    }
    pending.delete(identity);
    finished.add(identity);
  };
  const codexNonTools = new Set([
    'userMessage',
    'agentMessage',
    'reasoning',
    'plan',
    'contextCompaction',
    'enteredReviewMode',
    'exitedReviewMode',
  ]);
  for (const payload of persistedEventPayloads) {
    let value: unknown = payload;
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value);
      } catch {
        return 'unconfirmed';
      }
    }
    if (!object(value)) return 'unconfirmed';
    if (value.truncated === true || value.events_truncated === true) return 'unconfirmed';
    const native = Object.hasOwn(value, 'native') ? value.native : value;
    if (!object(native)) return 'unconfirmed';
    if (native.truncated === true || native.events_truncated === true) return 'unconfirmed';
    const params = object(native.params) ? native.params : {};
    if (native.method === 'crossnode/subagent') {
      // A child may continue after the parent tool returns. Never infer its effects
      // from the parent having received a spawn/join tool result.
      const scope = 'subagent';
      if (['completed', 'failed', 'cancelled'].includes(params.status))
        end(scope, params.native_id);
      else begin(scope, params.native_id, 'subagent');
      continue;
    }
    if (
      (provider === 'antigravity' && native.method === 'crossnode/antigravity') ||
      (provider === 'minimax' && native.method === 'crossnode/minimax') ||
      (provider === 'zcode' && native.method === 'crossnode/zcode') ||
      (provider === 'grok' && native.method === 'crossnode/grok') ||
      (provider === 'hermes' && native.method === 'crossnode/hermes')
    ) {
      if (
        ['native_permission_blocked', 'native_permission_cancelled'].includes(String(params.event))
      ) {
        const blockedIdentity = key(params.sessionId, params.toolCallId);
        if (blockedIdentity) {
          antigravityBlockedByHost.add(blockedIdentity);
          end(params.sessionId, params.toolCallId);
        }
      }
      continue;
    }
    if ((provider === 'antigravity' || provider === 'minimax' || provider === 'zcode' || provider === 'grok' || provider === 'hermes') && native.method === 'session/update') {
      if (native.crossnode?.replay === true) continue;
      const update = params.update;
      if (!object(update)) return 'unconfirmed';
      if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
        if (typeof params.sessionId !== 'string' || !params.sessionId) return 'unconfirmed';
        const callIdentity = key(params.sessionId, update.toolCallId);
        if (!callIdentity) return 'unconfirmed';
        const grokMcpName =
          provider === 'grok' &&
          object(update.rawInput) &&
          update.rawInput.variant === 'MCPTool' &&
          typeof update.rawInput.tool_name === 'string' &&
          update.rawInput.tool_name.length > 0
            ? update.rawInput.tool_name
            : provider === 'hermes' &&
                object(update.rawInput) &&
                typeof update.rawInput.tool_name === 'string' &&
                update.rawInput.tool_name.length > 0
              ? update.rawInput.tool_name
              : null;
        const announcedName =
          grokMcpName ?? (typeof update.name === 'string' && update.name.length > 0 ? update.name : null);
        if (announcedName) {
          const previousName = antigravityToolNames.get(callIdentity);
          if (previousName === undefined) antigravityToolNames.set(callIdentity, announcedName);
          else if (previousName !== announcedName) antigravityToolNames.set(callIdentity, null);
        }
        const toolName = antigravityToolNames.get(callIdentity) ?? null;
        // Partial updates can omit title/kind/name, so preserve the announced tool name per toolCallId.
        // Only `completed`, known read-only Crossnode tools, or calls blocked by the Crossnode ACP
        // permission gate before execution can settle without unconfirmed native side effects.
        if (update.status === 'completed') {
          end(params.sessionId, update.toolCallId);
        } else if (['failed', 'cancelled'].includes(String(update.status))) {
          if (nativeReadOnly(provider, toolName) || antigravityBlockedByHost.has(callIdentity)) {
            end(params.sessionId, update.toolCallId);
          } else {
            invalid = true;
          }
        } else if (!antigravityBlockedByHost.has(callIdentity)) {
          begin(params.sessionId, update.toolCallId, toolName);
        }
      }
    } else if (provider === 'dsh' && native.method === 'session.event') {
      const event = params.event;
      if (!object(event) || typeof event.type !== 'string') return 'unconfirmed';
      const data = object(event.data) ? event.data : {};
      const scope = params.sessionId;
      if (event.type === 'tool/call') begin(scope, data.callId, data.name);
      else if (event.type === 'tool/result') {
        const message = data.message;
        if (data.error?.code === 'TOOL_OUTCOME_UNKNOWN') invalid = true;
        else end(scope, message?.source?.callId ?? message?.toolCallId);
      } else if (event.type === 'assistant/message') {
        if (!Array.isArray(data.message?.content)) return 'unconfirmed';
        for (const block of data.message.content)
          if (block?.type === 'tool-call') begin(scope, block.id, block.name);
      }
    } else if (provider === 'claude') {
      const scope = JSON.stringify([native.session_id ?? '', native.parent_tool_use_id ?? '']);
      const event = native.type === 'stream_event' ? native.event : null;
      if (event?.type === 'content_block_start' && event.content_block?.type === 'tool_use')
        begin(scope, event.content_block.id, event.content_block.name);
      if (['assistant', 'user'].includes(native.type) && Array.isArray(native.message?.content)) {
        for (const block of native.message.content) {
          if (block?.type === 'tool_use') begin(scope, block.id, block.name);
          else if (block?.type === 'tool_result') end(scope, block.tool_use_id);
        }
      }
    } else if (provider === 'codex') {
      const scope = params.threadId;
      if (['item/started', 'item/completed'].includes(native.method)) {
        const item = params.item;
        if (!object(item) || typeof item.type !== 'string') return 'unconfirmed';
        if (codexNonTools.has(item.type)) continue;
        if (native.method === 'item/started') begin(scope, item.id, item.type);
        else if (['inProgress', 'running', 'unknown'].includes(item.status)) invalid = true;
        else end(scope, item.id);
      } else if (native.method === 'item/tool/call') {
        begin(scope, params.callId ?? native.id, params.tool);
      } else if (native.method === 'crossnode/toolResult') {
        end(scope, params.callId ?? params.request_id);
      }
    }
  }
  if (invalid || [...pending.values()].some((readonly) => !readonly)) return 'unconfirmed';
  return pending.size ? 'read_only' : 'settled';
}

const providers = new Set(['codex', 'claude', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok']);
const interruptions = new Set([
  'host_restart',
  'runtime_transport_lost',
  'runtime_exited',
  'node_disconnected',
]);
const activeOperations = new Set(['accepted', 'running']);
const settledOperations = new Set(['succeeded', 'failed', 'cancelled']);
// Exact Host tool identities only. In particular, a generic MCP call or command
// is never classified from an Agent-authored name, description, or shell string.
const readOnlyOperations = new Set([
  'workspace_info',
  'files_read',
  'files_stat',
  'documents_read',
  'images_read',
  'video_frames',
  'files_list',
  'files_search',
  'rules_read',
  'skills_read',
  'git_status',
  'git_diff',
  'artifacts_read',
  'operations_get',
  'operations_lookup',
  'events_list',
  'changes_get',
  'commands_status',
  'commands_output',
]);

/**
 * Decide whether the next explicit user message may resume the existing native
 * context after an infrastructure interruption. This function neither replays
 * input nor changes the unknown result into a successful/finished model turn.
 * The caller retains the original result and applies ordinary resume binding,
 * permissions, runtime ownership, and native history checks at dispatch time.
 */
export function evaluateSessionRecovery(
  evidence: SessionRecoveryEvidence,
): SessionRecoveryDecision {
  if (evidence.status !== 'unknown')
    return { state: 'not_applicable', reason: 'session_not_unknown' };
  const blocked = (
    reason: SessionRecoveryBlockReason,
    operation_id?: string,
  ): SessionRecoveryDecision => ({
    state: 'blocked',
    reason,
    ...(operation_id === undefined ? {} : { operation_id }),
  });
  if (!providers.has(evidence.provider)) return blocked('unsupported_provider');
  if (!evidence.native_session_id?.trim() || !evidence.runtime_directory?.trim())
    return blocked('native_context_unavailable');
  if (!interruptions.has(evidence.interruption)) return blocked('interruption_unclassified');
  if (evidence.worker === 'running') return blocked('worker_running');
  if (evidence.worker !== 'stopped') return blocked('worker_termination_unconfirmed');
  if (evidence.pending_approval) return blocked('pending_approval');
  if (evidence.uncertain_input) return blocked('uncertain_input');
  for (const operation of evidence.host_operations) {
    // Reconciliation does not authorize resuming while a process is still running.
    if (activeOperations.has(operation.status)) return blocked('operation_active', operation.id);
    if (settledOperations.has(operation.status) || ['unknown', 'partial'].includes(operation.status)) continue;
    return blocked('operation_outcome_unconfirmed', operation.id);
  }
  if (!['settled', 'read_only'].includes(evidence.native_effects))
    return blocked('native_effects_unconfirmed');
  return {
    state: 'resumable_interrupted',
    reason: 'interruption_confirmed',
    recovery: {
      version: 1,
      status: 'interrupted',
      original_status: 'unknown',
      requires_explicit_message: true,
      replay_previous_prompt: false,
      model_completion_confirmed: false,
    },
  };
}
