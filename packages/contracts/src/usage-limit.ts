/**
 * Shared Usage-Limit Auto-Continue contracts and pure parsers across
 * agent-host, coordinator, client, and workbench.
 */

export type UsageLimitWindow = 'session' | 'weekly' | 'weekly_model' | 'credits';

export interface UsageLimitFailureMeta {
  window?: UsageLimitWindow;
  /** ISO-8601 UTC timestamp when the exhausted window resets, if known. */
  resets_at?: string | null;
  /** Sanitized, bounded provider notice line (optional). */
  detail?: string;
}

export type UsageLimitAutoContinueState =
  | 'scheduled'
  | 'ready'
  | 'cancelled'
  | 'manual_only'
  | 'failed';

export interface ConversationUsageLimitContinueState {
  /** Failed turn / session ID that triggered the usage-limit cut. */
  source_session_id: string;
  /** Provider identifier ('claude' | 'codex' | 'antigravity' | 'dsh' | 'minimax' | 'zcode' | 'grok' | 'hermes' | ...). */
  provider: string;
  state: UsageLimitAutoContinueState;
  window: UsageLimitWindow | null;
  /** ISO-8601 UTC timestamp when provider quota resets (null if unknown). */
  resets_at: string | null;
  /** ISO-8601 UTC timestamp when backend plans to auto-send (resets_at + 15s grace, or retry backoff). */
  continue_at: string | null;
  /** Current value of the global `usage_limit_auto_continue` preference. */
  auto_continue_enabled: boolean;
  /** Number of consecutive auto-continues already executed in this chain. */
  chain_count: number;
  /** Maximum consecutive auto-continues allowed per chain (5). */
  max_chain: number;
  /** Dispatch attempt count for the current cut. */
  attempt_count: number;
  /** Maximum dispatch attempts per cut (5). */
  max_attempts: number;
  /**
   * Machine-readable explanation when not actively scheduled or when delayed:
   * 'DISABLED' | 'UNKNOWN_RESET' | 'OVERDUE' | 'USER_CANCELLED' |
   * 'CHAIN_LIMIT' | 'MAX_ATTEMPTS' | 'UNCONFIRMED_SEND' |
   * 'AWAITING_QUOTA_CHECK' | 'STILL_LIMITED' | null
   */
  reason: string | null;
  /** Original turn error message for optional detail disclosure. */
  error_message: string | null;
  /** ISO-8601 UTC timestamp when this state was last evaluated. */
  updated_at: string;
}

export const USAGE_LIMIT_CONTINUE_PROMPT = 'Continue where you left off.';
export const USAGE_LIMIT_GRACE_MS = 15_000;
export const USAGE_LIMIT_MAX_RESET_WAIT_MS = 31 * 24 * 60 * 60 * 1000;
export const USAGE_LIMIT_MAX_OVERDUE_MS = 24 * 60 * 60 * 1000;
export const USAGE_LIMIT_MAX_CHAIN = 5;
export const USAGE_LIMIT_MAX_ATTEMPTS = 5;
export const USAGE_LIMIT_READING_WAIT_MS = 30_000;

export const USAGE_LIMIT_ERROR_CODES = new Set([
  'CLAUDE_RATE_LIMITED',
  'CODEX_USAGE_LIMIT',
  'ANTIGRAVITY_RATE_LIMITED',
  'MINIMAX_RATE_LIMITED',
  'ZCODE_RATE_LIMITED',
  'GROK_RATE_LIMITED',
  'HERMES_RATE_LIMITED',
  'RATE_LIMIT',
]);

const NON_RESET_BILLING_RE =
  /\b(?:402|payment required|insufficient balance|insufficient_quota|credit limit exceeded|billing_error|billing error|upgrade your plan|add a payment method|account_on_hold|subscription expired)\b/i;

const RELATIVE_RESET_LEAD_RE = /\b(?:resets?\s+(?:in|after)|retry\s+in|try\s+again\s+in)\s+/i;
const DURATION_PART_RE = /^(\d+(?:\.\d+)?)\s*(ms|milliseconds?|d|days?|h|hr|hrs|hours?|m|min|mins|minutes?|s|sec|secs|seconds?)\b[\s,]*/i;

const UNIT_MS: Record<string, number> = {
  ms: 1,
  millisecond: 1,
  milliseconds: 1,
  s: 1000,
  sec: 1000,
  secs: 1000,
  second: 1000,
  seconds: 1000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
};

export function isValidUsageLimitResetMs(value: number, now = Date.now()): boolean {
  return Number.isFinite(value) && value > 0 && value <= now + USAGE_LIMIT_MAX_RESET_WAIT_MS;
}

export function normalizeUsageLimitResetIso(value: unknown, now = Date.now()): string | null {
  if (typeof value === 'number') {
    const ms = value > 1e12 ? value : value * 1000;
    return isValidUsageLimitResetMs(ms, now) ? new Date(Math.round(ms)).toISOString() : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d{9,13}$/.test(trimmed)) {
      const numeric = Number(trimmed);
      const ms = trimmed.length >= 12 ? numeric : numeric * 1000;
      return isValidUsageLimitResetMs(ms, now) ? new Date(Math.round(ms)).toISOString() : null;
    }
    const parsed = Date.parse(trimmed);
    return isValidUsageLimitResetMs(parsed, now) ? new Date(parsed).toISOString() : null;
  }
  return null;
}

export function sanitizeUsageLimitMeta(value: unknown, now = Date.now()): UsageLimitFailureMeta | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const window: UsageLimitWindow | undefined =
    raw.window === 'session' ||
    raw.window === 'weekly' ||
    raw.window === 'weekly_model' ||
    raw.window === 'credits'
      ? raw.window
      : undefined;
  const resets_at = normalizeUsageLimitResetIso(raw.resets_at, now);
  const detail =
    typeof raw.detail === 'string' && raw.detail.trim()
      ? raw.detail.trim().slice(0, 512)
      : undefined;
  if (!window && !resets_at && !detail) return undefined;
  return {
    ...(window ? { window } : {}),
    ...(resets_at ? { resets_at } : {}),
    ...(detail ? { detail } : {}),
  };
}

/** Parse relative reset wait such as `resets in 2h 15m 30s` or `retry in 45s`. */
export function parseRelativeResetWaitMs(text: string): number | null {
  const lead = RELATIVE_RESET_LEAD_RE.exec(text);
  if (!lead) return null;
  let rest = text.slice(lead.index + lead[0].length);
  let total = 0;
  let parts = 0;
  while (parts < 6) {
    const match = DURATION_PART_RE.exec(rest);
    if (!match) break;
    const amount = Number(match[1]);
    const unit = UNIT_MS[match[2].toLowerCase()];
    if (!Number.isFinite(amount) || !unit) break;
    total += amount * unit;
    rest = rest.slice(match[0].length);
    parts += 1;
  }
  if (parts === 0 || total <= 0 || total > USAGE_LIMIT_MAX_RESET_WAIT_MS) return null;
  return Math.round(total);
}

const MONTHS: Record<string, number> = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

function parse12Hour(hourText: string, minuteText: string | undefined, meridiem: string): { hour: number; minute: number } | null {
  const h = Number(hourText);
  const m = minuteText ? Number(minuteText) : 0;
  if (!Number.isInteger(h) || h < 1 || h > 12 || !Number.isInteger(m) || m < 0 || m > 59) return null;
  const pm = meridiem.toLowerCase() === 'pm';
  const hour = (h % 12) + (pm ? 12 : 0);
  return { hour, minute: m };
}

function resolveWallClockMs(
  args: { year?: number; month?: number; day?: number; hour: number; minute: number; tz?: string; addMinutePadding?: boolean },
  now: number,
): number | null {
  const base = new Date(now);
  const isUtc = !!args.tz && /^(?:utc|gmt|z)$/i.test(args.tz.trim());
  const year = args.year ?? (isUtc ? base.getUTCFullYear() : base.getFullYear());
  const month = args.month ?? (isUtc ? base.getUTCMonth() : base.getMonth());
  const day = args.day ?? (isUtc ? base.getUTCDate() : base.getDate());
  let candidate = isUtc
    ? Date.UTC(year, month, day, args.hour, args.minute, 0, 0)
    : new Date(year, month, day, args.hour, args.minute, 0, 0).getTime();
  if (!Number.isFinite(candidate)) return null;
  if (args.addMinutePadding) candidate += 60_000;
  // If only time-of-day was specified and it already passed today, roll to tomorrow.
  if (args.month === undefined && args.day === undefined && candidate <= now) {
    candidate += 86_400_000;
  } else if (args.year === undefined && args.month !== undefined && candidate <= now - 86_400_000) {
    candidate = isUtc
      ? Date.UTC(year + 1, month, day, args.hour, args.minute, 0, 0)
      : new Date(year + 1, month, day, args.hour, args.minute, 0, 0).getTime();
    if (args.addMinutePadding) candidate += 60_000;
  }
  return isValidUsageLimitResetMs(candidate, now) ? candidate : null;
}

const CLAUDE_LEGACY_LIMIT_RE = /^Claude AI usage limit reached\|(\d{9,11})\s*$/i;
const CLAUDE_CURRENT_LIMIT_RE = /^You(?:'|\u2019)ve hit your (?:[\w-]+ )*limit\b/i;
const CLAUDE_POOLED_LIMIT_RE = /all available accounts have exhausted a shared session or weekly usage limit/i;
const CLAUDE_ISO_RESET_RE = /earliest reset at\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/i;
const CLAUDE_WALL_RESET_RE =
  /resets\s+(?:([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?,\s*(?:(\d{4}),\s*)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([^)]+)\))?/i;

export function parseClaudeLimitLine(text: string, now = Date.now()): UsageLimitFailureMeta | null {
  const trimmed = text.trim();
  if (!trimmed || NON_RESET_BILLING_RE.test(trimmed)) return null;
  const legacy = CLAUDE_LEGACY_LIMIT_RE.exec(trimmed);
  if (legacy) {
    const resets_at = normalizeUsageLimitResetIso(legacy[1], now);
    return {
      window: 'session',
      ...(resets_at ? { resets_at } : {}),
      detail: trimmed.slice(0, 512),
    };
  }
  const pooled = CLAUDE_POOLED_LIMIT_RE.test(trimmed);
  const current = CLAUDE_CURRENT_LIMIT_RE.test(trimmed);
  if (!pooled && !current) return null;
  const window: UsageLimitWindow | undefined = /\bweekly\b/i.test(trimmed)
    ? 'weekly'
    : /\b(?:session|5[- ]?hour)\b/i.test(trimmed)
      ? 'session'
      : undefined;
  let resets_at: string | null = null;
  const iso = CLAUDE_ISO_RESET_RE.exec(trimmed);
  if (iso) resets_at = normalizeUsageLimitResetIso(iso[1], now);
  if (!resets_at) {
    const wait = parseRelativeResetWaitMs(trimmed);
    if (wait) resets_at = normalizeUsageLimitResetIso(now + wait, now);
  }
  if (!resets_at) {
    const wall = CLAUDE_WALL_RESET_RE.exec(trimmed);
    if (wall) {
      const hm = parse12Hour(wall[4], wall[5], wall[6]);
      const month = wall[1] ? MONTHS[wall[1].toLowerCase()] : undefined;
      const day = wall[2] ? Number(wall[2]) : undefined;
      const year = wall[3] ? Number(wall[3]) : undefined;
      const tz = wall[7];
      // Only trust local/UTC wall-clock without arbitrary foreign IANA zone offset guesswork.
      if (hm && (!tz || /^(?:utc|gmt|z|local)$/i.test(tz.trim()))) {
        const ms = resolveWallClockMs({ year, month, day, hour: hm.hour, minute: hm.minute, tz, addMinutePadding: true }, now);
        if (ms) resets_at = new Date(ms).toISOString();
      }
    }
  }
  return {
    ...(window ? { window } : {}),
    ...(resets_at ? { resets_at } : {}),
    detail: trimmed.slice(0, 512),
  };
}

const CODEX_TRY_AGAIN_AT_RE =
  /try again at\s+(?:([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(?:(\d{4}),?\s*)?)?(\d{1,2}):(\d{2})\s*(am|pm)(?:\s*\(([^)]+)\)|\s+(UTC|GMT))?/i;

export function parseCodexResetTime(text: string, now = Date.now()): string | null {
  const wait = parseRelativeResetWaitMs(text);
  if (wait) return normalizeUsageLimitResetIso(now + wait, now);
  const match = CODEX_TRY_AGAIN_AT_RE.exec(text);
  if (!match) return null;
  const hm = parse12Hour(match[4], match[5], match[6]);
  if (!hm) return null;
  const month = match[1] ? MONTHS[match[1].toLowerCase()] : undefined;
  const day = match[2] ? Number(match[2]) : undefined;
  const year = match[3] ? Number(match[3]) : undefined;
  const tz = match[7] ?? match[8];
  const ms = resolveWallClockMs(
    { year, month, day, hour: hm.hour, minute: hm.minute, tz, addMinutePadding: true },
    now,
  );
  return ms ? new Date(ms).toISOString() : null;
}

const ANTIGRAVITY_QUOTA_NOTICE_LEAD_RE =
  /^\u26a0\s*(?:Individual quota reached|You have exhausted your (?:quota|capacity) on this model)\b/i;
const ANTIGRAVITY_QUOTA_WORDS_RE =
  /individual quota reached|exhausted your (?:quota|capacity) on this model|RESOURCE_EXHAUSTED|exceeded your current quota|quota exceeded for|usage limit reached/i;

export function isAntigravityQuotaNoticeLine(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && trimmed.length <= 2048 && !trimmed.includes('\n') && ANTIGRAVITY_QUOTA_NOTICE_LEAD_RE.test(trimmed);
}

export function parseAntigravityQuotaNotice(text: string, now = Date.now()): UsageLimitFailureMeta | null {
  const trimmed = text.trim();
  if (!trimmed || NON_RESET_BILLING_RE.test(trimmed)) return null;
  if (!ANTIGRAVITY_QUOTA_NOTICE_LEAD_RE.test(trimmed) && !ANTIGRAVITY_QUOTA_WORDS_RE.test(trimmed)) {
    return null;
  }
  const wait = parseRelativeResetWaitMs(trimmed);
  const resets_at = wait ? normalizeUsageLimitResetIso(now + wait, now) : null;
  const window: UsageLimitWindow | undefined = /\bweekly\b/i.test(trimmed)
    ? 'weekly'
    : /\b(?:5[- ]?hour|session)\b/i.test(trimmed)
      ? 'session'
      : undefined;
  return {
    ...(window ? { window } : {}),
    ...(resets_at ? { resets_at } : {}),
    detail: trimmed.slice(0, 512),
  };
}

export function isUsageLimitError(error: { code?: unknown; usage_limit?: unknown } | null | undefined): boolean {
  if (!error || typeof error !== 'object') return false;
  if (typeof error.code === 'string' && USAGE_LIMIT_ERROR_CODES.has(error.code)) return true;
  return !!sanitizeUsageLimitMeta(error.usage_limit);
}
