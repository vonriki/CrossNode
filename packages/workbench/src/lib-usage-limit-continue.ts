/**
 * Usage-Limit Auto-Continue presentation (pure) and live state overrides.
 *
 * The backend owns every decision (scheduling, quota checks, retries, chain limits). This module
 * only turns its `ConversationUsageLimitContinueState` into copy, tone and affordances, formats
 * the local countdown, and keeps a tiny override map fed by
 * `conversation.usage_limit_continue.updated` management events so the composer card and the
 * sidebar update without refetching the whole conversation.
 */
import type {
  ConversationUsageLimitContinueState,
  UsageLimitWindow,
} from '../../client/src/types.ts';
import { t } from './lib-i18n.ts';
import { createStore } from './lib-store.ts';

export type { ConversationUsageLimitContinueState, UsageLimitWindow };

export const USAGE_LIMIT_CONTINUE_EVENT = 'conversation.usage_limit_continue.updated';
export const USAGE_LIMIT_CONTINUE_PROMPT_TEXT = 'Continue where you left off.';

/**
 * Global `usage_limit_auto_continue` preference (defaults to on). Read defensively: older
 * coordinators and the current client result typing may not carry the field yet.
 */
export function usageLimitAutoContinuePreference(preferences: unknown): boolean {
  if (!preferences || typeof preferences !== 'object') return true;
  return (preferences as { usage_limit_auto_continue?: unknown }).usage_limit_auto_continue !== false;
}

/** Error codes the backend classifies as usage-limit failures (mirrors contracts/usage-limit.ts). */
const USAGE_LIMIT_CODES = new Set([
  'CLAUDE_RATE_LIMITED',
  'CODEX_USAGE_LIMIT',
  'ANTIGRAVITY_RATE_LIMITED',
  'GROK_RATE_LIMITED',
  'HERMES_RATE_LIMITED',
  'RATE_LIMIT',
]);

export function isUsageLimitTurnError(
  error: { code?: unknown; usage_limit?: unknown } | null | undefined,
): boolean {
  if (!error || typeof error !== 'object') return false;
  if (typeof error.code === 'string' && USAGE_LIMIT_CODES.has(error.code)) return true;
  const meta = error.usage_limit;
  return !!meta && typeof meta === 'object' && !Array.isArray(meta);
}

const PROVIDER_NAMES: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
  dsh: 'DSH',
  minimax: 'MiniMax',
  zcode: 'ZCode',
  grok: 'Grok',
  hermes: 'Hermes Agent',
};

export function usageLimitProviderName(provider: string | null | undefined): string {
  if (!provider) return '';
  return PROVIDER_NAMES[provider.toLowerCase()] ?? provider;
}

export function usageLimitWindowLabel(window: UsageLimitWindow | null | undefined): string {
  switch (window) {
    case 'session':
      return t('5 小时额度', '5-hour limit');
    case 'weekly':
      return t('每周额度', 'Weekly limit');
    case 'weekly_model':
      return t('模型每周额度', 'Weekly model limit');
    case 'credits':
      return t('额度点数', 'Credits');
    default:
      return t('使用额度', 'Usage limit');
  }
}

export function parseIsoMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

const pad2 = (value: number) => String(value).padStart(2, '0');

/** Reset/continue wall clock relative to `now`: `14:30`, `明天 09:05`, `12-06 09:05`. */
export function formatUsageLimitClock(iso: string | null | undefined, now = Date.now()): string {
  const ms = parseIsoMs(iso);
  if (ms === null) return '';
  const date = new Date(ms);
  const base = new Date(now);
  const hm = pad2(date.getHours()) + ':' + pad2(date.getMinutes());
  const dayStart = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const dayDiff = Math.round((dayStart(date) - dayStart(base)) / 86_400_000);
  if (dayDiff === 0) return hm;
  if (dayDiff === 1) return t('明天 {time}', 'Tomorrow {time}', { time: hm });
  if (dayDiff === -1) return t('昨天 {time}', 'Yesterday {time}', { time: hm });
  return pad2(date.getMonth() + 1) + '-' + pad2(date.getDate()) + ' ' + hm;
}

/** Compact countdown: `2 天 3 小时`, `1 小时 05 分`, `12 分 05 秒`, `45 秒`. */
export function formatUsageLimitCountdown(remainingMs: number): string {
  const total = Math.max(0, Math.ceil(remainingMs / 1000));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (days > 0) return t('{d} 天 {h} 小时', '{d}d {h}h', { d: days, h: hours });
  if (hours > 0) return t('{h} 小时 {m} 分', '{h}h {m}m', { h: hours, m: pad2(minutes) });
  if (minutes > 0) return t('{m} 分 {s} 秒', '{m}m {s}s', { m: minutes, s: pad2(seconds) });
  return t('{s} 秒', '{s}s', { s: seconds });
}

/**
 * Delay until the countdown text next changes. Over an hour the text only shows minutes, so the
 * card re-renders at most once per minute (aligned to the minute boundary); below that once per
 * second. Returns null once the target has passed (no further ticks needed).
 */
export function usageLimitTickDelay(remainingMs: number): number | null {
  if (remainingMs <= 0) return null;
  if (remainingMs > 3_600_000) {
    const toBoundary = remainingMs % 60_000;
    return Math.max(250, toBoundary || 60_000);
  }
  const toSecond = remainingMs % 1000;
  return Math.max(50, toSecond || 1000);
}

export type UsageLimitPresentationKind =
  | 'scheduled'
  | 'due'
  | 'ready'
  | 'cancelled'
  | 'manual'
  | 'failed';

export interface UsageLimitPresentation {
  kind: UsageLimitPresentationKind;
  /** Notice tone token shared with `.notice[data-tone]`. */
  tone: 'wait' | 'active' | 'muted' | 'unknown' | 'bad';
  title: string;
  body: string;
  /** Epoch ms the live countdown counts down to; null when nothing is counting. */
  countdownTo: number | null;
  /** Short facts shown as quiet chips (provider · window, reset time, chain progress). */
  meta: string[];
  canCancel: boolean;
  /** Manual continue is always available; `confirmResume` asks for a second click first. */
  confirmResume: boolean;
  offerEnable: boolean;
  offerSettings: boolean;
}

function metaChips(state: ConversationUsageLimitContinueState, now: number): string[] {
  const chips: string[] = [];
  const provider = usageLimitProviderName(state.provider);
  const window = usageLimitWindowLabel(state.window);
  chips.push(provider ? provider + ' · ' + window : window);
  const reset = formatUsageLimitClock(state.resets_at, now);
  if (reset) {
    const resetMs = parseIsoMs(state.resets_at) ?? now;
    chips.push(
      resetMs > now
        ? t('{time} 重置', 'Resets {time}', { time: reset })
        : t('已于 {time} 重置', 'Reset at {time}', { time: reset }),
    );
  }
  if (state.chain_count > 0)
    chips.push(
      t('已自动继续 {n}/{max} 次', 'Auto-continued {n}/{max}', {
        n: state.chain_count,
        max: state.max_chain,
      }),
    );
  return chips;
}

function scheduledCopy(
  state: ConversationUsageLimitContinueState,
  now: number,
): Pick<UsageLimitPresentation, 'title' | 'body'> {
  const window = usageLimitWindowLabel(state.window);
  const at = formatUsageLimitClock(state.continue_at ?? state.resets_at, now);
  if (state.reason === 'STILL_LIMITED')
    return {
      title: t('额度仍未恢复，已顺延自动继续', 'Still limited — auto-continue rescheduled'),
      body: t(
        '到点核验发现额度仍受限，已按新的重置时间顺延，届时会再次核验后继续。',
        'The quota check found the limit still active, so auto-continue moved to the new reset time and will check again.',
      ),
    };
  if (state.reason === 'AWAITING_QUOTA_CHECK')
    return {
      title: t('等待额度核验后自动继续', 'Auto-continue waiting for a quota check'),
      body: t(
        '到达重置时间后会先核验额度，确认可用才发送，避免再次撞上限额。',
        'At reset time the quota is checked first; the message is only sent once it is available again.',
      ),
    };
  return {
    title: t('额度已用尽，重置后自动继续', 'Usage limit reached — will continue after reset'),
    body: at
      ? t(
          '{window}重置并留出安全缓冲后，将于 {time} 自动发送 “{prompt}” 接着完成任务。',
          'Once the {window} resets (plus a short safety buffer), “{prompt}” is sent automatically at {time} to pick the task back up.',
          { window, time: at, prompt: USAGE_LIMIT_CONTINUE_PROMPT_TEXT },
        )
      : t(
          '{window}重置并留出安全缓冲后，将自动发送 “{prompt}” 接着完成任务。',
          'Once the {window} resets (plus a short safety buffer), “{prompt}” is sent automatically to pick the task back up.',
          { window, prompt: USAGE_LIMIT_CONTINUE_PROMPT_TEXT },
        ),
  };
}

function readyCopy(
  state: ConversationUsageLimitContinueState,
): Pick<UsageLimitPresentation, 'title' | 'body'> {
  if (state.reason === 'STILL_LIMITED')
    return {
      title: t('额度仍受限，等待下一次核验', 'Still limited — waiting for the next check'),
      body: t(
        '重置时间已到，但额度核验显示仍不可用。会稍后重试，也可以手动立即继续。',
        'The reset time has passed but the quota still reads as limited. It will retry shortly, or you can continue now.',
      ),
    };
  if (state.reason === 'AWAITING_QUOTA_CHECK')
    return {
      title: t('正在核验额度，确认可用后继续', 'Checking quota before continuing'),
      body: t(
        '额度重置时间已到，正在确认额度可用，通常在几秒内自动继续。',
        'The reset time has passed. Confirming the quota is available; this usually continues within seconds.',
      ),
    };
  return {
    title: t('额度已重置，即将自动继续', 'Quota reset — continuing shortly'),
    body: t(
      '正在准备发送 “{prompt}”，通常在几秒内开始；也可以立即手动继续。',
      'Preparing to send “{prompt}”. This usually starts within seconds, or you can continue now.',
      { prompt: USAGE_LIMIT_CONTINUE_PROMPT_TEXT },
    ),
  };
}

/**
 * Presentation for one usage-limit state at local time `now`. A `scheduled` state whose
 * `continue_at` has already passed locally reads as `due` until the backend publishes the next
 * state, so the card never shows a negative countdown while the 10-second sweep picks it up.
 */
export function presentUsageLimitContinue(
  state: ConversationUsageLimitContinueState,
  now = Date.now(),
): UsageLimitPresentation {
  const meta = metaChips(state, now);
  const base = {
    meta,
    countdownTo: null,
    canCancel: false,
    confirmResume: false,
    offerEnable: false,
    offerSettings: false,
  } satisfies Partial<UsageLimitPresentation>;

  switch (state.state) {
    case 'scheduled': {
      const target = parseIsoMs(state.continue_at) ?? parseIsoMs(state.resets_at);
      if (target !== null && target <= now)
        return { ...base, kind: 'due', tone: 'active', canCancel: true, ...readyCopy(state) };
      return {
        ...base,
        kind: 'scheduled',
        tone: 'wait',
        countdownTo: target,
        canCancel: true,
        ...scheduledCopy(state, now),
      };
    }
    case 'ready':
      return { ...base, kind: 'ready', tone: 'active', canCancel: true, ...readyCopy(state) };
    case 'cancelled':
      return {
        ...base,
        kind: 'cancelled',
        tone: 'muted',
        offerSettings: true,
        title: t('已取消本次自动继续', 'Auto-continue cancelled for this turn'),
        body: t(
          '额度重置后不会自动发送消息。准备好后可以随时手动继续。',
          'Nothing will be sent automatically after the reset. Continue manually whenever you are ready.',
        ),
      };
    case 'manual_only': {
      if (state.reason === 'DISABLED')
        return {
          ...base,
          kind: 'manual',
          tone: 'muted',
          offerEnable: true,
          offerSettings: true,
          title: t('额度已用尽 · 自动继续已关闭', 'Usage limit reached · auto-continue is off'),
          body: t(
            '开启后，额度重置时会自动发送 “{prompt}” 接着完成任务；也可以稍后手动继续。',
            'Turn it on to send “{prompt}” automatically once the quota resets, or continue manually later.',
            { prompt: USAGE_LIMIT_CONTINUE_PROMPT_TEXT },
          ),
        };
      if (state.reason === 'OVERDUE')
        return {
          ...base,
          kind: 'manual',
          tone: 'muted',
          title: t('自动继续已过期，请手动继续', 'Auto-continue expired — continue manually'),
          body: t(
            '距离额度重置已超过 24 小时，为避免在过时的上下文里自动发送，已改为手动继续。',
            'More than 24 hours have passed since the reset, so nothing is sent automatically into a stale context.',
          ),
        };
      const provider = usageLimitProviderName(state.provider);
      return {
        ...base,
        kind: 'manual',
        tone: 'wait',
        title: t('额度已用尽，未获取到重置时间', 'Usage limit reached — reset time unknown'),
        body: provider
          ? t(
              '{provider} 没有提供重置时间，无法安排自动继续。额度恢复后请手动继续。',
              '{provider} did not report when the limit resets, so auto-continue cannot be scheduled. Continue manually once the quota is back.',
              { provider },
            )
          : t(
              '服务方没有提供重置时间，无法安排自动继续。额度恢复后请手动继续。',
              'The provider did not report when the limit resets, so auto-continue cannot be scheduled. Continue manually once the quota is back.',
            ),
      };
    }
    case 'failed': {
      if (state.reason === 'CHAIN_LIMIT')
        return {
          ...base,
          kind: 'failed',
          tone: 'wait',
          confirmResume: true,
          title: t(
            '已连续自动继续 {max} 次，已暂停',
            'Paused after {max} automatic continues in a row',
            { max: state.max_chain },
          ),
          body: t(
            '任务多次在额度上限处中断。为避免无限循环，请确认后再手动继续。',
            'The task keeps stopping at the usage limit. To avoid an endless loop, confirm before continuing manually.',
          ),
        };
      if (state.reason === 'UNCONFIRMED_SEND')
        return {
          ...base,
          kind: 'failed',
          tone: 'unknown',
          confirmResume: true,
          title: t('自动继续的发送结果未确认', 'Auto-continue send outcome unconfirmed'),
          body: t(
            '为避免重复发送，已停止自动重试。请先确认对话没有在继续，再决定是否手动继续。',
            'Automatic retries stopped to avoid sending twice. Check the conversation has not already resumed before continuing manually.',
          ),
        };
      if (state.reason === 'MAX_ATTEMPTS')
        return {
          ...base,
          kind: 'failed',
          tone: 'bad',
          confirmResume: true,
          title: t('自动继续多次未能启动', 'Auto-continue could not start'),
          body: t(
            '已尝试 {n}/{max} 次仍未成功。请检查账号额度或连接后手动继续。',
            'Tried {n}/{max} times without success. Check the account quota or connection, then continue manually.',
            { n: state.attempt_count, max: state.max_attempts },
          ),
        };
      return {
        ...base,
        kind: 'failed',
        tone: 'bad',
        confirmResume: true,
        title: t('自动继续未能完成', 'Auto-continue did not complete'),
        body: t('可以在确认后手动继续。', 'You can continue manually after confirming.'),
      };
    }
    default:
      return {
        ...base,
        kind: 'manual',
        tone: 'muted',
        title: t('额度已用尽', 'Usage limit reached'),
        body: t('额度恢复后可以手动继续。', 'Continue manually once the quota is back.'),
      };
  }
}

/** Compact sidebar hint for conversations that will resume on their own; null otherwise. */
export function usageLimitSidebarHint(
  state: ConversationUsageLimitContinueState | null | undefined,
  now = Date.now(),
): { label: string; title: string } | null {
  if (!state || (state.state !== 'scheduled' && state.state !== 'ready')) return null;
  const target = parseIsoMs(state.continue_at) ?? parseIsoMs(state.resets_at);
  const window = usageLimitWindowLabel(state.window);
  if (state.state === 'ready' || (target !== null && target <= now))
    return {
      label: t('即将自动继续', 'Resuming soon'),
      title: t('{window}已重置，即将自动继续', '{window} reset — continuing shortly', { window }),
    };
  const at = formatUsageLimitClock(state.continue_at ?? state.resets_at, now);
  return {
    label: at ? t('{time} 自动继续', 'Resumes {time}', { time: at }) : t('等待额度重置', 'Waiting for reset'),
    title: at
      ? t('额度已用尽，{time} 重置后自动继续', 'Usage limit reached — continues automatically at {time}', { time: at })
      : t('额度已用尽，重置后自动继续', 'Usage limit reached — continues automatically after reset'),
  };
}

// ---------------------------------------------------------------------------
// Live overrides from management events
// ---------------------------------------------------------------------------

export interface UsageLimitOverride {
  state: ConversationUsageLimitContinueState | null;
  /** Server time this override reflects (state.updated_at, else the event's created_at). */
  at: string;
}

export const usageLimitOverrides = createStore<Readonly<Record<string, UsageLimitOverride>>>({});

/** Clear all live overrides (e.g. after a system event-stream reset) so fresh snapshots win. */
export function resetUsageLimitOverrides(): void {
  usageLimitOverrides.set({});
}

function isStatePayload(value: unknown): value is ConversationUsageLimitContinueState {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.state === 'string' &&
    typeof record.source_session_id === 'string' &&
    typeof record.updated_at === 'string'
  );
}

/** Record a usage-limit state observed out of band (event, `get`, `cancel`). */
export function rememberUsageLimitState(
  conversationId: string,
  state: ConversationUsageLimitContinueState | null,
  at: string = state?.updated_at ?? new Date().toISOString(),
): void {
  if (!conversationId) return;
  usageLimitOverrides.update((current) => {
    const previous = current[conversationId];
    // Never let an older reading replace a newer one (events can race RPC responses).
    if (previous && (parseIsoMs(previous.at) ?? 0) > (parseIsoMs(at) ?? 0)) return current;
    return { ...current, [conversationId]: { state, at } };
  });
}

/** Apply a `conversation.usage_limit_continue.updated` management event. Returns true when handled. */
export function applyUsageLimitEvent(event: {
  kind: string;
  payload: unknown;
  created_at?: string;
}): boolean {
  if (event.kind !== USAGE_LIMIT_CONTINUE_EVENT) return false;
  const payload = event.payload as { conversation_id?: unknown; state?: unknown } | null;
  if (!payload || typeof payload.conversation_id !== 'string') return true;
  const state = isStatePayload(payload.state) ? payload.state : null;
  rememberUsageLimitState(
    payload.conversation_id,
    state,
    state?.updated_at ?? event.created_at ?? new Date().toISOString(),
  );
  return true;
}

/**
 * Merge the snapshot carried on the conversation with the latest out-of-band override.
 * The newer reading wins. When the snapshot has no state, an override only applies if it is newer
 * than the conversation itself, so a stale card cannot linger after a new turn started.
 */
export function resolveUsageLimitState(
  snapshot: ConversationUsageLimitContinueState | null | undefined,
  override: UsageLimitOverride | undefined,
  conversationUpdatedAt?: string | null,
): ConversationUsageLimitContinueState | null {
  if (!override) return snapshot ?? null;
  const overrideAt = parseIsoMs(override.at) ?? 0;
  if (!snapshot) {
    const conversationAt = parseIsoMs(conversationUpdatedAt) ?? 0;
    return overrideAt > conversationAt ? override.state : null;
  }
  const snapshotAt = parseIsoMs(snapshot.updated_at) ?? 0;
  return overrideAt > snapshotAt ? override.state : snapshot;
}

/** Only the conversation's newest failed turn can be the auto-continue source. */
export function isUsageLimitSourceTurn(
  state: ConversationUsageLimitContinueState | null | undefined,
  turn: { id: string; session?: { id?: string | null } | null },
): boolean {
  if (!state) return false;
  return state.source_session_id === turn.id || state.source_session_id === turn.session?.id;
}
