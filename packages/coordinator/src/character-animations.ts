import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { mkdirSync, lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { z } from 'zod';
import { CrossnodeError, fail, id } from '../../contracts/src/index.ts';
import { markRequestRejected } from '../../contracts/src/request-outcome.ts';
import { canonical, hash } from '../../p0-host/src/hash.ts';
import { animationProcedures } from '../../teams/src/animation-contracts.ts';
import type {
  AnimationBinding,
  AnimationCatalogue,
  AnimationImport,
  AnimationMedia,
  AnimationPack,
} from '../../teams/src/animation-contracts.ts';
import {
  animationMediaMime,
  createAnimationMediaProcessor,
  MAX_ANIMATION_MEDIA_BYTES,
  MAX_ANIMATION_STORAGE_BYTES,
  MAX_ANIMATION_DURATION_MS,
} from './character-media-processor.ts';
import type {
  AnimationMediaProcessor,
  ProcessedAnimationMedia,
} from './character-media-processor.ts';

export type {
  AnimationMediaProcessor,
  AnimationMediaProcessorInput,
  ProcessedAnimationMedia,
} from './character-media-processor.ts';
type ImportParams = z.input<(typeof animationProcedures)['character_media.import']>;
type SaveParams = z.input<(typeof animationProcedures)['character_packs.save']>;
type BindingParams = z.input<(typeof animationProcedures)['character_bindings.set']>;
export interface CharacterAnimationsOptions {
  stateDirectory: string;
  assertProfile: (id: string) => void;
  onChange?: (kind: string, payload: unknown) => void;
  processor?: AnimationMediaProcessor;
  storageLimitBytes?: number;
}
interface LiveImport {
  abort: AbortController;
  bytes: number;
}

/** Appearance data only: this registry never changes Agent profiles, execution, or legacy appearances. */
export class CharacterAnimations {
  readonly db: DatabaseSync;
  readonly stagingDirectory: string;
  private readonly options: CharacterAnimationsOptions;
  private readonly processor: AnimationMediaProcessor;
  private readonly live = new Map<string, LiveImport>();
  private pending: Promise<void> = Promise.resolve();
  private closing = false;

  constructor(db: DatabaseSync, options: CharacterAnimationsOptions) {
    this.db = db;
    this.options = options;
    this.processor = options.processor ?? createAnimationMediaProcessor();
    this.stagingDirectory = path.join(
      path.resolve(options.stateDirectory),
      'character-animation-staging',
    );
    mkdirSync(this.stagingDirectory, { recursive: true, mode: 0o700 });
    if (
      lstatSync(this.stagingDirectory).isSymbolicLink() ||
      !this.samePath(realpathSync(this.stagingDirectory), this.stagingDirectory)
    )
      fail(
        'INVALID_CONFIG',
        'Character animation staging must be a local directory without redirects.',
      );
    db.exec(`
      CREATE TABLE IF NOT EXISTS character_animation_imports(
        id TEXT PRIMARY KEY,request_hash TEXT NOT NULL,record_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS character_animation_media(
        id TEXT PRIMARY KEY,record_json TEXT NOT NULL,content BLOB NOT NULL,poster BLOB NOT NULL,compact BLOB NOT NULL,
        poster_hash TEXT NOT NULL,compact_hash TEXT NOT NULL,compact_mime_type TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS character_animation_pack_heads(id TEXT PRIMARY KEY,revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS character_animation_pack_versions(
        pack_id TEXT NOT NULL,revision INTEGER NOT NULL,record_json TEXT NOT NULL,PRIMARY KEY(pack_id,revision));
      CREATE TABLE IF NOT EXISTS character_animation_pack_media(
        pack_id TEXT NOT NULL,revision INTEGER NOT NULL,media_id TEXT NOT NULL,PRIMARY KEY(pack_id,revision,media_id));
      CREATE INDEX IF NOT EXISTS character_animation_media_references ON character_animation_pack_media(media_id);
      CREATE TABLE IF NOT EXISTS character_animation_bindings(
        scope TEXT NOT NULL,target TEXT NOT NULL,record_json TEXT NOT NULL,PRIMARY KEY(scope,target));
    `);
    for (const row of db.prepare('SELECT id,record_json FROM character_animation_imports').all()) {
      const record = JSON.parse(String(row.record_json)) as AnimationImport;
      if (record.status === 'queued' || record.status === 'processing')
        this.writeImport({
          ...record,
          status: 'failed',
          phase: 'interrupted',
          error: { code: 'INTERRUPTED', message: '导入因应用重启而中断，请重新选择文件导入。' },
        });
    }
    // Only our generated child directories are disposable, including leftovers after a crash.
    for (const entry of readdirSync(this.stagingDirectory, { withFileTypes: true })) {
      if (
        !/^import-[a-f0-9-]{36}$/.test(entry.name) ||
        !entry.isDirectory() ||
        entry.isSymbolicLink()
      )
        continue;
      const target = this.stagingChild(entry.name);
      rmSync(target, { recursive: true, force: true });
    }
  }

  private samePath(left: string, right: string) {
    return process.platform === 'win32'
      ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
      : path.resolve(left) === path.resolve(right);
  }
  private stagingChild(name: string) {
    const target = path.resolve(this.stagingDirectory, name);
    if (
      !/^import-[a-f0-9-]{36}$/.test(name) ||
      !this.samePath(path.dirname(target), this.stagingDirectory)
    )
      fail('INVALID_CONFIG', 'Invalid character staging path.');
    return target;
  }
  private publish(kind: string, payload: unknown) {
    // Notification failures cannot turn a committed mutation into an ambiguous RPC result.
    try {
      this.options.onChange?.(kind, payload);
    } catch {
      /* next catalogue read reconciles */
    }
  }
  private transaction<T>(work: () => T): T {
    const savepoint = 'character_animation_' + randomUUID().replaceAll('-', '');
    try {
      this.db.exec(`SAVEPOINT ${savepoint}`);
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
    try {
      const result = work();
      this.db.exec(`RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      try {
        this.db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
        markRequestRejected(error);
      } catch {
        /* outcome remains unknown if rollback itself failed */
      }
      throw error;
    }
  }
  private available() {
    if (this.closing) fail('BUSY', 'Character animation storage is closing.');
  }
  private media(mediaId: string): AnimationMedia {
    id.parse(mediaId);
    const row = this.db
      .prepare('SELECT record_json FROM character_animation_media WHERE id=?')
      .get(mediaId);
    if (!row) fail('NOT_FOUND', 'Character media was not found.');
    return JSON.parse(String(row.record_json)) as AnimationMedia;
  }
  private storedBytes() {
    return Number(
      this.db
        .prepare(
          'SELECT COALESCE(SUM(length(content)+length(poster)+length(compact)),0) AS bytes FROM character_animation_media',
        )
        .get()!.bytes,
    );
  }
  private checkStorage(additional: number) {
    if (
      this.storedBytes() + additional >
      (this.options.storageLimitBytes ?? MAX_ANIMATION_STORAGE_BYTES)
    )
      fail(
        'MEDIA_STORAGE_LIMIT',
        '角色媒体总量超过本机 512 MiB 限额。归档保留历史文件；请减少导入内容。',
      );
  }
  catalogue(): AnimationCatalogue {
    const packs = this.db
      .prepare('SELECT id FROM character_animation_pack_heads ORDER BY id')
      .all()
      .map((row) => this.getPack(String(row.id)))
      .filter((pack) => !pack.archived_at);
    const bindings = this.db
      .prepare('SELECT record_json FROM character_animation_bindings ORDER BY scope,target')
      .all()
      .map((row) => JSON.parse(String(row.record_json)) as AnimationBinding);
    const versions = new Map(packs.map((pack) => [pack.id + ':' + pack.revision, pack]));
    for (const binding of bindings)
      if (binding.pack_id !== null && binding.pack_revision !== null) {
        const key = binding.pack_id + ':' + binding.pack_revision;
        if (!versions.has(key))
          versions.set(key, this.getPack(binding.pack_id, binding.pack_revision));
      }
    return {
      packs,
      pack_versions: [...versions.values()],
      media: this.db
        .prepare('SELECT record_json FROM character_animation_media ORDER BY id')
        .all()
        .map((row) => JSON.parse(String(row.record_json)) as AnimationMedia)
        .filter((media) => !media.archived_at),
      bindings,
    };
  }

  importMedia(input: ImportParams): AnimationImport {
    let accepted = false;
    try {
      this.available();
      const args = animationProcedures['character_media.import'].parse(input);
      if (
        args.content_base64.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(args.content_base64)
      )
        fail('INVALID_REQUEST', 'Media content must be canonical base64.');
      const bytes = Buffer.from(args.content_base64, 'base64');
      if (bytes.toString('base64') !== args.content_base64)
        fail('INVALID_REQUEST', 'Media content must be canonical base64.');
      if (!bytes.length || bytes.length > MAX_ANIMATION_MEDIA_BYTES)
        fail('MEDIA_SIZE_LIMIT', '每个媒体文件必须在 1 字节到 20 MiB 之间。');
      const requestHash = hash(
        canonical({
          label: args.label,
          filename: args.filename,
          mime_type: args.mime_type,
          content_hash: hash(bytes),
        }),
      );
      const existing = this.db
        .prepare('SELECT request_hash FROM character_animation_imports WHERE id=?')
        .get(args.id);
      if (existing) {
        if (existing.request_hash !== requestHash)
          fail('IDEMPOTENCY_CONFLICT', 'Import ID already identifies a different media request.');
        return this.importStatus(args.id);
      }
      if (this.live.size >= 4) fail('BUSY', '最多可以同时排队导入 4 个文件，请等待当前导入结束。');
      this.checkStorage(
        bytes.length + [...this.live.values()].reduce((sum, item) => sum + item.bytes, 0),
      );
      const now = new Date().toISOString();
      const record: AnimationImport = {
        id: args.id,
        status: 'queued',
        phase: 'queued',
        media: null,
        error: null,
        created_at: now,
        updated_at: now,
      };
      this.transaction(() =>
        this.db
          .prepare('INSERT INTO character_animation_imports VALUES(?,?,?)')
          .run(args.id, requestHash, JSON.stringify(record)),
      );
      accepted = true;
      const live = { abort: new AbortController(), bytes: bytes.length };
      this.live.set(args.id, live);
      const label = args.label,
        mime = args.mime_type;
      this.pending = this.pending
        .then(() => this.processImport(record.id, label, mime, bytes, live))
        .catch(() => {
          /* processImport records failures; keep the serial queue usable */
        });
      this.publish('character_media.import_changed', {
        id: record.id,
        status: record.status,
        phase: record.phase,
      });
      return record;
    } catch (error) {
      if (!accepted) markRequestRejected(error);
      throw error;
    }
  }
  importStatus(importId: string): AnimationImport {
    id.parse(importId);
    const row = this.db
      .prepare('SELECT record_json FROM character_animation_imports WHERE id=?')
      .get(importId);
    if (!row) fail('NOT_FOUND', 'Character media import was not found.');
    return JSON.parse(String(row.record_json)) as AnimationImport;
  }
  private writeImport(record: AnimationImport) {
    record.updated_at = new Date().toISOString();
    this.db
      .prepare('UPDATE character_animation_imports SET record_json=? WHERE id=?')
      .run(JSON.stringify(record), record.id);
  }
  private updateImport(importId: string, patch: Partial<AnimationImport>) {
    const record = { ...this.importStatus(importId), ...patch };
    this.writeImport(record);
    this.publish('character_media.import_changed', {
      id: record.id,
      status: record.status,
      phase: record.phase,
    });
    return record;
  }
  cancelImport(importId: string): AnimationImport {
    const record = this.transaction(() => {
      const current = this.importStatus(importId);
      if (current.status !== 'queued' && current.status !== 'processing') return current;
      const next: AnimationImport = {
        ...current,
        status: 'cancelled',
        phase: 'cancelled',
        error: null,
      };
      this.writeImport(next);
      return next;
    });
    if (record.status === 'cancelled') this.live.get(importId)?.abort.abort();
    this.publish('character_media.import_changed', {
      id: record.id,
      status: record.status,
      phase: record.phase,
    });
    return record;
  }
  private validateResult(result: ProcessedAnimationMedia) {
    for (const [bytes, mime] of [
      [result.content, result.mime_type],
      [result.poster, 'image/png'],
      [result.compact, result.compact_mime_type],
    ] as const)
      if (
        !Buffer.isBuffer(bytes) ||
        !bytes.length ||
        bytes.length > MAX_ANIMATION_MEDIA_BYTES ||
        animationMediaMime(bytes) !== mime
      )
        fail('MEDIA_PROCESSOR_INVALID_OUTPUT', '媒体处理器返回了无效的文件或超过大小限制。');
    if (
      !Number.isInteger(result.width) ||
      !Number.isInteger(result.height) ||
      result.width < 1 ||
      result.height < 1 ||
      result.width > 4096 ||
      result.height > 4096 ||
      (result.animated &&
        (!Number.isInteger(result.duration_ms) ||
          result.duration_ms! < 1 ||
          result.duration_ms! > MAX_ANIMATION_DURATION_MS)) ||
      (!result.animated && result.duration_ms !== null)
    )
      fail('MEDIA_PROCESSOR_INVALID_OUTPUT', '媒体处理器返回了无效的尺寸或时长。');
  }
  private async processImport(
    importId: string,
    label: string,
    mime: ImportParams['mime_type'],
    bytes: Buffer,
    live: LiveImport,
  ) {
    let staging: string | undefined;
    try {
      if (live.abort.signal.aborted) return;
      this.updateImport(importId, { status: 'processing', phase: 'checking' });
      if (animationMediaMime(bytes) !== mime)
        fail('MEDIA_TYPE_MISMATCH', '文件真实格式与声明的媒体类型不一致。');
      staging = this.stagingChild('import-' + randomUUID());
      await fs.mkdir(staging, { mode: 0o700 });
      const result = await this.processor({
        bytes,
        mime_type: mime,
        stagingDirectory: staging,
        signal: live.abort.signal,
        onPhase: (phase) => {
          if (!live.abort.signal.aborted) this.updateImport(importId, { phase });
        },
      });
      live.abort.signal.throwIfAborted();
      this.validateResult(result);
      this.updateImport(importId, { phase: 'storing' });
      live.abort.signal.throwIfAborted();
      const now = new Date().toISOString();
      const record: AnimationMedia = {
        id: importId,
        label,
        hash: hash(result.content),
        mime_type: result.mime_type,
        source_mime_type: mime,
        bytes: result.content.length,
        width: result.width,
        height: result.height,
        duration_ms: result.duration_ms,
        animated: result.animated,
        url: `/api/v1/character-media/${importId}/content`,
        poster_url: `/api/v1/character-media/${importId}/poster`,
        compact_url: `/api/v1/character-media/${importId}/compact`,
        created_at: now,
        archived_at: null,
      };
      this.transaction(() => {
        this.checkStorage(result.content.length + result.poster.length + result.compact.length);
        this.db
          .prepare('INSERT INTO character_animation_media VALUES(?,?,?,?,?,?,?,?)')
          .run(
            importId,
            JSON.stringify(record),
            result.content,
            result.poster,
            result.compact,
            hash(result.poster),
            hash(result.compact),
            result.compact_mime_type,
          );
        this.writeImport({
          ...this.importStatus(importId),
          status: 'succeeded',
          phase: 'complete',
          media: record,
          error: null,
        });
      });
      this.publish('character_media.import_changed', {
        id: importId,
        status: 'succeeded',
        phase: 'complete',
      });
    } catch (error) {
      if (live.abort.signal.aborted) {
        if (this.importStatus(importId).status !== 'cancelled')
          this.updateImport(importId, { status: 'cancelled', phase: 'cancelled', error: null });
      } else {
        const safeError =
          error instanceof CrossnodeError
            ? { code: error.code, message: error.message }
            : {
                code: 'MEDIA_PROCESSING_FAILED',
                message: '媒体导入失败，未保存文件。请检查文件或本机媒体处理器后重试。',
              };
        this.updateImport(importId, { status: 'failed', error: safeError });
      }
    } finally {
      bytes.fill(0);
      if (staging)
        await fs.rm(staging, { recursive: true, force: true }).catch(() => {
          /* recovered on the next start */
        });
      this.live.delete(importId);
    }
  }

  archiveMedia(mediaId: string, expectedHash: string): AnimationMedia {
    const result = this.transaction(() => {
      this.available();
      const args = animationProcedures['character_media.archive'].parse({
        id: mediaId,
        expected_hash: expectedHash,
      });
      const media = this.media(args.id);
      if (media.hash !== args.expected_hash)
        fail('VERSION_CONFLICT', 'Character media hash changed.');
      if (media.archived_at) return media;
      if (
        this.db
          .prepare('SELECT 1 FROM character_animation_pack_media WHERE media_id=? LIMIT 1')
          .get(mediaId)
      )
        fail('MEDIA_IN_USE', '此媒体仍被角色包版本引用；归档会破坏历史版本，因此不能归档。');
      media.archived_at = new Date().toISOString();
      this.db
        .prepare('UPDATE character_animation_media SET record_json=? WHERE id=?')
        .run(JSON.stringify(media), mediaId);
      return media;
    });
    this.publish('character_media.archived', { id: result.id });
    return result;
  }

  getPack(packId: string, revision?: number): AnimationPack {
    animationProcedures['character_packs.get'].parse({
      id: packId,
      ...(revision !== undefined ? { revision } : {}),
    });
    const row =
      revision === undefined
        ? this.db
            .prepare(
              'SELECT v.record_json FROM character_animation_pack_versions v JOIN character_animation_pack_heads h ON h.id=v.pack_id AND h.revision=v.revision WHERE h.id=?',
            )
            .get(packId)
        : this.db
            .prepare(
              'SELECT record_json FROM character_animation_pack_versions WHERE pack_id=? AND revision=?',
            )
            .get(packId, revision);
    if (!row) fail('NOT_FOUND', 'Character pack version was not found.');
    return JSON.parse(String(row.record_json)) as AnimationPack;
  }
  history(packId: string, limit = 20): AnimationPack[] {
    const args = animationProcedures['character_packs.history'].parse({ id: packId, limit });
    this.getPack(packId);
    return this.db
      .prepare(
        'SELECT record_json FROM character_animation_pack_versions WHERE pack_id=? ORDER BY revision DESC LIMIT ?',
      )
      .all(packId, args.limit)
      .map((row) => JSON.parse(String(row.record_json)) as AnimationPack);
  }
  private writePack(pack: AnimationPack) {
    this.db
      .prepare('INSERT INTO character_animation_pack_versions VALUES(?,?,?)')
      .run(pack.id, pack.revision, JSON.stringify(pack));
    this.db
      .prepare(
        'INSERT INTO character_animation_pack_heads VALUES(?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision',
      )
      .run(pack.id, pack.revision);
    const references = new Set(Object.values(pack.slots).flatMap((clip) => clip!.media_ids));
    if (pack.poster_media_id) references.add(pack.poster_media_id);
    for (const mediaId of references)
      this.db
        .prepare('INSERT INTO character_animation_pack_media VALUES(?,?,?)')
        .run(pack.id, pack.revision, mediaId);
  }
  savePack(input: SaveParams): AnimationPack {
    const result = this.transaction(() => {
      this.available();
      const args = animationProcedures['character_packs.save'].parse(input);
      const existing = this.db
        .prepare('SELECT revision FROM character_animation_pack_heads WHERE id=?')
        .get(args.id);
      const previous = existing ? this.getPack(args.id) : null;
      if ((previous?.revision ?? 0) !== args.expected_revision)
        fail('VERSION_CONFLICT', 'Character pack revision changed. Reload before saving.');
      if (previous?.archived_at)
        fail('PACK_ARCHIVED', 'Archived packs cannot be edited; save a new pack instead.');
      const definition = args.definition;
      if (definition.base === 'standalone') {
        if (definition.builtin_provider !== null)
          fail('INVALID_REQUEST', 'Standalone packs cannot declare a built-in character base.');
        definition.poster_media_id ??=
          definition.slots.daily?.media_ids[0] ??
          Object.values(definition.slots)[0]?.media_ids[0] ??
          null;
        if (!definition.poster_media_id)
          fail('INVALID_REQUEST', '完整角色包需要封面或至少一个动画；缺少状态时将显示自己的封面。');
      }
      if (definition.poster_media_id && this.media(definition.poster_media_id).archived_at)
        fail('MEDIA_ARCHIVED', 'Archived media cannot be used by a character pack.');
      for (const clip of Object.values(definition.slots))
        for (const mediaId of clip!.media_ids) {
          const media = this.media(mediaId);
          if (media.archived_at)
            fail('MEDIA_ARCHIVED', 'Archived media cannot be used by a character pack.');
          if (
            media.duration_ms === null
              ? clip!.start_ms !== 0 || clip!.end_ms !== null
              : clip!.start_ms >= media.duration_ms ||
                (clip!.end_ms !== null && clip!.end_ms > media.duration_ms)
          )
            fail(
              'INVALID_REQUEST',
              'Clip start/end must fit every selected media item; still images cannot be trimmed.',
            );
        }
      const now = new Date().toISOString();
      const record: AnimationPack = {
        ...definition,
        id: args.id,
        revision: args.expected_revision + 1,
        created_at: previous?.created_at ?? now,
        updated_at: now,
        archived_at: null,
      };
      this.writePack(record);
      return record;
    });
    this.publish('character_packs.saved', { id: result.id, revision: result.revision });
    return result;
  }
  archivePack(packId: string, expectedRevision: number): AnimationPack {
    const result = this.transaction(() => {
      this.available();
      const args = animationProcedures['character_packs.archive'].parse({
        id: packId,
        expected_revision: expectedRevision,
      });
      const current = this.getPack(args.id);
      if (current.revision !== args.expected_revision)
        fail('VERSION_CONFLICT', 'Character pack revision changed.');
      if (current.archived_at) return current;
      for (const row of this.db
        .prepare('SELECT record_json FROM character_animation_bindings')
        .all()) {
        if ((JSON.parse(String(row.record_json)) as AnimationBinding).pack_id === args.id)
          fail('PACK_IN_USE', '角色包仍被全局、Provider 或 Agent 绑定；请先解除这些绑定。');
      }
      const now = new Date().toISOString();
      const record = {
        ...current,
        revision: current.revision + 1,
        updated_at: now,
        archived_at: now,
      };
      this.writePack(record);
      return record;
    });
    this.publish('character_packs.archived', { id: result.id, revision: result.revision });
    return result;
  }
  setBinding(input: BindingParams): AnimationBinding {
    const result = this.transaction(() => {
      this.available();
      const args = animationProcedures['character_bindings.set'].parse(input);
      if (args.scope === 'global' && args.target !== '*')
        fail('INVALID_REQUEST', 'Global character bindings must target *.');
      if (args.scope === 'provider' && !['codex', 'claude', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok', 'hermes', 'default'].includes(args.target))
        fail('INVALID_REQUEST', 'Unsupported character provider target.');
      if (args.scope === 'profile') {
        id.parse(args.target);
        this.options.assertProfile(args.target);
      }
      if ((args.pack_id === null) !== (args.pack_revision === null))
        fail(
          'INVALID_REQUEST',
          'Pack ID and its pinned revision must both be set or both be null.',
        );
      const previous = this.binding(args.scope, args.target);
      if ((previous?.revision ?? 0) !== args.expected_revision)
        fail('VERSION_CONFLICT', 'Character binding revision changed. Reload before saving.');
      if (args.pack_id !== null) {
        if (
          this.getPack(args.pack_id).archived_at ||
          this.getPack(args.pack_id, args.pack_revision!).archived_at
        )
          fail('PACK_ARCHIVED', 'Archived packs cannot be bound.');
      }
      const record: AnimationBinding = {
        scope: args.scope,
        target: args.target,
        pack_id: args.pack_id,
        pack_revision: args.pack_revision,
        revision: args.expected_revision + 1,
        updated_at: new Date().toISOString(),
      };
      this.db
        .prepare(
          'INSERT INTO character_animation_bindings VALUES(?,?,?) ON CONFLICT(scope,target) DO UPDATE SET record_json=excluded.record_json',
        )
        .run(args.scope, args.target, JSON.stringify(record));
      return record;
    });
    this.publish('character_bindings.changed', {
      scope: result.scope,
      target: result.target,
      revision: result.revision,
    });
    return result;
  }
  private binding(scope: AnimationBinding['scope'], target: string): AnimationBinding | null {
    const row = this.db
      .prepare('SELECT record_json FROM character_animation_bindings WHERE scope=? AND target=?')
      .get(scope, target);
    return row ? (JSON.parse(String(row.record_json)) as AnimationBinding) : null;
  }
  resolve(
    profileId?: string,
    provider?: string,
  ): { binding: AnimationBinding | null; pack: AnimationPack | null } {
    animationProcedures['character_bindings.resolve'].parse({
      ...(profileId === undefined ? {} : { agent_profile_id: profileId }),
      ...(provider === undefined ? {} : { provider }),
    });
    const providerTarget =
      provider && ['codex', 'claude', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok', 'hermes'].includes(provider) ? provider : 'default';
    const candidates = [
      profileId ? this.binding('profile', profileId) : null,
      this.binding('provider', providerTarget),
      this.binding('global', '*'),
    ];
    for (const binding of candidates)
      if (binding?.pack_id && binding.pack_revision !== null)
        return { binding, pack: this.getPack(binding.pack_id, binding.pack_revision) };
    return { binding: null, pack: null };
  }
  readMedia(
    mediaId: string,
    variant: 'content' | 'poster' | 'compact',
  ): { bytes: Buffer; mime_type: string; hash: string } {
    if (!['content', 'poster', 'compact'].includes(variant))
      fail('INVALID_REQUEST', 'Unknown character media variant.');
    const media = this.media(mediaId);
    if (media.archived_at) fail('NOT_FOUND', 'Character media is archived.');
    const row = this.db
      .prepare(
        `SELECT ${variant} AS bytes,poster_hash,compact_hash,compact_mime_type FROM character_animation_media WHERE id=?`,
      )
      .get(mediaId)!;
    const bytes = Buffer.from(row.bytes as Uint8Array),
      digest = variant === 'content' ? media.hash : String(row[variant + '_hash']);
    if (hash(bytes) !== digest)
      fail('MEDIA_INTEGRITY_FAILED', 'Stored character media failed its integrity check.');
    return {
      bytes,
      mime_type:
        variant === 'content'
          ? media.mime_type
          : variant === 'poster'
            ? 'image/png'
            : String(row.compact_mime_type),
      hash: digest,
    };
  }
  async close() {
    this.closing = true;
    for (const importId of this.live.keys()) this.cancelImport(importId);
    await this.pending;
  }
}
