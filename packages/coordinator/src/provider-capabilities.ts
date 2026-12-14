import type { AgentProvider } from '../../agent-host/src/profile.ts';
import type { NodeConfig } from './nodes.ts';

export type ProviderRemoteExecutableField = 'remote_claude' | 'remote_codex' | 'remote_dsh' | 'remote_minimax' | 'remote_zcode' | 'remote_grok' | 'remote_hermes';
export type ProviderAccountProbeSource = 'claude_auth_status' | 'codex_account_read' | 'antigravity_acp' | 'minimax_acp' | 'zcode_cli' | 'grok_acp' | 'hermes_acp';
export type ProviderPlatform = 'linux' | 'darwin' | 'win32';
export type ProviderNativeForkScope = 'turn_cut' | 'head_only' | 'unsupported';

export type ProviderSubagentRuntimeStatus = 'wired' | 'archive_only' | 'pending_runtime_verification';
export interface ProviderSubagentCapability {
  readonly status: ProviderSubagentRuntimeStatus;
  readonly runtime_surface: string;
  readonly per_task_stop: boolean;
  readonly native_attempt_tracking: boolean;
  readonly notes: string;
}

/** Single-source-of-truth immutable capability snapshot per Agent provider.
 * Centralizes provider feature gates so runtime launch, retirement, UI controls,
 * and diagnostics do not drift across ad-hoc `provider === ...` checks. */
export interface ProviderCapabilitySnapshot {
  readonly provider: AgentProvider;
  readonly supported_platforms: readonly ProviderPlatform[];
  readonly native_web_search: 'adapter_configurable' | 'unsupported';
  readonly live_inference_update: boolean;
  readonly idle_retirement: boolean;
  readonly fresh_prewarm: boolean;
  readonly resume_prewarm: boolean;
  readonly prompt_anchor_receipt: boolean;
  readonly native_fork: boolean;
  readonly native_fork_scope: ProviderNativeForkScope;
  readonly native_compact: boolean;
  readonly native_goal: boolean;
  readonly native_interjection: boolean;
  readonly max_turns_enforced: boolean;
  readonly requires_exclusive_home: boolean;
  readonly dsh_restrictions: readonly string[];
  readonly account_probe_source: ProviderAccountProbeSource | null;
  readonly remote_executable_field: ProviderRemoteExecutableField | null;
  readonly subagents: Readonly<ProviderSubagentCapability>;
}

const PROVIDER_CAPABILITIES: Readonly<Record<AgentProvider, Readonly<ProviderCapabilitySnapshot>>> = Object.freeze({
  claude: Object.freeze({
    provider: 'claude',
    supported_platforms: Object.freeze(['linux', 'darwin', 'win32'] as const),
    native_web_search: 'adapter_configurable',
    live_inference_update: true,
    idle_retirement: true,
    fresh_prewarm: true,
    resume_prewarm: true,
    prompt_anchor_receipt: true,
    native_fork: true,
    native_fork_scope: 'turn_cut',
    native_compact: true,
    native_goal: true,
    native_interjection: true,
    max_turns_enforced: true,
    requires_exclusive_home: false,
    dsh_restrictions: Object.freeze([] as const),
    account_probe_source: 'claude_auth_status',
    remote_executable_field: 'remote_claude',
    subagents: Object.freeze({
      status: 'wired',
      runtime_surface: 'Claude CLI stream-json / Agent SDK',
      per_task_stop: true,
      native_attempt_tracking: true,
      notes: 'Uses provisional tool_use correlation, task_id stop_task, and run_id attempt ordering; parent interrupt keeps fail-closed stop semantics.',
    }),
  }),
  codex: Object.freeze({
    provider: 'codex',
    supported_platforms: Object.freeze(['linux', 'darwin', 'win32'] as const),
    native_web_search: 'adapter_configurable',
    live_inference_update: true,
    idle_retirement: true,
    fresh_prewarm: true,
    resume_prewarm: true,
    prompt_anchor_receipt: true,
    native_fork: true,
    native_fork_scope: 'turn_cut',
    native_compact: true,
    native_goal: true,
    native_interjection: true,
    max_turns_enforced: false,
    requires_exclusive_home: false,
    dsh_restrictions: Object.freeze([] as const),
    account_probe_source: 'codex_account_read',
    remote_executable_field: 'remote_codex',
    subagents: Object.freeze({
      status: 'wired',
      runtime_surface: 'Codex App Server JSON-RPC',
      per_task_stop: true,
      native_attempt_tracking: true,
      notes: 'Tracks collabAgentToolCall and child turns with cold thread/resume ancestry recovery; standalone subAgentActivity awaits target CLI verification.',
    }),
  }),
  dsh: Object.freeze({
    provider: 'dsh',
    supported_platforms: Object.freeze(['linux', 'darwin', 'win32'] as const),
    native_web_search: 'unsupported',
    live_inference_update: false,
    idle_retirement: true,
    fresh_prewarm: false,
    resume_prewarm: false,
    prompt_anchor_receipt: false,
    native_fork: false,
    native_fork_scope: 'unsupported',
    native_compact: false,
    native_goal: false,
    native_interjection: false,
    max_turns_enforced: false,
    requires_exclusive_home: true,
    dsh_restrictions: Object.freeze([
      'dedicated_home',
      'crossnode_profile',
      'model_selected_at_launch',
      'no_extra_patches',
    ] as const),
    account_probe_source: null,
    remote_executable_field: 'remote_dsh',
    subagents: Object.freeze({
      status: 'wired',
      runtime_surface: 'DeepSeek Harness Cordis subagent seam',
      per_task_stop: true,
      native_attempt_tracking: true,
      notes: 'Capabilities negotiated per installed SDK; tracks nested child trees and native runId per activation.',
    }),
  }),
  antigravity: Object.freeze({
    provider: 'antigravity',
    supported_platforms: Object.freeze(['linux', 'darwin', 'win32'] as const),
    native_web_search: 'adapter_configurable',
    live_inference_update: true,
    idle_retirement: true,
    fresh_prewarm: true,
    resume_prewarm: true,
    prompt_anchor_receipt: true,
    native_fork: true,
    native_fork_scope: 'head_only',
    native_compact: false,
    native_goal: false,
    native_interjection: true,
    max_turns_enforced: false,
    requires_exclusive_home: false,
    dsh_restrictions: Object.freeze([] as const),
    account_probe_source: 'antigravity_acp',
    remote_executable_field: null,
    subagents: Object.freeze({
      status: 'wired',
      runtime_surface: 'Antigravity CLI ACP + brain/ subagent observer + session/cancel(childId) + MCP _meta provenance',
      per_task_stop: true,
      native_attempt_tracking: true,
      notes: 'Fuses ACP invoke_subagent/send_message/manage_subagents with brain/ subagent metadata and transcript steps, supports per-child session/cancel, cold-resume continuity, fail-closed PreToolUse MCP allowlist, and image-generator observation; Gemini CLI and Antigravity Python SDK are archive-only references.',
    }),
  }),
  minimax: Object.freeze({
    provider: 'minimax',
    supported_platforms: Object.freeze(['linux', 'darwin', 'win32'] as const),
    native_web_search: 'unsupported',
    live_inference_update: true,
    idle_retirement: true,
    fresh_prewarm: true,
    resume_prewarm: true,
    prompt_anchor_receipt: true,
    native_fork: false,
    native_fork_scope: 'unsupported',
    native_compact: true,
    native_goal: false,
    native_interjection: true,
    max_turns_enforced: false,
    requires_exclusive_home: false,
    dsh_restrictions: Object.freeze([] as const),
    account_probe_source: 'minimax_acp',
    remote_executable_field: 'remote_minimax',
    subagents: Object.freeze({
      status: 'pending_runtime_verification',
      runtime_surface: 'MiniMax Code CLI ACP',
      per_task_stop: false,
      native_attempt_tracking: false,
      notes: 'ACP session transport wired; native subagent runtime tracking pending CLI verification.',
    }),
  }),
  zcode: Object.freeze({
    provider: 'zcode',
    supported_platforms: Object.freeze(['linux', 'darwin', 'win32'] as const),
    native_web_search: 'unsupported',
    live_inference_update: true,
    idle_retirement: true,
    fresh_prewarm: true,
    resume_prewarm: true,
    prompt_anchor_receipt: true,
    native_fork: false,
    native_fork_scope: 'unsupported',
    native_compact: true,
    native_goal: false,
    native_interjection: false,
    max_turns_enforced: false,
    requires_exclusive_home: false,
    dsh_restrictions: Object.freeze([] as const),
    account_probe_source: 'zcode_cli',
    remote_executable_field: 'remote_zcode',
    subagents: Object.freeze({
      status: 'pending_runtime_verification',
      runtime_surface: 'ZCode CLI app-server',
      per_task_stop: false,
      native_attempt_tracking: false,
      notes: 'ZCode Protocol stdio app-server wired; native subagent runtime tracking pending CLI verification.',
    }),
  }),
  grok: Object.freeze({
    provider: 'grok',
    supported_platforms: Object.freeze(['linux', 'darwin', 'win32'] as const),
    native_web_search: 'unsupported',
    live_inference_update: true,
    idle_retirement: true,
    fresh_prewarm: true,
    resume_prewarm: true,
    prompt_anchor_receipt: true,
    native_fork: true,
    native_fork_scope: 'head_only',
    native_compact: true,
    native_goal: false,
    native_interjection: false,
    max_turns_enforced: false,
    requires_exclusive_home: false,
    dsh_restrictions: Object.freeze([] as const),
    account_probe_source: 'grok_acp',
    remote_executable_field: 'remote_grok',
    subagents: Object.freeze({
      status: 'pending_runtime_verification',
      runtime_surface: 'Grok Build CLI ACP (grok agent stdio)',
      per_task_stop: false,
      native_attempt_tracking: false,
      notes: 'Grok Build ACP v1 stdio runtime wired with native weekly quota, model catalog, compact, and head-only fork (assumes no concurrent external native session mutations).',
    }),
  }),
  hermes: Object.freeze({
    provider: 'hermes',
    supported_platforms: Object.freeze(['linux', 'darwin', 'win32'] as const),
    native_web_search: 'unsupported',
    live_inference_update: true,
    idle_retirement: true,
    fresh_prewarm: true,
    resume_prewarm: true,
    prompt_anchor_receipt: true,
    native_fork: true,
    native_fork_scope: 'head_only',
    native_compact: true,
    native_goal: false,
    native_interjection: false,
    max_turns_enforced: false,
    requires_exclusive_home: false,
    dsh_restrictions: Object.freeze([] as const),
    account_probe_source: 'hermes_acp',
    remote_executable_field: 'remote_hermes',
    subagents: Object.freeze({
      status: 'pending_runtime_verification',
      runtime_surface: 'Hermes Agent CLI ACP (hermes acp)',
      per_task_stop: false,
      native_attempt_tracking: false,
      notes: 'Hermes ACP v1 stdio runtime wired with model catalog, live model switching, MCP bridge injection, compact (/compress), and head-only fork.',
    }),
  }),
});

export function providerCapabilities(provider: AgentProvider): Readonly<ProviderCapabilitySnapshot> {
  return PROVIDER_CAPABILITIES[provider];
}

export function providerCapabilitiesFor(provider: string): Readonly<ProviderCapabilitySnapshot> | undefined {
  return Object.prototype.hasOwnProperty.call(PROVIDER_CAPABILITIES, provider)
    ? PROVIDER_CAPABILITIES[provider as AgentProvider]
    : undefined;
}

export function allProviderCapabilities(): Readonly<Record<AgentProvider, Readonly<ProviderCapabilitySnapshot>>> {
  return PROVIDER_CAPABILITIES;
}

export function providerSupportsPlatform(
  provider: AgentProvider,
  platform: 'linux' | 'windows' | NodeJS.Platform,
): boolean {
  const normalized: NodeJS.Platform = platform === 'windows' ? 'win32' : platform;
  return (PROVIDER_CAPABILITIES[provider].supported_platforms as readonly string[]).includes(normalized);
}

export function resolveRemoteProviderExecutable(
  provider: AgentProvider,
  node: Pick<NodeConfig, 'remote_claude' | 'remote_codex' | 'remote_dsh' | 'remote_minimax' | 'remote_zcode' | 'remote_grok' | 'remote_hermes'> | null | undefined,
): string | undefined {
  const field = PROVIDER_CAPABILITIES[provider].remote_executable_field;
  return field && node ? node[field] : undefined;
}
