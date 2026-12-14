import { useAgentProfiles } from './lib-catalog-resources.ts';
import { t as agentT, useLocale } from './lib-i18n.ts';
import { agentLabels } from './lib-agent-localization.ts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { animationSlots } from '../../teams/src/animation-slots.ts';
import type { AnimationBinding, AnimationBindingScope, AnimationClip, AnimationImport, AnimationPack, AnimationPackDefinition, AnimationSlot } from '../../teams/src/animation-contracts.ts';
import { intents, mutate, newId, read, toApiError } from './lib-api.ts';
import { bytes, clock } from './lib-format.ts';
import { useResource } from './lib-hooks.ts';
import { providerLabel } from './lib-labels.ts';
import { useStore } from './lib-store.ts';
import type { Profile } from './lib-types.ts';
import { CharacterAnimationPreview } from './ui-avatar.tsx';
import { Button, ErrorNote, Field, Loading, Notice, Pill, useAction } from './ui-kit.tsx';
import { Icon } from './ui-icons.tsx';
import { Select } from './ui-select.tsx';
import './styles-animation-editor.css';

const CHANGED = 'crossnode:animations-changed';
const IMPORT_STORAGE = 'crossnode.animation-imports.v1';
const MAX_FILE = 20 * 1024 * 1024;
const FILE_TYPES = {
  mp4: 'video/mp4', webm: 'video/webm', gif: 'image/gif', webp: 'image/webp',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
} as const;
type MediaMime = (typeof FILE_TYPES)[keyof typeof FILE_TYPES];
const BASIC_SLOTS: AnimationSlot[] = ['daily', 'standby', 'working', 'milestone'];
const SLOT_LABEL: Record<AnimationSlot, string> = agentLabels({
  daily: '日常头像', standby: '待机', working: '工作中', milestone: '里程碑庆祝',
  starting: '正在启动', queued: '排队中', waiting_dependency: '等待协作',
  waiting_approval: '核对执行权限', blocked: '受阻', stale: '状态过期', disconnected: '已断开',
  completed: '已完成', failed: '失败', cancelled: '已取消', unknown: '状态未知', paused: '暂停',
  connecting_node: '准备 SSH 连接', preparing_runtime: '准备运行环境', preparing_bridge: '连接 MCP 工具',
  forking_session: '准备会话分支',
  starting_cli: '启动 CLI', initializing_agent: '初始化 Agent', restoring_session: '恢复会话',
  submitting_message: '提交消息', reusing_runtime: '复用运行环境', waiting_model: '等待模型',
  thinking: '思考', responding: '回复', reading: '读取', searching: '搜索', editing: '编辑',
  running_command: '执行命令', testing: '测试', building: '构建', browsing: '浏览',
  cancelling: '正在取消', finishing: '收尾',
});
const PROVIDERS = ['codex', 'claude', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok', 'hermes', 'default'] as const;
const BUILTIN_PROVIDERS = ['codex', 'claude', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok', 'hermes', 'default'] as const;
const IMPORT_PHASE: Record<string, string> = agentLabels({
  selected: '等待本机处理空位', reading: '读取本机文件', sending: '提交到本机', queued: '等待处理',
  checking: '检查文件', validating: '检查文件', inspecting: '检查媒体信息', probing: '读取媒体信息',
  decoding: '验证解码', normalizing: '转换动画', transcoding: '转换动画', converting: '转换动画',
  poster: '生成静态封面', generating_poster: '生成静态封面', compact: '生成头像素材',
  optimizing: '优化素材', storing: '保存素材', saving: '保存素材', committing: '保存素材',
  succeeded: '导入完成', complete: '导入完成', completed: '导入完成', failed: '导入失败', cancelled: '已取消', interrupted: '处理已中断',
  cancelling: '正在取消', uncertain: '核对本机处理状态',
});

function changed() { window.dispatchEvent(new Event(CHANGED)); }
function providerTarget(provider?: string) { return provider && ['codex', 'claude', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok', 'hermes'].includes(provider) ? provider : 'default'; }
function providerName(provider: string) { return provider === 'default' ? agentT('其他 CLI', 'Other CLI') : providerLabel[provider] ?? provider; }
function cloneDefinition(pack: AnimationPackDefinition): AnimationPackDefinition {
  return { name: pack.name, base: pack.base, builtin_provider: pack.builtin_provider, poster_media_id: pack.poster_media_id, slots: structuredClone(pack.slots) };
}
function defaultClip(slot: AnimationSlot): AnimationClip {
  return { media_ids: [], loop: slot !== 'milestone', fit: 'contain', position_x: 50, position_y: 50, start_ms: 0, end_ms: null, speed: 1 };
}
interface PackDraft {
  id: string;
  expectedRevision: number;
  definition: AnimationPackDefinition;
  snapshot: string;
  restoringRevision?: number;
}
function freshDraft(): PackDraft {
  const definition: AnimationPackDefinition = { name: '', base: 'standalone', builtin_provider: null, poster_media_id: null, slots: {} };
  return { id: newId('animation'), expectedRevision: 0, definition, snapshot: JSON.stringify(definition) };
}
function draftFrom(pack: AnimationPack): PackDraft {
  const definition = cloneDefinition(pack);
  return { id: pack.id, expectedRevision: pack.revision, definition, snapshot: JSON.stringify(definition) };
}
function scopeName(binding: AnimationBindingScope, profiles: readonly Profile[]) {
  return binding.scope === 'global' ? agentT('全局', 'Global') : binding.scope === 'provider'
    ? providerName(binding.target) + agentT(' 类型', ' type')
    : profiles.find(profile => profile.id === binding.target)?.name ?? binding.target;
}
function bindingFor(bindings: readonly AnimationBinding[], scope: AnimationBindingScope, provider?: string) {
  const active = (kind: AnimationBindingScope['scope'], target: string) => bindings.find(binding => binding.scope === kind && binding.target === target && binding.pack_id !== null);
  return active(scope.scope, scope.target)
    ?? (scope.scope === 'profile' ? active('provider', providerTarget(provider)) : undefined)
    ?? (scope.scope !== 'global' ? active('global', '*') : undefined);
}

type ImportRow = {
  id: string;
  label: string;
  status: AnimationImport['status'] | 'selected' | 'reading' | 'sending' | 'uncertain';
  phase: string;
  error?: string;
  cancelRequested?: boolean;
};
const pendingImport = (row: ImportRow) => ['queued', 'processing', 'sending', 'uncertain'].includes(row.status);
const finishedImport = (row: ImportRow) => ['succeeded', 'failed', 'cancelled'].includes(row.status);
function loadImports(): ImportRow[] {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(IMPORT_STORAGE) ?? '[]');
    if (!Array.isArray(stored)) return [];
    return stored.filter((item): item is ImportRow => item && typeof item.id === 'string' && typeof item.label === 'string' && typeof item.status === 'string')
      .map((row): ImportRow => ['selected', 'reading'].includes(row.status)
        ? { ...row, status: 'cancelled', phase: 'cancelled', error: agentT('文件读取已中断，请重新选择文件。', 'File reading was interrupted. Select the file again.') }
        : row.status === 'sending' ? { ...row, status: 'uncertain', phase: 'uncertain', cancelRequested: false } : { ...row, cancelRequested: false });
  } catch { return []; }
}
function useMediaImports() {
  useLocale();
  const [rows, setRows] = useState<ImportRow[]>(loadImports);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const mounted = useRef(true);
  const readers = useRef(new Map<string, FileReader>());
  const cancelled = useRef(new Set<string>());
  const queue = useRef<Array<{ row: ImportRow; file: File; mime: MediaMime }>>([]);
  const uploading = useRef(false);
  const pump = useRef<() => void>(() => {});
  const patch = useCallback((id: string, patch: Partial<ImportRow>) => {
    if (!mounted.current) return;
    rowsRef.current = rowsRef.current.map(row => row.id === id ? { ...row, ...patch } : row);
    setRows(rowsRef.current);
  }, []);
  const receive = useCallback((result: AnimationImport) => {
    patch(result.id, { status: result.status, phase: result.phase, error: result.error ? `${result.error.code} · ${result.error.message}` : undefined });
    if (result.status === 'succeeded') changed();
  }, [patch]);
  useEffect(() => {
    mounted.current = true;
    const readerMap = readers.current;
    return () => {
      mounted.current = false;
      readerMap.forEach(reader => reader.abort());
      queue.current = [];
    };
  }, []);
  useEffect(() => {
    try { sessionStorage.setItem(IMPORT_STORAGE, JSON.stringify([...rows.filter(row => !finishedImport(row)), ...rows.filter(finishedImport).slice(-20)])); } catch { /* optional recovery */ }
  }, [rows]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const active = rowsRef.current.filter(row => pendingImport(row) && row.status !== 'sending');
      await Promise.all(active.map(async row => {
        try { receive(await read('character_media.import_status', { id: row.id }, controller.signal)); }
        catch (error) {
          if (controller.signal.aborted) return;
          const failure = toApiError(error);
          patch(row.id, { error: agentT('状态暂未确认：{0}；将继续核对。', 'Status unconfirmed: {0}; checking will continue.', { '0': failure.message }) });
        }
      }));
      if (!controller.signal.aborted) {
        pump.current();
        timer = setTimeout(() => void poll(), 1500);
      }
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [patch, receive]);

  const drain = async () => {
    if (uploading.current) return;
    uploading.current = true;
    try {
      while (queue.current.length && mounted.current && rowsRef.current.filter(pendingImport).length < 3) {
        const item = queue.current.shift()!;
        if (cancelled.current.has(item.row.id)) continue;
        patch(item.row.id, { status: 'reading', phase: 'reading' });
        try {
          const content = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            readers.current.set(item.row.id, reader);
            reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
            reader.onerror = () => reject(new Error(agentT('无法读取本机文件。', 'Cannot read the local file.')));
            reader.onabort = () => reject(new DOMException(agentT('文件读取已取消。', 'File reading cancelled.'), 'AbortError'));
            reader.readAsDataURL(item.file);
          });
          readers.current.delete(item.row.id);
          if (!mounted.current || cancelled.current.has(item.row.id)) continue;
          patch(item.row.id, { status: 'sending', phase: 'sending' });
          const result = await mutate('character_media.import', {
            id: item.row.id, label: item.row.label, filename: item.file.name,
            mime_type: item.mime, content_base64: content,
          }, agentT('导入角色素材 ', 'Import character media ') + item.row.label);
          receive(result);
          if (cancelled.current.has(item.row.id) && !['succeeded', 'failed', 'cancelled'].includes(result.status)) {
            try { receive(await mutate('character_media.import_cancel', { id: item.row.id }, agentT('取消素材导入', 'Cancel media import'))); }
            catch (error) { patch(item.row.id, { cancelRequested: false, error: agentT('取消暂未确认：', 'Cancellation unconfirmed: ') + toApiError(error).message }); }
          }
        } catch (error) {
          readers.current.delete(item.row.id);
          const failure = toApiError(error);
          if (failure.code === 'ABORTED') patch(item.row.id, { status: 'cancelled', phase: 'cancelled' });
          else patch(item.row.id, {
            status: failure.uncertain ? 'uncertain' : 'failed',
            phase: failure.uncertain ? 'uncertain' : 'failed', error: `${failure.code} · ${failure.message}`,
          });
        }
      }
    } finally { uploading.current = false; }
  };
  pump.current = () => void drain();
  const add = (files: FileList | readonly File[]) => {
    const additions = Array.from(files).map(file => {
      const mime = Object.values(FILE_TYPES).includes(file.type as MediaMime)
        ? file.type as MediaMime : FILE_TYPES[file.name.split('.').pop()?.toLowerCase() as keyof typeof FILE_TYPES];
      const error = !mime ? agentT('请选择 MP4、WebM、GIF、WebP、PNG 或 JPEG 文件。', 'Choose an MP4, WebM, GIF, WebP, PNG or JPEG file.')
        : file.size > MAX_FILE ? agentT('超过单个文件 20 MiB 的上限。', 'Exceeds the 20 MiB per-file limit.') : !file.size ? agentT('文件为空。', 'The file is empty.') : undefined;
      const row: ImportRow = { id: newId('import'), label: file.name.slice(0, 100), status: error ? 'failed' : 'selected', phase: error ? 'failed' : 'selected', error };
      if (!error) queue.current.push({ row, file, mime });
      return row;
    });
    rowsRef.current = [...rowsRef.current, ...additions];
    setRows(rowsRef.current);
    void drain();
  };
  const cancel = async (row: ImportRow) => {
    cancelled.current.add(row.id);
    if (['selected', 'reading'].includes(row.status)) {
      readers.current.get(row.id)?.abort();
      patch(row.id, { status: 'cancelled', phase: 'cancelled' });
      return;
    }
    patch(row.id, { cancelRequested: true, phase: 'cancelling' });
    if (row.status === 'sending') return;
    try { receive(await mutate('character_media.import_cancel', { id: row.id }, agentT('取消素材导入 ', 'Cancel media import ') + row.label)); }
    catch (error) { patch(row.id, { cancelRequested: false, error: toApiError(error).message }); }
  };
  return {
    rows,
    add,
    cancel,
    clearFinished: () => {
      rowsRef.current = rowsRef.current.filter(row => !finishedImport(row));
      setRows(rowsRef.current);
    },
  };
}

export function AnimationSettings() {
  useLocale();
  return (
    <section className="animation-settings-wrap" aria-labelledby="animation-settings-title">
      <div className="animation-settings-intro">
        <div>
          <h2 className="sr" id="animation-settings-title">{agentT('角色与动画', 'Characters & animations')}</h2>
          <p>{agentT('导入本机图片或短视频素材，为全局、特定 Agent 引擎或单个成员定制状态形象。', 'Import local images or short clips to customize state avatars globally, by Agent type, or per member.')}</p>
        </div>
        <span className="animation-local">
          <Icon name="shield" size={14} />
          {agentT('仅保存在本机', 'Stored locally only')}
        </span>
      </div>
      <AnimationEditor />
    </section>
  );
}

export function AnimationEditor({ profile, onApplied }: { profile?: Profile; onApplied?: () => void }) {
  useLocale();
  const catalogue = useResource('character-animation-catalogue', signal => read('character_animations.catalogue', {}, signal));
  const profiles = useAgentProfiles(false);
  const [draft, setDraft] = useState<PackDraft>(freshDraft);
  const [scope, setScope] = useState<AnimationBindingScope['scope']>(profile ? 'profile' : 'global');
  const [provider, setProvider] = useState(profile ? providerTarget(profile.provider) : 'codex');
  const [profileId, setProfileId] = useState(profile?.id ?? '');
  const [slot, setSlot] = useState<AnimationSlot>('daily');
  const [previewId, setPreviewId] = useState('');
  const [playing, setPlaying] = useState(false);
  const [replayKey, setReplayKey] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [search, setSearch] = useState('');
  const initialised = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const action = useAction();
  const imports = useMediaImports();
  const savedIntents = useStore(intents);
  const allProfiles = useMemo(() => {
    const values = profiles.data ?? [];
    return profile && !values.some(item => item.id === profile.id) ? [profile, ...values] : values;
  }, [profiles.data, profile]);
  const target: AnimationBindingScope = { scope, target: scope === 'global' ? '*' : scope === 'provider' ? provider : profileId };
  const selectedProfile = allProfiles.find(item => item.id === profileId);
  const targetProvider = scope === 'provider' ? provider : selectedProfile?.provider;
  const bindings = catalogue.data?.bindings ?? [];
  const direct = bindings.find(binding => binding.scope === target.scope && binding.target === target.target);
  const effective = bindingFor(bindings, target, targetProvider);
  const packs = catalogue.data?.packs ?? [];
  const activePacks = packs.filter(pack => !pack.archived_at);
  const selectedHead = packs.find(pack => pack.id === draft.id);
  const allVersions = [...packs, ...(catalogue.data?.pack_versions ?? [])];
  const effectivePack = allVersions.find(pack => pack.id === effective?.pack_id && pack.revision === effective.pack_revision);
  const media = catalogue.data?.media ?? [];
  const activeMedia = media.filter(item => !item.archived_at);
  const clip = draft.definition.slots[slot] ?? defaultClip(slot);
  const dirty = JSON.stringify(draft.definition) !== draft.snapshot || !!draft.restoringRevision;
  const outdated = !!selectedHead && selectedHead.revision !== draft.expectedRevision;
  const users = bindings.filter(binding => binding.pack_id === draft.id);
  const pendingSave = savedIntents.some(intent => intent.method === 'character_packs.save' && (intent.params as { id?: string }).id === draft.id);
  const pendingBinding = savedIntents.some(intent => intent.method === 'character_bindings.set' && (intent.params as AnimationBindingScope).scope === scope && (intent.params as AnimationBindingScope).target === target.target);
  const history = useResource(draft.expectedRevision ? 'animation-history:' + draft.id + ':' + draft.expectedRevision : null,
    signal => read('character_packs.history', { id: draft.id, limit: 20 }, signal));
  const preview = useMemo(() => {
    const current = draft.definition.slots[slot];
    if (!current?.media_ids.length) return draft.definition;
    const selected = current.media_ids.includes(previewId) ? previewId : current.media_ids[0];
    return { ...draft.definition, slots: { ...draft.definition.slots, [slot]: { ...current, media_ids: [selected] } } };
  }, [draft.definition, slot, previewId]);

  const reloadCatalogue = catalogue.reload;
  useEffect(() => {
    const refresh = () => reloadCatalogue();
    window.addEventListener(CHANGED, refresh);
    return () => window.removeEventListener(CHANGED, refresh);
  }, [reloadCatalogue]);
  useEffect(() => {
    if (!catalogue.data || initialised.current) return;
    initialised.current = true;
    const bound = bindingFor(catalogue.data.bindings,
      profile ? { scope: 'profile', target: profile.id } : { scope: 'global', target: '*' }, profile?.provider);
    const pack = catalogue.data.packs.find(item => item.id === bound?.pack_id && !item.archived_at);
    if (pack) setDraft(draftFrom(pack));
  }, [catalogue.data, profile]);
  useEffect(() => {
    if (!profileId && allProfiles.length) setProfileId(allProfiles[0].id);
  }, [allProfiles, profileId]);
  useEffect(() => { setPlaying(false); setPreviewId(''); }, [draft.id, slot]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const edit = (patch: Partial<AnimationPackDefinition>) => setDraft(current => ({ ...current, definition: { ...current.definition, ...patch } }));
  const editClip = (patch: Partial<AnimationClip>) => setDraft(current => ({ ...current, definition: {
    ...current.definition,
    poster_media_id: current.definition.poster_media_id ?? (current.definition.base === 'standalone' ? patch.media_ids?.[0] ?? null : null),
    slots: { ...current.definition.slots, [slot]: { ...(current.definition.slots[slot] ?? defaultClip(slot)), ...patch } },
  } }));
  const removeClip = () => setDraft(current => {
    const slots = { ...current.definition.slots };
    delete slots[slot];
    return { ...current, definition: { ...current.definition, slots } };
  });
  const choosePack = (id: string) => {
    const next = activePacks.find(pack => pack.id === id);
    setDraft(next ? draftFrom(next) : freshDraft());
    action.clear();
    setPlaying(false);
  };
  const duplicate = () => {
    const definition = { ...cloneDefinition(draft.definition), name: (draft.definition.name || agentT('我的角色', 'My character')).slice(0, 95) + agentT(' 副本', ' Copy') };
    setDraft({ ...freshDraft(), definition });
    action.clear();
  };
  const problems: string[] = [];
  if (!draft.definition.name.trim()) problems.push(agentT('为动画包取一个名字。', 'Name this animation set.'));
  if (draft.definition.name.trim().length > 100) problems.push(agentT('动画包名称最多 100 字。', 'Animation set names may contain up to 100 characters.'));
  if (draft.definition.base === 'standalone' && !draft.definition.poster_media_id) problems.push(agentT('选择静态封面，未配置的状态将显示这张封面。', 'Choose a poster for states without an animation.'));
  for (const [key, item] of Object.entries(draft.definition.slots)) {
    if (!item) continue;
    if (!item.media_ids.length || item.media_ids.length > 8) problems.push(agentT('{0}需要选择 1–8 个素材。', 'Choose 1–8 media items for {0}.', { '0': SLOT_LABEL[key as AnimationSlot] }));
    if (item.end_ms !== null && item.end_ms <= item.start_ms) problems.push(agentT('{0}的结束时间必须晚于开始时间。', 'The end time for {0} must be after its start time.', { '0': SLOT_LABEL[key as AnimationSlot] }));
    for (const id of item.media_ids) {
      const source = media.find(value => value.id === id);
      if (!source || source.archived_at) problems.push(agentT('{0}引用了不可用素材，请重新选择。', '{0} references unavailable media. Choose again.', { '0': SLOT_LABEL[key as AnimationSlot] }));
      else if (source.duration_ms !== null && item.start_ms >= source.duration_ms) problems.push(agentT('{0}的开始时间超出了「{1}」的时长。', 'The start time for {0} exceeds the duration of “{1}”.', { '0': SLOT_LABEL[key as AnimationSlot], '1': source.label }));
      else if (source.duration_ms !== null && item.end_ms !== null && item.end_ms > source.duration_ms) problems.push(agentT('{0}的结束时间超出了「{1}」的时长。', 'The end time for {0} exceeds the duration of “{1}”.', { '0': SLOT_LABEL[key as AnimationSlot], '1': source.label }));
    }
  }
  if (draft.definition.poster_media_id && !activeMedia.some(item => item.id === draft.definition.poster_media_id)) problems.push(agentT('封面素材不可用，请重新选择。', 'Poster media unavailable. Choose another.'));
  const save = () => void action.run('save', () => mutate('character_packs.save', {
    id: draft.id, expected_revision: draft.expectedRevision,
    definition: { ...draft.definition, name: draft.definition.name.trim() },
  }, agentT('保存动画包 ', 'Save animation set ') + draft.definition.name), agentT('动画包已保存', 'Animation set saved')).then(result => {
    if (!result) return;
    setDraft(draftFrom(result));
    changed();
    history.reload();
  });
  const apply = (clear = false) => void action.run(clear ? 'clear' : 'apply', () => mutate('character_bindings.set', {
    ...target, expected_revision: direct?.revision ?? 0,
    pack_id: clear ? null : draft.id, pack_revision: clear ? null : draft.expectedRevision,
  }, (clear ? agentT('恢复继承：', 'Restore inheritance: ') : agentT('应用动画：', 'Apply animation: ')) + scopeName(target, allProfiles)), clear ? agentT('已恢复继承', 'Inheritance restored') : agentT('动画已应用', 'Animation applied')).then(result => {
    if (!result) return;
    changed();
    onApplied?.();
  });
  const archivePack = () => void action.run('archive', () => mutate('character_packs.archive', {
    id: draft.id, expected_revision: draft.expectedRevision,
  }, agentT('归档动画包 ', 'Archive animation set ') + draft.definition.name), agentT('动画包已归档', 'Animation set archived')).then(result => {
    if (!result) return;
    setDraft(freshDraft());
    changed();
  });
  const restore = (record: AnimationPack) => {
    setDraft({ ...draftFrom(record), expectedRevision: selectedHead?.revision ?? draft.expectedRevision, restoringRevision: record.revision });
    setPlaying(false);
  };

  if (!catalogue.data) return catalogue.error ? <ErrorNote error={catalogue.error} onRetry={catalogue.reload} /> : <Loading label={agentT('读取动画库', 'Load animation library')} />;

  const extraConfiguredCount = animationSlots.filter(key => !BASIC_SLOTS.includes(key) && draft.definition.slots[key]).length;
  const filteredMedia = activeMedia.filter(item => !search || item.label.toLowerCase().includes(search.toLowerCase()));

  return (
    <div className="animation-editor">
      <ErrorNote error={catalogue.error} onRetry={catalogue.reload} />

      {/* Card 1: Target Scope & Active Character */}
      <section className="anim-card animation-binding" aria-label={agentT('应用范围', 'Apply to')}>
        <div className="anim-binding-top">
          <div className="animation-binding-fields">
            <Field label={agentT('应用范围', 'Apply to')}>
              <Select className="select" value={scope} disabled={!!action.busy} onChange={event => { setScope(event.target.value as AnimationBindingScope['scope']); action.clear(); }}>
                <option value="global">{agentT('全局默认', 'Global default')}</option>
                <option value="provider">{agentT('Agent 类型', 'Agent type')}</option>
                <option value="profile">{agentT('单个成员', 'Single member')}</option>
              </Select>
            </Field>
            {scope === 'provider' && (
              <Field label={agentT('Agent 类型', 'Agent type')}>
                <Select className="select" value={provider} disabled={!!action.busy} onChange={event => setProvider(event.target.value)}>
                  {PROVIDERS.map(value => <option key={value} value={value}>{providerName(value)}</option>)}
                </Select>
              </Field>
            )}
            {scope === 'profile' && (
              <Field label={agentT('成员', 'Member')}>
                <Select className="select" value={profileId} disabled={!!action.busy} onChange={event => setProfileId(event.target.value)}>
                  {!allProfiles.length && <option value="">{agentT('还没有成员档案', 'No member profiles yet')}</option>}
                  {allProfiles.map(item => <option key={item.id} value={item.id}>{item.name} · {providerLabel[item.provider] ?? item.provider}</option>)}
                </Select>
              </Field>
            )}
          </div>
          <div className="animation-current">
            <span className="animation-current-badge" aria-hidden="true"><Icon name="agents" size={16} /></span>
            <div className="animation-current-copy">
              <b>{effectivePack ? `${effectivePack.name} · r${effectivePack.revision}` : effective ? agentT('当前版本暂不可用', 'This version is unavailable') : agentT('内置角色', 'Built-in character')}</b>
              <span>{effective ? `${effective.scope === scope && effective.target === target.target ? agentT('已应用于 ', 'Applied to ') : agentT('继承自 ', 'Inherited from ')}${scopeName(effective, allProfiles)}` : agentT('按 Agent 类型自动显示默认形象', 'Displays the default character per Agent type')}</span>
            </div>
            <Button small variant="quiet" icon="undo" disabled={!direct?.pack_id || !!action.busy || pendingBinding} busy={action.busy === 'clear'} onClick={() => apply(true)}>
              {scope === 'global' ? agentT('恢复内置', 'Restore built-in') : agentT('恢复继承', 'Restore inheritance')}
            </Button>
          </div>
        </div>
        {profiles.error && scope === 'profile' && <div className="anim-card-inline-err"><ErrorNote error={profiles.error} onRetry={profiles.reload} /></div>}
      </section>

      {/* Card 2: Animation Pack Studio */}
      <div className="anim-card anim-studio-card">
        <fieldset className="animation-editing-fields" disabled={!!action.busy}>
          <legend className="sr">{agentT('动画包草稿', 'Animation set draft')}</legend>

          <div className="animation-pack-toolbar">
            <div className="anim-pack-title">
              <h3>{agentT('动画包编辑', 'Animation set studio')}</h3>
            </div>
            <div className="anim-pack-controls">
              <Field label={agentT('动画包', 'Animation set')}>
                <Select className="select" value={draft.expectedRevision ? draft.id : ''} onChange={event => choosePack(event.target.value)} disabled={!!action.busy}>
                  <option value="">{agentT('新建动画包', 'New animation set')}</option>
                  {activePacks.map(pack => <option key={pack.id} value={pack.id}>{pack.name} · r{pack.revision}</option>)}
                </Select>
              </Field>
              <Button small variant="quiet" icon="plus" disabled={!!action.busy} onClick={() => choosePack('')}>{agentT('新建', 'New')}</Button>
              <Button small variant="quiet" icon="copy" disabled={!!action.busy} onClick={duplicate}>{agentT('另存副本', 'Save a copy')}</Button>
            </div>
          </div>

          <div className="animation-definition-fields" data-builtin={draft.definition.base === 'builtin' ? '1' : '0'}>
            <Field label={agentT('动画包名称', 'Animation set name')}>
              <input className="input" placeholder={agentT('例如：我的小猫', 'For example: My kitten')} maxLength={100} value={draft.definition.name} onChange={event => edit({ name: event.target.value })} />
            </Field>
            <Field label={agentT('替换方式', 'Replacement mode')}>
              <Select className="select" value={draft.definition.base} onChange={event => edit({ base: event.target.value as 'standalone' | 'builtin', builtin_provider: event.target.value === 'builtin' ? draft.definition.builtin_provider ?? 'codex' : null })}>
                <option value="standalone">{agentT('整套自定义角色', 'Fully custom character')}</option>
                <option value="builtin">{agentT('覆盖内置角色的部分状态', 'Override selected built-in states')}</option>
              </Select>
            </Field>
            {draft.definition.base === 'builtin' && (
              <Field label={agentT('内置角色', 'Built-in character')}>
                <Select className="select" value={draft.definition.builtin_provider ?? 'codex'} onChange={event => edit({ builtin_provider: event.target.value as AnimationPackDefinition['builtin_provider'] })}>
                  {BUILTIN_PROVIDERS.map(value => <option key={value} value={value}>{value === 'default' ? agentT('默认小人', 'Default character') : providerLabel[value]}</option>)}
                </Select>
              </Field>
            )}
            <Field label={agentT('静态封面', 'Poster')} hint={draft.definition.base === 'standalone' ? agentT('未配置状态使用此封面', 'Used for unconfigured states') : agentT('可选；缺少动画时沿用内置角色', 'Optional; falls back to built-in')}>
              <Select className="select" value={draft.definition.poster_media_id ?? ''} onChange={event => edit({ poster_media_id: event.target.value || null })}>
                <option value="">{agentT('选择封面素材', 'Choose poster media')}</option>
                {activeMedia.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
              </Select>
            </Field>
          </div>

          <div className="animation-workspace">
            <section className="animation-preview-panel" aria-label={agentT('角色预览', 'Character preview')}>
              <div className="animation-preview-title">
                <b>{SLOT_LABEL[slot]}</b>
                <Pill tone="muted">{agentT('静音预览', 'Muted preview')}</Pill>
              </div>
              <div className="animation-large-preview">
                <CharacterAnimationPreview pack={preview} media={media} slot={slot} size={156} playing={playing} replayKey={replayKey} label={`${draft.definition.name || agentT('角色', 'Character')} · ${SLOT_LABEL[slot]}`} />
              </div>
              <div className="animation-small-preview">
                <CharacterAnimationPreview pack={preview} media={media} slot={slot} size={40} playing={playing} replayKey={replayKey} label={agentT('40 像素头像预览', '40-pixel avatar preview')} />
                <span className="animation-small-meta">
                  {agentT('列表头像', 'List avatar')}
                  <b>40 px</b>
                </span>
                <Button small variant="quiet" icon={playing ? 'pause' : 'play'} onClick={() => { setPlaying(value => !value); setReplayKey(value => value + 1); }}>
                  {playing ? agentT('暂停', 'Pause') : agentT('播放', 'Play')}
                </Button>
                {playing && (
                  <Button small variant="quiet" icon="refresh" iconOnly onClick={() => setReplayKey(value => value + 1)}>
                    {agentT('重新播放', 'Replay')}
                  </Button>
                )}
              </div>
              {clip.media_ids.length > 1 && (
                <Field label={agentT('预览片段', 'Preview clip')}>
                  <Select className="select" value={clip.media_ids.includes(previewId) ? previewId : clip.media_ids[0]} onChange={event => { setPreviewId(event.target.value); setReplayKey(value => value + 1); }}>
                    {clip.media_ids.map((id, index) => <option key={id} value={id}>{index + 1}. {media.find(item => item.id === id)?.label ?? agentT('素材不可用', 'Media unavailable')}</option>)}
                  </Select>
                </Field>
              )}
              <p className="animation-hint">
                {draft.definition.slots[slot]
                  ? agentT('{0} 个素材{1}', '{0} media items{1}', { '0': clip.media_ids.length, '1': clip.media_ids.length > 1 ? agentT('，每次进入状态选择一段', '; one clip is chosen each time the state starts') : '' })
                  : draft.definition.base === 'builtin'
                    ? agentT('此状态沿用内置角色', 'This state uses the built-in character')
                    : agentT('此状态显示静态封面', 'This state shows the poster')}
              </p>
            </section>

            <section className="animation-slot-panel" aria-label={agentT('状态动画编辑', 'State animation editor')}>
              <div className="animation-slot-tabs" aria-label={agentT('常用动画状态', 'Common animation states')}>
                {BASIC_SLOTS.map(key => (
                  <button type="button" key={key} aria-pressed={slot === key} onClick={() => setSlot(key)}>
                    <span>{SLOT_LABEL[key]}</span>
                    <i data-filled={!!draft.definition.slots[key]} aria-label={draft.definition.slots[key] ? agentT('已配置', 'Configured') : agentT('未配置', 'Not configured')} />
                  </button>
                ))}
              </div>

              <details className="animation-more-slots">
                <summary>
                  {agentT('更多细分状态', 'More states')}
                  <span>{extraConfiguredCount}{agentT(' 项已配置', ' configured')}</span>
                </summary>
                <div className="animation-extra-slots">
                  {animationSlots.filter(key => !BASIC_SLOTS.includes(key)).map(key => (
                    <button type="button" key={key} aria-pressed={slot === key} data-filled={!!draft.definition.slots[key]} onClick={() => setSlot(key)}>
                      {SLOT_LABEL[key]}
                    </button>
                  ))}
                </div>
              </details>

              <div className="animation-slot-head">
                <h3 className="h3">{SLOT_LABEL[slot]}</h3>
                <span>{clip.media_ids.length}{agentT(' / 8 个素材', ' / 8 media items')}</span>
                <Button small variant="quiet" disabled={!draft.definition.slots[slot]} onClick={removeClip}>
                  {draft.definition.base === 'builtin' ? agentT('恢复内置', 'Restore built-in') : agentT('使用封面', 'Use poster')}
                </Button>
                <Button small variant="quiet" icon="plus" onClick={() => fileInput.current?.click()}>
                  {agentT('导入素材', 'Import media')}
                </Button>
              </div>

              {activeMedia.length > 0 && (
                <input
                  className="input animation-media-search"
                  type="search"
                  aria-label={agentT('搜索素材', 'Search media')}
                  placeholder={agentT('搜索已导入的素材…', 'Search imported media…')}
                  value={search}
                  onChange={event => setSearch(event.target.value)}
                />
              )}

              <div
                className="animation-media-options"
                data-dragging={dragging}
                role="group"
                aria-label={agentT('{0}的素材，可多选', 'Media for {0}; multiple selections allowed', { '0': SLOT_LABEL[slot] })}
                onDragOver={event => { event.preventDefault(); setDragging(true); }}
                onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
                onDrop={event => { event.preventDefault(); setDragging(false); imports.add(event.dataTransfer.files); }}
              >
                {filteredMedia.map(item => {
                  const selected = clip.media_ids.includes(item.id);
                  return (
                    <label className="animation-media-option" key={item.id} data-selected={selected}>
                      <input
                        type="checkbox"
                        checked={selected}
                        disabled={!selected && clip.media_ids.length >= 8}
                        onChange={event => {
                          const ids = event.target.checked ? [...clip.media_ids, item.id] : clip.media_ids.filter(id => id !== item.id);
                          if (!ids.length) removeClip(); else editClip({ media_ids: ids });
                        }}
                      />
                      <img src={item.poster_url} alt="" loading="lazy" />
                      <span>
                        <b>{item.label}</b>
                        <small>{item.width} × {item.height} · {item.duration_ms === null ? agentT('静态图片', 'Still image') : (item.duration_ms / 1000).toFixed(1) + agentT(' 秒', 's')}</small>
                      </span>
                    </label>
                  );
                })}
                {!activeMedia.length && (
                  <div className="animation-media-empty">
                    <span className="animation-import-symbol" aria-hidden="true"><Icon name="plus" size={18} /></span>
                    <b>{agentT('添加第一份角色素材', 'Add your first character media')}</b>
                    <span>{agentT('拖入图片或短视频，或点击选择文件（MP4 / WebM / GIF / WebP / PNG / JPEG ≤ 20 MiB）', 'Drop images or short clips here, or choose files (MP4 / WebM / GIF / WebP / PNG / JPEG ≤ 20 MiB)')}</span>
                    <Button small onClick={() => fileInput.current?.click()}>{agentT('选择文件', 'Choose files')}</Button>
                  </div>
                )}
                {!!activeMedia.length && !filteredMedia.length && (
                  <p className="animation-hint">{agentT('没有匹配的素材。', 'No matching media.')}</p>
                )}
              </div>

              <input
                ref={fileInput}
                type="file"
                className="sr"
                tabIndex={-1}
                multiple
                accept="video/mp4,video/webm,image/gif,image/webp,image/png,image/jpeg,.mp4,.webm,.gif,.webp,.png,.jpg,.jpeg"
                onChange={event => { if (event.target.files) imports.add(event.target.files); event.target.value = ''; }}
              />

              {imports.rows.length > 0 && (
                <div className="animation-import-list" aria-live="polite">
                  {imports.rows.map(row => (
                    <div className="animation-import-row" key={row.id} data-status={row.status}>
                      <Icon name={row.status === 'succeeded' ? 'check' : row.status === 'failed' ? 'alert' : row.status === 'cancelled' ? 'close' : 'records'} size={15} />
                      <div>
                        <b>{row.label}</b>
                        <span>{IMPORT_PHASE[row.phase] ?? (row.status === 'processing' ? agentT('本机处理中', 'Processing locally') : IMPORT_PHASE[row.status] ?? row.status)}</span>
                        {row.error && <small role={row.status === 'failed' ? 'alert' : undefined}>{row.error}</small>}
                      </div>
                      {!finishedImport(row) && <Button small variant="quiet" busy={row.cancelRequested} onClick={() => void imports.cancel(row)}>{agentT('取消', 'Cancel')}</Button>}
                    </div>
                  ))}
                  {imports.rows.some(finishedImport) && <Button small variant="quiet" onClick={imports.clearFinished}>{agentT('收起已结束的导入', 'Hide finished imports')}</Button>}
                </div>
              )}

              {draft.definition.slots[slot] && (
                <fieldset className="animation-clip-controls">
                  <legend className="sr">{SLOT_LABEL[slot]}{agentT('的播放与裁剪', ' playback and crop')}</legend>
                  <div className="animation-clip-row">
                    <label className="check">
                      <input type="checkbox" disabled={slot === 'milestone'} checked={slot !== 'milestone' && clip.loop} onChange={event => editClip({ loop: event.target.checked })} />
                      {slot === 'milestone' ? agentT('里程碑单次播放', 'Play once for milestones') : agentT('循环播放', 'Loop')}
                    </label>
                    <Field label={agentT('画面适配', 'Fit')}>
                      <Select className="select" value={clip.fit} onChange={event => editClip({ fit: event.target.value as AnimationClip['fit'] })}>
                        <option value="contain">{agentT('完整显示', 'Fit entire image')}</option>
                        <option value="cover">{agentT('填满裁切', 'Fill and crop')}</option>
                      </Select>
                    </Field>
                  </div>
                  <div className="animation-two-fields">
                    <Field label={agentT('水平位置 {0}%', 'Horizontal position {0}%', { '0': clip.position_x })}>
                      <input type="range" min={0} max={100} step={1} value={clip.position_x} onChange={event => editClip({ position_x: Number(event.target.value) })} />
                    </Field>
                    <Field label={agentT('垂直位置 {0}%', 'Vertical position {0}%', { '0': clip.position_y })}>
                      <input type="range" min={0} max={100} step={1} value={clip.position_y} onChange={event => editClip({ position_y: Number(event.target.value) })} />
                    </Field>
                  </div>
                  <div className="animation-timing">
                    <Field label={agentT('开始（秒）', 'Start (seconds)')}>
                      <input className="input" type="number" min={0} max={120} step={0.1} value={clip.start_ms / 1000} onChange={event => editClip({ start_ms: Math.round(Math.max(0, Math.min(120, Number(event.target.value))) * 1000) })} />
                    </Field>
                    <Field label={agentT('结束（秒）', 'End (seconds)')}>
                      <input className="input" type="number" min={0.001} max={120} step={0.1} placeholder={agentT('直到片尾', 'Until the end')} value={clip.end_ms === null ? '' : clip.end_ms / 1000} onChange={event => editClip({ end_ms: event.target.value === '' ? null : Math.round(Math.max(0.001, Math.min(120, Number(event.target.value))) * 1000) })} />
                    </Field>
                    <Field label={agentT('速度', 'Speed')}>
                      <Select className="select" value={clip.speed} onChange={event => editClip({ speed: Number(event.target.value) })}>
                        {[0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map(speed => <option key={speed} value={speed}>{speed}×</option>)}
                      </Select>
                    </Field>
                  </div>
                  {slot === 'milestone' && <p className="animation-hint">{agentT('庆祝由真实里程碑触发；这里的预览只播放动画。', 'Celebrations follow actual milestones. This preview only plays the animation.')}</p>}
                </fieldset>
              )}
            </section>
          </div>
        </fieldset>

        {(draft.restoringRevision || outdated || (dirty && problems.length > 0) || action.error || ((pendingSave || pendingBinding) && !action.busy)) && (
          <div className="anim-studio-notices">
            {draft.restoringRevision && <Notice tone="wait">{agentT('已将 r', 'Loaded r')}{draft.restoringRevision}{agentT(' 载入草稿。保存后会创建新版本。', ' into the draft. Saving creates a new version.')}</Notice>}
            {outdated && <Notice tone="wait" action={<Button small onClick={() => selectedHead && choosePack(selectedHead.id)}>{agentT('读取最新版本', 'Load latest version')}</Button>}>{agentT('动画包已有新版本。当前草稿基于 r', 'A newer set version exists. This draft is based on r')}{draft.expectedRevision}{agentT('，最新为 r', '; latest is r')}{selectedHead?.revision}{agentT('；可另存副本保留修改。', '. Save a copy to keep your changes.')}</Notice>}
            {dirty && problems.length > 0 && <Notice tone="wait">{problems[0]}</Notice>}
            <ErrorNote error={action.error} onRetry={() => { catalogue.reload(); history.reload(); }} />
            {(pendingSave || pendingBinding) && !action.busy && <Notice tone="wait">{agentT('上一项操作的结果尚未确认。请先核对底部「未确认的操作」。', 'The previous outcome is unconfirmed. Check Unconfirmed operations below first.')}</Notice>}
          </div>
        )}

        <div className="animation-savebar">
          <div>
            <b>
              {draft.expectedRevision ? `r${draft.expectedRevision}` : agentT('新动画包', 'New animation set')}
              {dirty || !draft.expectedRevision ? agentT(' · 草稿未保存', ' · Unsaved draft') : agentT(' · 已保存', ' · Saved')}
            </b>
            <span>{agentT('保存生成新版本，应用只更新「', 'Saving creates a new version. Applying only updates “')}{scopeName(target, allProfiles)}」。</span>
          </div>
          <Button small icon="check" disabled={!!action.busy || pendingSave || outdated || problems.length > 0 || (!dirty && !!draft.expectedRevision)} busy={action.busy === 'save'} onClick={save}>
            {draft.restoringRevision ? agentT('保存为新版本', 'Save new version') : agentT('保存动画包', 'Save animation set')}
          </Button>
          <Button small variant="primary" icon="agents" disabled={!!action.busy || pendingSave || pendingBinding || dirty || !draft.expectedRevision || !target.target || !!selectedHead?.archived_at} busy={action.busy === 'apply'} onClick={() => apply()}>
            {agentT('应用到', 'Apply to ')}{scope === 'global' ? agentT('全局', 'Global') : scope === 'provider' ? agentT('此类型', 'this type') : agentT('此成员', 'this member')}
          </Button>
        </div>
      </div>

      {/* Card 3: Library & Governance */}
      <div className="anim-card animation-library-details">
        <details>
          <summary>{agentT('使用此动画包', 'Applied scopes')}<span>{users.length}{agentT(' 处', ' bindings')}</span></summary>
          <div className="animation-detail-body">
            {users.length ? users.map(binding => (
              <div className="animation-usage-row" key={binding.scope + ':' + binding.target}>
                <span>{scopeName(binding, allProfiles)}</span>
                <b>r{binding.pack_revision}</b>
                <small>{binding.pack_revision === selectedHead?.revision ? agentT('最新版本', 'Latest version') : agentT('保留原版本', 'Pinned version')}</small>
              </div>
            )) : <p className="animation-hint">{agentT('还没有应用到任何范围。', 'Not applied anywhere yet.')}</p>}
            {!!users.length && <p className="animation-hint">{agentT('修改共享动画包后，其他使用者继续使用各自已应用的版本。', 'Other users of this set keep their applied version when you make changes.')}</p>}
          </div>
        </details>

        {!!draft.expectedRevision && (
          <details>
            <summary>{agentT('版本历史', 'Version history')}<span>{history.data?.length ?? 0}{agentT(' 版', ' versions')}</span></summary>
            <div className="animation-detail-body">
              <ErrorNote error={history.error} onRetry={history.reload} />
              {history.loading && !history.data && <Loading label={agentT('读取历史', 'Load history')} />}
              {history.data?.map(record => (
                <div className="animation-history-row" key={record.revision}>
                  <b>r{record.revision}</b>
                  <span>{record.name}<small>{clock(record.updated_at)}</small></span>
                  <Button small variant="quiet" disabled={!!action.busy} onClick={() => restore(record)}>{agentT('恢复到草稿', 'Restore to draft')}</Button>
                </div>
              ))}
            </div>
          </details>
        )}

        <details>
          <summary>{agentT('已导入素材库', 'Imported media library')}<span>{activeMedia.length}{agentT(' 个', ' items')}</span></summary>
          <div className="animation-detail-body">
            {activeMedia.map(item => (
              <div className="animation-manage-media" key={item.id}>
                <img src={item.poster_url} alt="" loading="lazy" />
                <span><b>{item.label}</b><small>{bytes(item.bytes)} · {item.mime_type}</small></span>
                <Button small variant="quiet" icon="archive" disabled={!!action.busy} busy={action.busy === 'media-' + item.id} onClick={() => void action.run('media-' + item.id, () => mutate('character_media.archive', { id: item.id, expected_hash: item.hash }, agentT('归档素材 ', 'Archive media ') + item.label), agentT('素材已归档', 'Media archived')).then(result => result && changed())}>
                  {agentT('归档', 'Archive')}
                </Button>
              </div>
            ))}
            {!activeMedia.length && <p className="animation-hint">{agentT('还没有已导入的素材。', 'No imported media yet.')}</p>}
          </div>
        </details>

        {!!draft.expectedRevision && (
          <div className="animation-archive">
            <span>{agentT('归档后从可选动画包中隐藏；仍在被使用的版本会阻止归档。', 'Archiving hides the set from selection. Referenced versions prevent archiving.')}</span>
            <Button small variant="quiet" className="node-remove-btn" icon="archive" disabled={!!action.busy || pendingSave || dirty} busy={action.busy === 'archive'} onClick={archivePack}>
              {agentT('归档动画包', 'Archive animation set')}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
