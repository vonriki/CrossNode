import { t as agentT, useLocale } from './lib-i18n.ts';
import { agentLabels } from './lib-agent-localization.ts';
import type { AnimationBinding, AnimationCatalogue, AnimationClip, AnimationMedia, AnimationPack, AnimationPackDefinition, AnimationSlot } from '../../teams/src/animation-contracts.ts';
import type { PresenceState } from '../../teams/src/presence.ts';

export type AnimationBuiltinProvider = NonNullable<AnimationPackDefinition['builtin_provider']>;
export type PlayableAnimationPack = AnimationPackDefinition & { id?: string; revision?: number };

export function animationProviderKey(provider?: string): AnimationBuiltinProvider {
  return provider === 'codex' || provider === 'claude' || provider === 'dsh' || provider === 'antigravity' || provider === 'minimax' || provider === 'zcode' || provider === 'grok' || provider === 'hermes' ? provider : 'default';
}

export function animationProviderBindingTarget(provider?: string): string {
  return provider === 'codex' || provider === 'claude' || provider === 'dsh' || provider === 'antigravity' || provider === 'minimax' || provider === 'zcode' || provider === 'grok' || provider === 'hermes'
    ? provider
    : 'default';
}

/** A cleared override falls through. A pinned binding never silently follows a newer revision. */
export function resolveAnimationBinding(catalogue: AnimationCatalogue | null | undefined, profileId: string, provider?: string): { binding: AnimationBinding; pack: AnimationPack } | null {
  if (!catalogue) return null;
  const scopes = [
    ['profile', profileId], ['provider', animationProviderBindingTarget(provider)], ['global', '*'],
  ] as const;
  for (const [scope, target] of scopes) {
    const binding = catalogue.bindings.find(item => item.scope === scope && item.target === target);
    if (!binding?.pack_id) continue;
    const current = catalogue.packs.find(pack => pack.id === binding.pack_id);
    if (current?.archived_at) continue;
    const pack = binding.pack_revision === null ? current : [
      ...(catalogue.pack_versions ?? []), ...catalogue.packs,
    ].find(item => item.id === binding.pack_id && item.revision === binding.pack_revision);
    if (pack && !pack.archived_at) return { binding, pack };
  }
  return null;
}

const startupPhases = new Set<AnimationSlot>(['starting', 'connecting_node', 'preparing_runtime', 'preparing_bridge', 'forking_session', 'starting_cli', 'initializing_agent', 'restoring_session', 'submitting_message', 'reusing_runtime']);
const workPhases = new Set<AnimationSlot>(['waiting_model', 'thinking', 'responding', 'reading', 'searching', 'editing', 'running_command', 'testing', 'building', 'browsing']);
const protectedStates = new Set<PresenceState>(['waiting_approval', 'blocked', 'stale', 'disconnected', 'failed', 'cancelled', 'unknown', 'paused']);

export function interruptsAnimationMilestone(state: PresenceState, activityPhase?: string): boolean {
  return protectedStates.has(state) || ((state === 'working' || state === 'starting') && (activityPhase === 'waiting_approval' || activityPhase === 'cancelling'));
}

export interface AnimationStateInput {
  state: PresenceState;
  activityPhase?: string;
  daily?: boolean;
  milestone?: boolean;
}

/** Only supplied backend phases refine an active presence. A stale phase cannot hide an alert. */
export function animationSlotFor({ state, activityPhase, daily, milestone }: AnimationStateInput): AnimationSlot {
  if (daily) return 'daily';
  if (protectedStates.has(state)) return state;
  if (activityPhase === 'waiting_approval' && (state === 'working' || state === 'starting')) return 'waiting_approval';
  if (activityPhase === 'cancelling' && (state === 'working' || state === 'starting')) return 'cancelling';
  if (milestone) return 'milestone';
  const phase = (activityPhase==='validating_message'||activityPhase==='configuring_permissions'
    ?'preparing_runtime':activityPhase) as AnimationSlot | undefined;
  if (state === 'starting' && phase && startupPhases.has(phase)) return phase;
  if (state === 'working' && phase && (startupPhases.has(phase) || workPhases.has(phase))) return phase;
  if (phase === 'finishing' && (state === 'working' || state === 'standby')) return phase;
  return state;
}

export function presenceForAnimationSlot(slot: AnimationSlot): PresenceState {
  if (slot === 'daily') return 'standby';
  if (slot === 'milestone') return 'completed';
  if (startupPhases.has(slot)) return 'starting';
  if (workPhases.has(slot) || slot === 'cancelling' || slot === 'finishing') return 'working';
  return slot as PresenceState;
}

const slotLabels: Record<AnimationSlot, string> = agentLabels({
  daily: '日常', standby: '待命', starting: '准备中', working: '工作中', queued: '等待调度',
  waiting_dependency: '等待协作', waiting_approval: '核对执行权限', blocked: '受阻', stale: '等待新活动',
  disconnected: '连接中断', completed: '已完成', failed: '失败', cancelled: '已停止', unknown: '状态待确认',
  paused: '已暂停', milestone: '庆祝', connecting_node: '连接 SSH', preparing_runtime: '准备运行环境',
  preparing_bridge: '连接 MCP', forking_session: '准备会话分支', starting_cli: '启动 Agent', initializing_agent: '初始化 Agent',
  restoring_session: '恢复会话', submitting_message: '发送消息', reusing_runtime: '复用进程',
  waiting_model: '等待模型', thinking: '思考中', responding: '正在回答', reading: '读取文件', searching: '查找内容',
  editing: '修改代码', running_command: '执行命令', testing: '运行测试', building: '构建中', browsing: '查看网页',
  cancelling: '正在停止', finishing: '收尾中',
});
export function animationSlotLabel(slot: AnimationSlot): string { return slotLabels[slot]; }

export interface AnimationFrame {
  slot: AnimationSlot;
  clip: AnimationClip | null;
  media: AnimationMedia | null;
  builtinProvider: AnimationBuiltinProvider | null;
  posterUrls: string[];
  reason: 'clip' | 'builtin' | 'missing_slot' | 'media_unavailable';
}

/** Refined phases may share their own active-state clip, never an alert/terminal-state clip. */
export function animationClipFor(pack: PlayableAnimationPack, slot: AnimationSlot): AnimationClip | null {
  return pack.slots[slot] ?? (workPhases.has(slot) ? pack.slots.working : startupPhases.has(slot) ? pack.slots.starting : undefined) ?? null;
}

/** The caller supplies one random sample per state entry, never per render or catalogue poll. */
export function resolveAnimationFrame(pack: PlayableAnimationPack, media: readonly AnimationMedia[], slot: AnimationSlot, sample = 0): AnimationFrame {
  const available = new Map(media.filter(item => !item.archived_at).map(item => [item.id, item]));
  const clip = animationClipFor(pack, slot);
  const choices = clip?.media_ids.map(id => available.get(id)).filter((item): item is AnimationMedia => !!item) ?? [];
  const fraction = Number.isFinite(sample) ? Math.max(0, Math.min(1 - Number.EPSILON, sample)) : 0;
  const chosen = choices.length ? choices[Math.floor(fraction * choices.length)] : null;
  const posterIds = [pack.poster_media_id, ...(pack.slots.daily?.media_ids ?? []), ...(pack.slots.standby?.media_ids ?? []), ...Object.values(pack.slots).flatMap(item => item?.media_ids ?? [])];
  const posters = [chosen, ...posterIds.map(id => id ? available.get(id) : undefined)].filter((item): item is AnimationMedia => !!item);
  const posterUrls = [...new Set(posters.flatMap(item => [item.poster_url, !item.animated && item.mime_type.startsWith('image/') ? item.url : '']).filter(Boolean))];
  if (!clip && pack.base === 'builtin' && pack.builtin_provider)
    return { slot, clip: null, media: null, builtinProvider: pack.builtin_provider, posterUrls, reason: 'builtin' };
  return { slot, clip: clip ? { ...clip, loop: slot === 'milestone' ? false : clip.loop } : null, media: chosen, builtinProvider: null, posterUrls, reason: chosen ? 'clip' : clip ? 'media_unavailable' : 'missing_slot' };
}

/** Media remains on the owner's cookie-protected origin; no remote URLs or embedded data. */
export function sameOriginAnimationUrl(value: string | null | undefined, origin: string): string | undefined {
  if (!value || /[\u0000-\u001f\u007f]/u.test(value)) return undefined;
  try {
    const base = new URL(origin);
    const url = new URL(value, base);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== base.origin || url.username || url.password) return undefined;
    // An absolute same-origin URL also keeps a pathname beginning // from becoming a new host.
    url.hash = '';
    return url.href;
  } catch { return undefined; }
}

export function animationPlaybackRange(clip: AnimationClip, duration: number): { start: number; end: number } | null {
  if (!Number.isFinite(duration) || duration <= 0) return null;
  const start = clip.start_ms / 1000;
  const end = Math.min(duration, clip.end_ms === null ? duration : clip.end_ms / 1000);
  return Number.isFinite(start) && start >= 0 && end > start ? { start, end } : null;
}
