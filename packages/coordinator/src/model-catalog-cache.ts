import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { modelCatalogSchema, type ModelCatalog } from '../../agent-host/src/model-catalog.ts';
import { CrossnodeError } from '../../contracts/src/index.ts';
import { MODEL_CATALOG_TIMEOUT_MS, withModelCatalogDeadline } from './model-catalog-deadline.ts';

export const MODEL_CATALOG_TTL_MS = 5 * 60 * 60 * 1000;
export const MODEL_CATALOG_RETRY_MS = 5 * 60 * 1000;

type Entry = {
  value: ModelCatalog;
  at: number;
  checkedAt: number;
  changedAt: number;
  contentVersion: string;
  invalidated: boolean;
  retryAt: number;
  error?: string;
  generation: number;
  accessOrder: number;
};
type StoredEntry = {
  identity: string;
  catalog_json: string;
  collected_at: number;
  last_checked_at: number;
  changed_at: number;
  content_version: string;
  invalidated: number;
  retry_at: number;
  refresh_error: string | null;
  access_order: number;
};
type Loader = (signal: AbortSignal) => Promise<ModelCatalog>;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const identityFor = (key: string) => /^[a-f0-9]{64}$/.test(key) ? key : digest(key);
const errorCode = (value: unknown) => typeof value === 'string' && /^[A-Z0-9_]{1,100}$/.test(value)
  ? value : 'MODEL_CATALOG_UNAVAILABLE';

/** Project only the public metadata contract. Never persist arbitrary initializer
 * fields, profiles, account descriptions, credentials, or runtime output.
 * `account` is limited to a sign-in flag and a product tier name (e.g.
 * "Google AI Ultra"); it never carries an email, ID, or token. */
function safeCatalog(value: unknown): ModelCatalog | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as ModelCatalog;
  const parsed = modelCatalogSchema.safeParse({
    provider: raw.provider,
    models: Array.isArray(raw.models) ? raw.models.map(model => model && typeof model === 'object' ? {
      id: model.id, name: model.name,
      reasoning_efforts: Array.isArray(model.reasoning_efforts)
        ? model.reasoning_efforts.map(effort => effort && typeof effort === 'object'
          ? { id: effort.id, name: effort.name } : effort) : model.reasoning_efforts,
      default_reasoning_effort: model.default_reasoning_effort,
      is_default: model.is_default,
      ...(model.provider !== undefined ? { provider: model.provider } : {}),
      ...(model.resolved_model !== undefined ? { resolved_model: model.resolved_model } : {}),
      ...(model.description !== undefined ? { description: model.description } : {}),
      ...(model.supports_fast_mode !== undefined ? { supports_fast_mode: model.supports_fast_mode } : {}),
    } : model) : raw.models,
    current_model: raw.current_model,
    current_reasoning_effort: raw.current_reasoning_effort,
    ...(raw.current_model_provider !== undefined ? { current_model_provider: raw.current_model_provider } : {}),
    ...(raw.provider === 'codex' && raw.current_fast_mode !== undefined ? { current_fast_mode: raw.current_fast_mode } : {}),
    source: raw.source, reason: raw.reason, model_called: raw.model_called,
    checked_at: raw.checked_at,
  });
  if (!parsed.success || parsed.data.source === 'unavailable' || parsed.data.reason) return undefined;
  const timings = modelCatalogSchema.shape.timings.safeParse(raw.timings);
  // Keep an explicit empty command list distinct from a catalog that did not observe ACP commands.
  const commands = modelCatalogSchema.shape.slash_commands.safeParse(raw.slash_commands);
  // Strict: any field beyond the sign-in flag and tier name drops the account value only.
  const account = modelCatalogSchema.shape.account.safeParse(raw.account);
  return { ...parsed.data, ...(timings.success && timings.data ? { timings: timings.data } : {}),
    ...((raw.provider === 'antigravity' || raw.provider === 'minimax' || raw.provider === 'zcode' || raw.provider === 'grok' || raw.provider === 'hermes') && commands.success && commands.data ? { slash_commands: commands.data } : {}),
    ...(account.success && account.data ? { account: account.data } : {}) };
}

function contentVersion(value: ModelCatalog): string {
  // Ordering and observation times are not changes to available capabilities.
  const models = value.models.map(model => ({
    ...model,
    reasoning_efforts: [...model.reasoning_efforts].sort((left, right) => left.id.localeCompare(right.id)),
  })).sort((left, right) => (left.provider ?? '').localeCompare(right.provider ?? '') || left.id.localeCompare(right.id));
  return digest(JSON.stringify({
    provider: value.provider, models,
    current_model: value.current_model,
    current_reasoning_effort: value.current_reasoning_effort,
    current_model_provider: value.current_model_provider ?? null,
    ...(value.current_fast_mode !== undefined ? { current_fast_mode: value.current_fast_mode } : {}),
    ...(value.slash_commands !== undefined ? { slash_commands: [...value.slash_commands].sort((a, b) => a.name.localeCompare(b.name)) } : {}),
  }));
}

/** Owner-backend scoped display metadata. A cache hit never certifies runtime
 * authorization, credentials, or the current session's effective settings. */
export class ModelCatalogCache {
  private entries = new Map<string, Entry>();
  private pending = new Map<string, Promise<ModelCatalog>>();
  private abort = new AbortController();
  private now: () => number;
  private ttl: number;
  private maximum: number;
  private retry: number;
  private timeout: number;
  private generation = 0;
  private accessOrder = 0;
  private db?: DatabaseSync;
  private onChange?: (key: string, value: ModelCatalog) => void;
  constructor(
    options: {
      ttlMs?: number;
      maxEntries?: number;
      now?: () => number;
      retryMs?: number;
      timeoutMs?: number;
      db?: DatabaseSync;
      onChange?: (key: string, value: ModelCatalog) => void;
    } = {},
  ) {
    this.now = options.now ?? Date.now;
    this.ttl = options.ttlMs ?? MODEL_CATALOG_TTL_MS;
    this.maximum = Math.max(1, options.maxEntries ?? 64);
    this.retry = options.retryMs ?? MODEL_CATALOG_RETRY_MS;
    this.timeout = options.timeoutMs ?? MODEL_CATALOG_TIMEOUT_MS;
    this.db = options.db;
    this.onChange = options.onChange;
    if (this.db) this.restore();
  }
  private restore() {
    const db = this.db!;
    db.exec(`CREATE TABLE IF NOT EXISTS agent_model_catalogs(
      identity TEXT PRIMARY KEY, catalog_json TEXT NOT NULL, content_version TEXT NOT NULL,
      collected_at INTEGER NOT NULL, last_checked_at INTEGER NOT NULL, changed_at INTEGER NOT NULL,
      invalidated INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
      refresh_error TEXT, access_order INTEGER NOT NULL
    )`);
    // This table is expendable metadata, independent of user conversations.
    db.prepare('DELETE FROM agent_model_catalogs WHERE identity NOT IN (SELECT identity FROM agent_model_catalogs ORDER BY access_order DESC LIMIT ?)').run(this.maximum);
    const rows = db.prepare('SELECT * FROM agent_model_catalogs ORDER BY access_order ASC').all() as unknown as StoredEntry[];
    for (const row of rows) {
      let value: ModelCatalog | undefined;
      try { value = safeCatalog(JSON.parse(row.catalog_json)); } catch {}
      if (!value || !/^[a-f0-9]{64}$/.test(row.identity) || contentVersion(value) !== row.content_version ||
          ![row.collected_at, row.last_checked_at, row.changed_at, row.retry_at, row.access_order].every(Number.isFinite)) {
        db.prepare('DELETE FROM agent_model_catalogs WHERE identity=?').run(row.identity);
        continue;
      }
      this.accessOrder = Math.max(this.accessOrder, row.access_order);
      this.entries.set(row.identity, {
        value, at: Math.min(row.collected_at, this.now()), checkedAt: row.last_checked_at,
        changedAt: row.changed_at, contentVersion: row.content_version,
        invalidated: row.invalidated !== 0, retryAt: row.retry_at,
        ...(row.refresh_error ? { error: errorCode(row.refresh_error) } : {}),
        generation: ++this.generation, accessOrder: row.access_order,
      });
    }
  }
  private persist(identity: string, entry: Entry) {
    if (!this.db) return;
    const { cache: _cache, timings: _timings, ...metadata } = entry.value;
    this.db.prepare(`INSERT INTO agent_model_catalogs
      (identity,catalog_json,content_version,collected_at,last_checked_at,changed_at,invalidated,retry_at,refresh_error,access_order)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(identity) DO UPDATE SET
      catalog_json=excluded.catalog_json,content_version=excluded.content_version,collected_at=excluded.collected_at,
      last_checked_at=excluded.last_checked_at,changed_at=excluded.changed_at,invalidated=excluded.invalidated,
      retry_at=excluded.retry_at,refresh_error=excluded.refresh_error,access_order=excluded.access_order`).run(
      identity, JSON.stringify(metadata), entry.contentVersion, entry.at, entry.checkedAt, entry.changedAt,
      entry.invalidated ? 1 : 0, entry.retryAt, entry.error ?? null, entry.accessOrder,
    );
  }
  private touch(identity: string, entry: Entry) {
    this.entries.delete(identity);
    this.entries.set(identity, entry);
    entry.accessOrder = ++this.accessOrder;
    this.db?.prepare('UPDATE agent_model_catalogs SET access_order=? WHERE identity=?').run(entry.accessOrder, identity);
  }
  private fresh(entry: Entry) { return !entry.invalidated && this.now() - entry.at < this.ttl; }
  seed(key: string, value: ModelCatalog) {
    if (this.abort.signal.aborted) return;
    const safe = safeCatalog(value);
    if (!safe) return;
    const identity = identityFor(key), previous = this.entries.get(identity), now = this.now();
    // checked_at belongs to the actual initializer/collector, not this copy.
    // Clamp clock skew once without extending a persisted snapshot on restart.
    const collectedAt = Date.parse(safe.checked_at);
    if (previous && collectedAt < Date.parse(previous.value.checked_at)) return;
    const at = previous?.value.checked_at === safe.checked_at ? previous.at : Math.min(now, collectedAt);
    const version = contentVersion(safe), changed = previous?.contentVersion !== version;
    const newlyCollected = !previous || at > previous.at;
    const entry: Entry = {
      value: !changed && previous ? { ...safe, models: structuredClone(previous.value.models) } : safe,
      at, checkedAt: now, changedAt: changed ? now : previous!.changedAt,
      contentVersion: version,
      // Re-reading the same old initializer cannot undo a newer invalidation.
      invalidated: !!previous?.invalidated && at <= previous.at,
      retryAt: newlyCollected ? 0 : previous.retryAt,
      ...(!newlyCollected && previous.error ? { error: previous.error } : {}),
      generation: changed || newlyCollected ? ++this.generation : previous!.generation,
      accessOrder: ++this.accessOrder,
    };
    this.entries.delete(identity);
    this.entries.set(identity, entry);
    this.persist(identity, entry);
    while (this.entries.size > this.maximum) {
      const oldest = this.entries.keys().next().value!;
      this.entries.delete(oldest);
      this.db?.prepare('DELETE FROM agent_model_catalogs WHERE identity=?').run(oldest);
    }
    if (changed) this.onChange?.(key, this.view(identity, entry, this.fresh(entry) ? 'hit' : 'stale', false));
  }
  /** Local-only lookup. Never connects, launches a CLI or starts a refresh. */
  peek(key: string): ModelCatalog | undefined {
    if (this.abort.signal.aborted) return undefined;
    const identity = identityFor(key), entry = this.entries.get(identity);
    if (!entry) return undefined;
    this.touch(identity, entry);
    return this.view(identity, entry, this.fresh(entry) ? 'hit' : 'stale', this.pending.has(identity));
  }
  /** Invalidate freshness for this exact identity; keep its last good choices. */
  invalidate(key: string) {
    if (this.abort.signal.aborted) return;
    const identity = identityFor(key), entry = this.entries.get(identity);
    if (!entry) return;
    entry.invalidated = true;
    entry.retryAt = 0;
    entry.generation = ++this.generation;
    this.persist(identity, entry);
  }
  private view(identity: string, entry: Entry, status: 'hit' | 'stale' | 'miss' | 'refreshed', refreshing: boolean): ModelCatalog {
    return {
      ...structuredClone(entry.value),
      cache: {
        status, age_ms: Math.max(0, this.now() - entry.at), refreshing,
        identity, content_version: entry.contentVersion,
        last_checked_at: new Date(entry.checkedAt).toISOString(), changed_at: new Date(entry.changedAt).toISOString(),
        ...(entry.error ? { refresh_error: entry.error } : {}),
      },
    };
  }
  async read(
    key: string,
    loader: Loader,
    options: { refresh?: boolean; timeoutMs?: number } = {},
  ): Promise<ModelCatalog> {
    this.abort.signal.throwIfAborted();
    const identity = identityFor(key), entry = this.entries.get(identity);
    if (entry) this.touch(identity, entry);
    if (!options.refresh && entry) {
      if (this.fresh(entry)) return this.view(identity, entry, 'hit', this.pending.has(identity));
      if (this.now() >= entry.retryAt)
        void this.fetch(key, loader, options.timeoutMs).catch(() => {});
      return this.view(identity, entry, 'stale', this.pending.has(identity));
    }
    return this.fetch(key, loader, options.timeoutMs);
  }
  private failed(identity: string, code: unknown) {
    const old = this.entries.get(identity);
    if (old) {
      old.retryAt = this.now() + this.retry;
      old.error = errorCode(code);
      this.persist(identity, old);
    }
  }
  private fetch(key: string, loader: Loader, timeoutMs = this.timeout): Promise<ModelCatalog> {
    const identity = identityFor(key), active = this.pending.get(identity);
    if (active) return active.then(value => structuredClone(value));
    const previous = this.entries.get(identity), version = previous?.generation;
    const task = withModelCatalogDeadline(loader, Math.min(this.timeout, timeoutMs), this.abort.signal)
      .then(value => {
        this.abort.signal.throwIfAborted();
        // A later Agent initializer or invalidation owns the newer generation.
        if (this.entries.get(identity)?.generation !== version) {
          const newer = this.entries.get(identity);
          if (newer) return this.view(identity, newer, this.fresh(newer) ? 'hit' : 'stale', false);
        }
        if (value.source !== 'unavailable' && !value.reason) {
          this.seed(key, value);
          const saved = this.entries.get(identity);
          if (saved) return this.view(identity, saved,
            this.fresh(saved) ? previous ? 'refreshed' : 'miss' : 'stale', false);
        }
        this.failed(identity, value.reason);
        return structuredClone(value);
      })
      .catch(error => {
        if (!this.abort.signal.aborted) {
          const newer = this.entries.get(identity);
          if (newer && newer.generation !== version)
            return this.view(identity, newer, this.fresh(newer) ? 'hit' : 'stale', false);
          this.failed(identity, error instanceof CrossnodeError ? error.code : 'MODEL_CATALOG_UNAVAILABLE');
        }
        throw error;
      })
      .finally(() => { this.pending.delete(identity); });
    this.pending.set(identity, task);
    return task.then(value => structuredClone(value));
  }
  async close() {
    this.abort.abort();
    await Promise.allSettled([...this.pending.values()]);
    this.entries.clear();
    // The caller owns the database; successful persisted metadata survives.
  }
}
