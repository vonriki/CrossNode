import type {
  DashboardContext,
  DashboardSpeed,
  DashboardUpdate,
  DashboardUsageEntry,
} from '../../contracts/src/dashboard.ts';

type ObjectValue = Record<string, unknown>;
const record = (value: unknown): value is ObjectValue =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const count = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
const positive = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;

export interface HermesNormalizedUsage {
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  calls: number;
  model?: string;
}

export function extractHermesUsage(payload: unknown): HermesNormalizedUsage | undefined {
  if (!record(payload)) return undefined;
  const meta = record(payload._meta) ? payload._meta : payload;
  const nested = record(payload.usage)
    ? payload.usage
    : record(meta.usage)
      ? meta.usage
      : meta;

  const inputRaw =
    count(nested.inputTokens) ??
    count(nested.input_tokens) ??
    count(nested.prompt_tokens) ??
    count(meta.inputTokens) ??
    0;
  const cacheRead =
    count(nested.cachedReadTokens) ??
    count(nested.cacheReadTokens) ??
    count(nested.cache_read_input_tokens) ??
    count(nested.cache_read_tokens) ??
    count(meta.cachedReadTokens) ??
    0;
  const cacheWrite =
    count(nested.cacheCreationTokens) ??
    count(nested.cacheWriteTokens) ??
    count(nested.cache_creation_input_tokens) ??
    count(nested.cache_write_tokens) ??
    0;
  const output =
    count(nested.outputTokens) ??
    count(nested.output_tokens) ??
    count(nested.completion_tokens) ??
    count(meta.outputTokens) ??
    0;
  const reasoning =
    count(nested.thoughtTokens) ??
    count(nested.reasoningTokens) ??
    count(nested.reasoning_tokens) ??
    count(meta.thoughtTokens) ??
    0;
  const total =
    count(nested.totalTokens) ??
    count(nested.total_tokens) ??
    count(meta.totalTokens) ??
    inputRaw + output;
  const calls = Math.max(1, count(nested.modelCalls) ?? count(nested.calls) ?? 1);
  const model =
    typeof meta.modelId === 'string' && meta.modelId.trim()
      ? meta.modelId.trim()
      : typeof nested.model === 'string' && nested.model.trim()
        ? nested.model.trim()
        : undefined;

  if (total === 0 && inputRaw === 0 && output === 0) return undefined;
  const freshInput = inputRaw >= cacheRead ? inputRaw - cacheRead : inputRaw;
  return {
    input_tokens: freshInput,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    output_tokens: output,
    reasoning_tokens: reasoning,
    total_tokens: Math.max(total, freshInput + cacheRead + cacheWrite + output),
    calls,
    ...(model ? { model } : {}),
  };
}

export function hermesUsageEntry(
  usage: HermesNormalizedUsage | undefined,
  entryKey: string,
  fallbackModel?: string,
): DashboardUsageEntry | undefined {
  if (!usage) return undefined;
  const model = usage.model ?? fallbackModel;
  return {
    entry_key: entryKey.slice(0, 160),
    ...(model ? { model: model.slice(0, 200) } : {}),
    input_tokens: usage.input_tokens,
    cache_read_tokens: usage.cache_read_tokens,
    cache_write_tokens: usage.cache_write_tokens,
    output_tokens: usage.output_tokens,
    reasoning_tokens: usage.reasoning_tokens,
    total_tokens: usage.total_tokens,
    calls: Math.min(10_000, Math.max(1, usage.calls)),
  };
}

export function hermesContextSnapshot(
  usedTokens: number | undefined,
  windowTokens: number | undefined,
  reason?: DashboardContext['reason'],
): DashboardContext | undefined {
  if (usedTokens === undefined && !reason) return undefined;
  const used = usedTokens ?? null;
  const win = positive(windowTokens) ?? null;
  const pct =
    used !== null && win !== null ? Math.min(100, Math.round((used / win) * 1000) / 10) : null;
  return {
    used_tokens: used,
    window_tokens: win,
    used_percent: pct,
    quality: used !== null ? 'reported' : 'unavailable',
    ...(reason ? { reason } : {}),
  };
}

export class HermesDashboardCollector {
  private readonly emit: (update: DashboardUpdate) => void;
  private readonly sessionId: () => string | undefined;
  private readonly model: () => string | undefined;
  private readonly contextWindows = new Map<string, number>();
  private lastKnownWindow: number | undefined;
  private turnCount = 0;
  private turnStartedAt = 0;
  private firstOutputAt = 0;
  private streamedChars = 0;
  private lastEmitAt = 0;
  private readonly samples: Array<{ tokens_per_second: number; output_tokens: number; at: number }> =
    [];

  constructor(options: {
    emit?: (update: DashboardUpdate) => void;
    sessionId: () => string | undefined;
    model: () => string | undefined;
  }) {
    this.emit = options.emit ?? (() => {});
    this.sessionId = options.sessionId;
    this.model = options.model;
  }

  recordModelWindows(models: unknown): void {
    const list = Array.isArray(models)
      ? models
      : record(models) && Array.isArray(models.availableModels)
        ? models.availableModels
        : [];
    for (const entry of list) {
      if (!record(entry)) continue;
      const id =
        typeof entry.modelId === 'string'
          ? entry.modelId
          : typeof entry.id === 'string'
            ? entry.id
            : undefined;
      if (!id) continue;
      const meta = record(entry._meta) ? entry._meta : undefined;
      const ctx =
        positive(entry.contextWindow) ??
        positive(entry.context_window) ??
        positive(meta?.contextWindow) ??
        positive(meta?.context_window);
      if (ctx) this.contextWindows.set(id, ctx);
    }
  }

  startTurn(): void {
    this.turnCount += 1;
    this.turnStartedAt = Date.now();
    this.firstOutputAt = 0;
    this.streamedChars = 0;
    this.lastEmitAt = 0;
  }

  onStreamDelta(text: string): void {
    if (!text) return;
    const now = Date.now();
    if (this.firstOutputAt === 0) this.firstOutputAt = now;
    this.streamedChars += text.length;
    if (now - this.lastEmitAt < 350) return;
    const elapsedSec = (now - this.firstOutputAt) / 1000;
    if (elapsedSec < 0.25) return;
    const approxTokens = Math.max(1, Math.round(this.streamedChars / 4));
    const speed: DashboardSpeed = {
      tokens_per_second: Math.round((approxTokens / elapsedSec) * 10) / 10,
      output_tokens: approxTokens,
      duration_ms: Math.max(1, Math.round(now - this.firstOutputAt)),
      quality: 'estimated',
      phase: 'streaming',
      basis: 'generation',
      ...(this.samples.length ? { samples: [...this.samples] } : {}),
    };
    this.lastEmitAt = now;
    this.emit({
      version: 1,
      provider: 'hermes',
      observed_at: new Date(now).toISOString(),
      ...(this.sessionId() ? { native_session_id: this.sessionId() } : {}),
      speed,
    });
  }

  onUsageUpdate(update: unknown): void {
    if (!record(update)) return;
    const used = count(update.used);
    const size = positive(update.size);
    if (size) this.lastKnownWindow = size;
    const modelId = this.model();
    if (size && modelId) this.contextWindows.set(modelId, size);
    const ctx = hermesContextSnapshot(used, size ?? this.resolveWindow(modelId));
    if (!ctx) return;
    this.emit({
      version: 1,
      provider: 'hermes',
      observed_at: new Date().toISOString(),
      ...(this.sessionId() ? { native_session_id: this.sessionId() } : {}),
      context: ctx,
    });
  }

  finishTurn(payload: unknown): void {
    const now = Date.now();
    const usage = extractHermesUsage(payload);
    const activeModel = usage?.model ?? this.model();
    const entry = hermesUsageEntry(
      usage,
      `${this.sessionId() ?? 'hermes'}:turn:${this.turnCount}`,
      activeModel,
    );
    let speed: DashboardSpeed | undefined;
    if (usage && usage.output_tokens > 0 && this.turnStartedAt > 0) {
      const base = this.firstOutputAt > 0 ? this.firstOutputAt : this.turnStartedAt;
      const elapsedMs = Math.max(1, now - base);
      const tps = Math.round((usage.output_tokens / (elapsedMs / 1000)) * 10) / 10;
      if (Number.isFinite(tps) && tps > 0 && tps <= 100_000) {
        this.samples.push({ tokens_per_second: tps, output_tokens: usage.output_tokens, at: now });
        if (this.samples.length > 20) this.samples.shift();
        speed = {
          tokens_per_second: tps,
          output_tokens: usage.output_tokens,
          duration_ms: elapsedMs,
          quality: 'reported',
          phase: 'complete',
          basis: this.firstOutputAt > 0 ? 'generation' : 'turn',
          samples: [...this.samples],
        };
      }
    }
    const contextUsed =
      usage && usage.input_tokens + usage.cache_read_tokens > 0
        ? usage.input_tokens + usage.cache_read_tokens
        : undefined;
    const context =
      contextUsed !== undefined
        ? hermesContextSnapshot(contextUsed, this.resolveWindow(activeModel))
        : undefined;

    if (!entry && !speed && !context) return;
    this.emit({
      version: 1,
      provider: 'hermes',
      observed_at: new Date(now).toISOString(),
      ...(this.sessionId() ? { native_session_id: this.sessionId() } : {}),
      ...(entry ? { usage_entries: [entry] } : {}),
      ...(speed ? { speed } : {}),
      ...(context ? { context } : {}),
    });
  }

  private resolveWindow(modelId: string | undefined): number | undefined {
    if (modelId && this.contextWindows.has(modelId)) return this.contextWindows.get(modelId);
    return this.lastKnownWindow;
  }
}
