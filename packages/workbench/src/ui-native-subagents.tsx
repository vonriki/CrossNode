import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNow } from './lib-hooks.ts';
import { subagentTerminal } from '../../contracts/src/native-subagents-terminal.ts';
import type { NativeSubagentRecord } from '../../contracts/src/native-subagents.ts';
import { mutate, read, toApiError, type ApiError } from './lib-api.ts';
import { useLiveResource } from './lib-live-resource.ts';
import { useOnChange, useVisiblePoll } from './lib-hooks2.ts';
import { getLocale, t as tr, useLocale } from './lib-i18n.ts';
import { buildSteps } from './lib-steps.ts';
import { useSubagentItemTick, useSubagentScopeTick } from './lib-store.ts';
import { useApp } from './view-shell.tsx';

function useProjectStreamSafe() {
  try {
    return useApp().projectStream;
  } catch {
    return 'connecting' as const;
  }
}
import {
  filterSubagents, indexSubagents, mergeSubagentEvents, resolveSubagentRailLayout,
  SUBAGENT_RAIL_EDGE, SUBAGENT_RAIL_GAP, SUBAGENT_RAIL_WIDTH,
  subagentAncestors, subagentCounts, subagentElapsed,
  subagentGroups, subagentPollIntervalMs, subagentRefreshErrorCode, subagentStepEvents, subagentStopKey,
  type SubagentFilter,
} from './lib-native-subagents.ts';
import { Dialog, ErrorNote } from './ui-kit.tsx';
import { Icon } from './ui-icons.tsx';
import { Markdown } from './ui-markdown.tsx';
import './styles-native-subagents.css';
import { Select } from './ui-select.tsx';
import { SmoothHeight } from './ui-smooth-height.tsx';
import { useTaskBrowserTools } from './ui-task-browser.tsx';
import { Tip } from './ui-tip.tsx';

export type SubagentStopState = { state: 'sending' | 'accepted' | 'unknown' | 'rejected'; message?: string };
type StopState = SubagentStopState;
export type OverviewSubagentsState = {
  records: NativeSubagentRecord[];
  scope: string;
  team: boolean;
  stopStates: Record<string, SubagentStopState>;
  error?: ApiError;
  onSelect: (item: NativeSubagentRecord) => void;
  onStop?: (item: NativeSubagentRecord) => void;
  onRefresh: () => void;
};
type ViewState = { open: boolean; ended: boolean; filter: SubagentFilter; query: string; scroll: number };
type DetailEventRow = { sequence: number; kind: string; payload: unknown; created_at: string };
const views = new Map<string, ViewState>();
const freshView = (): ViewState => ({open: true, ended: false, filter: 'all', query: '', scroll: 0});
const providers = {codex: 'Codex', claude: 'Claude Code', dsh: 'DeepSeek', antigravity: 'Antigravity', minimax: 'MiniMax', zcode: 'ZCode', grok: 'Grok', hermes: 'Hermes Agent'};

function subagentRefreshErrorLabel(error: ApiError, full: boolean): string {
  const base = full
    ? tr('暂未取得新状态，保留上次记录。', 'Could not refresh. Showing the last known state.')
    : tr('暂未取得新状态，保留上次记录', 'Showing last known state');
  const code = subagentRefreshErrorCode(error);
  return code ? `${base} (${code})` : base;
}

function subagentRefreshErrorTitle(error: ApiError): string {
  const code = subagentRefreshErrorCode(error);
  return code ? `${code}: ${error.message}` : error.message;
}

export function nativeSubagentStatus(status: NativeSubagentRecord['status']) {
  switch (status) {
    case 'running': return tr('运行中', 'Running');
    case 'waiting_input': return tr('等待回答', 'Needs input');
    case 'waiting_approval': return tr('核对执行权限', 'Checking execution permissions');
    case 'completed': return tr('已完成', 'Completed');
    case 'failed': return tr('失败', 'Failed');
    case 'cancelled': return tr('已停止', 'Stopped');
    case 'unknown': return tr('状态待核对', 'Unconfirmed');
  }
}

function observationNote(item: NativeSubagentRecord): string | null {
  if (item.observation_reason === 'IMAGE_WAIT_STOPPED')
    return tr('已停止等待生图，子任务结果未知。', 'Stopped waiting for image output. Subagent outcome is unknown.');
  if (item.observation_reason === 'IMAGE_WAIT_TIMEOUT')
    return tr('等待生图超时，子任务结果未知。', 'Timed out waiting for image output. Subagent outcome is unknown.');
  if (item.observation_state === 'reconnecting') {
    if (item.observation_reason === 'HOST_RESTARTED')
      return tr('宿主重启，正在重新连接并核对最后已知状态。', 'Host restarted. Reconnecting to verify the last known state.');
    return tr('连接暂时断开，显示最后已知状态，等待恢复观察。', 'Connection interrupted. Showing last known state while reconnecting.');
  }
  if (item.observation_state === 'disconnected')
    return tr('运行连接已断开，显示最后已知状态，结果待核对。', 'Runtime connection lost. Showing last known state; outcome unconfirmed.');
  if (item.observation_state === 'detached' && item.status === 'unknown')
    return tr('已失去子任务观察，显示最后已知状态。', 'Observation detached. Showing last known state.');
  return null;
}

function stopStateMessage(status: 'accepted' | 'unknown' | 'rejected', reason?: string | null): string {
  if (status === 'accepted')
    return tr('已发送停止请求，等待运行时确认。', 'Stop requested. Waiting for the runtime to confirm.');
  if (status === 'unknown')
    return tr('停止结果尚未确认，正在读取最新状态。', 'Stop outcome unconfirmed. Refreshing the current state.');
  if (reason === 'ATTEMPT_MISMATCH')
    return tr('子任务已进入新一轮，未停止当前轮次。', 'The subagent moved to a new attempt; stop was not applied.');
  if (reason === 'SUBAGENT_STATE_UNKNOWN')
    return tr('当前状态未知，无法确认原生停止目标。', 'State is unconfirmed; cannot dispatch a native stop.');
  if (reason === 'ALREADY_TERMINAL')
    return tr('该子任务已结束。', 'This subagent has already ended.');
  return tr('未能停止此子任务。', 'This subagent could not be stopped.') + (reason ? ' ' + reason : '');
}

function resolvedStopState(
  item: NativeSubagentRecord,
  localStates: Record<string, StopState>,
): StopState | undefined {
  if (subagentTerminal(item.status)) return undefined;
  const key = subagentStopKey(item);
  if (localStates[key]) return localStates[key];
  const persisted = item.stop_state;
  if (
    persisted &&
    persisted.attempt_seq === (item.attempt_seq ?? 1) &&
    (persisted.attempt_id ?? null) === (item.attempt_id ?? null)
  ) {
    return { state: persisted.status, message: stopStateMessage(persisted.status, persisted.reason) };
  }
  return undefined;
}

/** The chat subtree stays mounted when tasks appear, finish, or refresh. */
export function NativeSubagentLayout({projectId, conversationId, teamId, refreshKey, readOnly = false, children}: {
  projectId: string; conversationId?: string; teamId?: string; refreshKey?: number;
  readOnly?: boolean; children: ReactNode;
}) {
  const scope = projectId + ':' + (teamId ? 'team:' + teamId : 'chat:' + conversationId);
  return <NativeSubagentScope key={scope} scope={scope} projectId={projectId} conversationId={conversationId}
    teamId={teamId} refreshKey={refreshKey} readOnly={readOnly}>{children}</NativeSubagentScope>;
}

const EMPTY_SUBAGENTS: NativeSubagentRecord[] = [];

function readPxVar(style: CSSStyleDeclaration, name: string, fallback: number): number {
  const raw = style.getPropertyValue(name).trim();
  if (!raw) return fallback;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function NativeSubagentScope({scope, projectId, conversationId, teamId, refreshKey, readOnly, children}: {
  scope: string; projectId: string; conversationId?: string; teamId?: string; refreshKey?: number;
  readOnly: boolean; children: ReactNode;
}) {
  useLocale();
  const projectStream = useProjectStreamSafe();
  const dockTools = useTaskBrowserTools();
  const hostedInOverview = Boolean(dockTools?.hasOverview);
  const registerSubagentHost = dockTools?.registerSubagentHost;
  const subagentTick = useSubagentScopeTick(projectId, conversationId, teamId);
  const source = useLiveResource(scope + ':subagents', signal => teamId || conversationId ? read('subagents.list', {
    project_id: projectId, ...(teamId ? {team_id: teamId} : {conversation_id: conversationId}),
  }, signal) : Promise.resolve([] as NativeSubagentRecord[]));
  const records: NativeSubagentRecord[] = source.data ?? EMPTY_SUBAGENTS;
  const hasTasks = records.length > 0;
  const [selected, setSelected] = useState<NativeSubagentRecord | null>(null);
  const layout = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(true);
  useLayoutEffect(() => {
    const element = layout.current;
    if (!element) return;
    const teamShell = element.closest<HTMLElement>('.team-conversation-bound') ?? element.closest<HTMLElement>('.team-run-embedded');
    const clearLayoutVars = () => {
      element.style.removeProperty('--native-subagent-reserve');
      element.style.removeProperty('--native-subagent-rail-left');
      teamShell?.style.removeProperty('--native-subagent-reserve');
    };
    if (hostedInOverview) {
      clearLayoutVars();
      setCompact(true);
      return;
    }
    const sync = (width: number) => {
      if (document.hidden || width <= 0) return;
      const layoutStyle = getComputedStyle(element);
      const surface = element.querySelector<HTMLElement>('.chat-pane, .tc-log') ?? element;
      const surfaceStyle = surface === element ? layoutStyle : getComputedStyle(surface);
      const metrics = resolveSubagentRailLayout({
        width,
        hasTasks,
        chatPad: readPxVar(surfaceStyle, '--chat-pad', 20),
        scrollbar: readPxVar(surfaceStyle, '--chat-scrollbar', 12),
        railWidth: readPxVar(layoutStyle, '--native-subagent-rail-w', SUBAGENT_RAIL_WIDTH),
        gap: readPxVar(layoutStyle, '--native-subagent-gap', SUBAGENT_RAIL_GAP),
        edge: readPxVar(layoutStyle, '--native-subagent-edge', SUBAGENT_RAIL_EDGE),
      });
      setCompact(metrics.compact);
      if (!metrics.compact && hasTasks && metrics.railLeft !== null) {
        const reservePx = `${metrics.reserve}px`;
        element.style.setProperty('--native-subagent-reserve', reservePx);
        element.style.setProperty('--native-subagent-rail-left', `${metrics.railLeft}px`);
        teamShell?.style.setProperty('--native-subagent-reserve', reservePx);
      } else {
        clearLayoutVars();
      }
    };
    const measure = () => element.getBoundingClientRect().width || element.clientWidth;
    sync(measure());
    const resize = new ResizeObserver(entries => sync(entries[0]?.contentRect.width ?? measure()));
    resize.observe(element);
    const onVisible = () => {
      if (!document.hidden) sync(measure());
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      resize.disconnect();
      document.removeEventListener('visibilitychange', onVisible);
      clearLayoutVars();
    };
  }, [hasTasks, hostedInOverview]);
  const hasActive = useMemo(() => records.some(item => !subagentTerminal(item.status)), [records]);
  const overviewVisible = Boolean(dockTools?.open && dockTools.tool === 'overview');
  const hidden = hostedInOverview
    ? (!overviewVisible && !hasActive && !selected)
    : (compact && !selected);
  const dirtyWhileHidden = useRef(false);
  useOnChange(() => {
    if (hidden && !hostedInOverview) { dirtyWhileHidden.current = true; return; }
    dirtyWhileHidden.current = false;
    source.reload(false);
  }, [refreshKey, subagentTick]);
  useOnChange(() => {
    if (!hidden && dirtyWhileHidden.current) {
      dirtyWhileHidden.current = false;
      source.reload(false);
    }
  }, [hidden]);
  const pollMs = subagentPollIntervalMs({
    hidden,
    hasActive,
    streamLive: projectStream === 'live',
    hasError: Boolean(source.error),
  });
  useVisiblePoll(() => {
    if (pollMs !== null) source.reload(false);
  }, pollMs ?? 60_000);

  const [stopStates, setStopStates] = useState<Record<string, StopState>>({});
  const pending = useRef(new Set<string>());
  const current = selected ? records.find(item => item.id === selected.id) ?? selected : null;
  const stop = async (item: NativeSubagentRecord) => {
    const key = subagentStopKey(item);
    if (readOnly || !item.can_stop || subagentTerminal(item.status) || pending.current.has(key)) return;
    pending.current.add(key);
    setStopStates(previous => ({...previous, [key]: {state: 'sending'}}));
    try {
      const result = await mutate('subagents.stop', {
        project_id: projectId,
        subagent_id: item.id,
        ...(item.attempt_id ? { attempt_id: item.attempt_id } : {}),
        ...(item.attempt_seq ? { attempt_seq: item.attempt_seq } : {}),
      }, tr('停止子任务', 'Stop subagent'), {project_id: projectId, ...(teamId ? {team_id: teamId} : {})});
      setStopStates(previous => ({
        ...previous,
        [key]: { state: result.status, message: stopStateMessage(result.status, result.reason) },
      }));
      if (result.status === 'rejected') pending.current.delete(key);
    } catch (error) {
      const failure = toApiError(error);
      setStopStates(previous => ({...previous, [key]: {state: failure.uncertain ? 'unknown' : 'rejected', message: failure.message}}));
      if (!failure.uncertain) pending.current.delete(key);
    } finally { source.reload(true); }
  };
  const stopRef = useRef(stop);
  stopRef.current = stop;
  const reloadRef = useRef(source.reload);
  reloadRef.current = source.reload;
  useEffect(() => {
    if (!hostedInOverview || !registerSubagentHost) return;
    registerSubagentHost({
      records,
      scope,
      team: !!teamId,
      stopStates,
      error: source.error,
      onSelect: setSelected,
      onStop: readOnly ? undefined : (item) => void stopRef.current(item),
      onRefresh: () => reloadRef.current(true),
    });
  }, [hostedInOverview, registerSubagentHost, records, scope, teamId, stopStates, source.error, readOnly]);
  useEffect(() => {
    if (!hostedInOverview || !registerSubagentHost) return;
    return () => registerSubagentHost(null);
  }, [hostedInOverview, registerSubagentHost]);
  return <div ref={layout} className="native-subagent-layout"
    data-compact={hostedInOverview || compact}
    data-hosted={hostedInOverview ? 'overview' : undefined}
    data-has-tasks={records.length > 0}>
    <div className="native-subagent-main">{children}</div>
    {!hostedInOverview && records.length > 0 && <aside className="native-subagent-rail" hidden={compact} aria-label={tr('子任务', 'Subagents')}>
      <NativeSubagentCard records={records} scope={scope} team={!!teamId} onSelect={setSelected}
        onStop={readOnly ? undefined : item => void stop(item)} stopStates={stopStates}
        error={source.error} onRefresh={() => source.reload(true)} />
    </aside>}
    {current && <NativeSubagentDetail key={current.id} record={current} records={records} projectId={projectId}
      onClose={() => setSelected(null)} onStop={readOnly ? undefined : () => void stop(current)}
      stopState={resolvedStopState(current, stopStates)} />}
  </div>;
}

export function NativeSubagentCard({records, scope, team = false, onSelect, onStop, stopStates = {}, error, onRefresh}: {
  records: NativeSubagentRecord[]; scope: string; team?: boolean; onSelect: (item: NativeSubagentRecord) => void;
  onStop?: (item: NativeSubagentRecord) => void; stopStates?: Record<string, StopState>;
  error?: ApiError; onRefresh?: () => void;
}) {
  useLocale();
  const bodyId = useId();
  const [view, setView] = useState(() => views.get(scope) ?? freshView());
  const scroller = useRef<HTMLDivElement>(null);
  const counts = subagentCounts(records);
  const now = useNow(1000, counts.active > 0);
  const change = (patch: Partial<ViewState>) => setView(previous => {
    const next = {...previous, scroll: scroller.current?.scrollTop ?? previous.scroll, ...patch}; views.set(scope, next); return next;
  });
  const viewScrollRef = useRef(view.scroll);
  viewScrollRef.current = view.scroll;
  useEffect(() => {
    void view.open;
    void view.filter;
    void view.query;
    if (scroller.current) scroller.current.scrollTop = viewScrollRef.current;
  }, [view.open, view.filter, view.query]);
  const filtered = useMemo(() => filterSubagents(records, view.filter, view.query), [records, view.filter, view.query]);
  const hierarchy = useMemo(() => indexSubagents(records), [records]);
  const active = filtered.filter(item => !subagentTerminal(item.status));
  const ended = filtered.filter(item => subagentTerminal(item.status));
  const showEnded = view.ended || view.filter !== 'all' || !!view.query.trim();
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const renderRows = (items: NativeSubagentRecord[]) => {
    const sectionIds = new Set(items.map(item => item.id));
    return subagentGroups(items, team).map(group => <div key={group.id} className="native-subagent-group">
      {team && <div className="native-subagent-owner">{group.name}</div>}
      {group.records.map(item => {
        const ancestors = hierarchy.ancestors.get(item.id) ?? [];
        const hiddenByParent = ancestors.some(ancestor => sectionIds.has(ancestor.id) && !expanded.has(ancestor.id));
        if (hiddenByParent) return null;
        const depth = Math.min(ancestors.length, 3);
        const children = hierarchy.children.get(item.id) ?? 0;
        const hasVisibleChild = children > 0 && items.some(other => (hierarchy.ancestors.get(other.id) ?? []).some(ancestor => ancestor.id === item.id));
        const isOpen = expanded.has(item.id);
        const state = resolvedStopState(item, stopStates);
        const waiting = item.status === 'waiting_input' || item.status === 'waiting_approval';
        const disconnected = item.observation_state === 'reconnecting' || item.observation_state === 'disconnected';
        return <div key={item.id} className="native-subagent-row" data-status={item.status} data-depth={depth}
          style={depth ? {paddingLeft: depth * 12} : undefined}>
          {hasVisibleChild && <button type="button" className="native-subagent-branch" aria-expanded={isOpen}
            aria-label={isOpen ? tr('收起子任务', 'Collapse child tasks') : tr('展开子任务', 'Expand child tasks')}
            onClick={() => setExpanded(previous => { const next = new Set(previous); if (next.has(item.id)) next.delete(item.id); else next.add(item.id); return next; })}>
            <Icon name="chev" size={10} /></button>}
          <button type="button" className="native-subagent-open" onClick={() => onSelect(item)}>
            <SubagentMark status={item.status} provider={item.provider} />
            <span className="native-subagent-row-label">
              <span className="native-subagent-row-title">
                {item.kind === 'workflow' && <span className="native-subagent-kind">{tr('工作流', 'Workflow')}</span>}
                <span>{item.title || (item.kind === 'workflow' ? tr('工作流', 'Workflow') : tr('子任务', 'Subagent'))}</span>
              </span>
              {waiting && <small>{nativeSubagentStatus(item.status)}</small>}
              {!waiting && disconnected && <small>{tr('重连核对中', 'Reconnecting')}</small>}
              {!waiting && !disconnected && item.observation_reason === 'IMAGE_WAIT_STOPPED' && <small>{tr('已停止等图', 'Stopped waiting')}</small>}
              {!waiting && !disconnected && item.observation_reason === 'IMAGE_WAIT_TIMEOUT' && <small>{tr('等图超时', 'Wait timed out')}</small>}
            </span>
            {children > 0 && <span className="native-subagent-children">+{children}</span>}
            <span className="native-subagent-time" aria-label={nativeSubagentStatus(item.status)}>
              {state?.state === 'sending' || state?.state === 'accepted' ? tr('停止中', 'Stopping')
                : state?.state === 'unknown' ? tr('待核对', 'Unconfirmed') : subagentElapsed(item, now)}</span>
          </button>
          {onStop && item.can_stop && !subagentTerminal(item.status) && <button type="button" className="native-subagent-stop"
            aria-label={(item.kind === 'workflow' ? tr('停止工作流：', 'Stop workflow: ') : tr('停止子任务：', 'Stop subagent: ')) + item.title}
            title={item.kind === 'workflow' ? tr('停止此工作流', 'Stop this workflow') : tr('停止此子任务', 'Stop this subagent')}
            disabled={!!state && state.state !== 'rejected'} onClick={() => onStop(item)}><Icon name="stop" size={13} /></button>}
          {(!onStop || !item.can_stop || subagentTerminal(item.status)) && <span className="native-subagent-stop-spacer" aria-hidden="true" />}
          {state?.state === 'rejected' && <span className="native-subagent-stop-error" role="status">{state.message}</span>}
        </div>;
      })}
  </div>);
  };
  return <section className="native-subagent-card">
    <button type="button" className="native-subagent-heading" aria-expanded={view.open} aria-controls={bodyId}
      onClick={() => change({open: !view.open})}>
      <span>{tr('子任务', 'Background tasks')}</span>
      <span className="native-subagent-total">{counts.total}</span>
      <Icon name="chev" size={12} />
    </button>
    <div id={bodyId} hidden={!view.open}>
      {records.length > 6 && <div className="native-subagent-filters">
        <label className="native-subagent-search"><Icon name="search" size={13} /><input type="search" value={view.query}
          placeholder={tr('查找子任务', 'Find subagent')} aria-label={tr('查找子任务', 'Find subagent')}
          onChange={event => change({query: event.target.value, scroll: 0})} /></label>
        <Select aria-label={tr('筛选子任务状态', 'Filter subagent status')} value={view.filter}
          onChange={event => change({filter: event.target.value as SubagentFilter, scroll: 0})}>
          <option value="all">{tr('全部', 'All')}</option><option value="running">{tr('进行中', 'Active')}</option>
          <option value="attention">{tr('待处理', 'Needs attention')}</option><option value="ended">{tr('已结束', 'Finished')}</option>
        </Select>
      </div>}
      <div className="native-subagent-list" ref={scroller} onScroll={event => {
        views.set(scope, {...view, scroll: event.currentTarget.scrollTop});
      }}>
        {renderRows(active)}
        {ended.length > 0 && <>
          <button type="button" className="native-subagent-finished" aria-expanded={showEnded}
            disabled={view.filter !== 'all' || !!view.query.trim()}
            onClick={() => change({ended: !showEnded, ...(view.filter === 'ended' ? {filter: 'all' as const} : {})})}>
            <Icon name="check" size={13} /><span>{ended.length} {tr('已结束', 'finished')}</span><Icon name="chev" size={11} />
          </button>
          {showEnded && renderRows(ended)}
        </>}
        {!filtered.length && records.length > 0 && <p className="native-subagent-empty">{tr('没有匹配的子任务', 'No matching subagents')}</p>}
      </div>
      {error && <div className="native-subagent-refresh-error" title={subagentRefreshErrorTitle(error)}><span>{subagentRefreshErrorLabel(error, true)}</span>
        <button type="button" onClick={onRefresh}>{tr('重试', 'Retry')}</button></div>}
    </div>
  </section>;
}

/**
 * Flat Crossnode-native Subtasks section embedded directly inside the right Overview rail.
 * Eliminates the competing twin-column floating rail while preserving live tracking,
 * tree nesting, Claude 2x3 terracotta spinner, collapsible filter strip, stop control, and drawer detail.
 */
export function NativeSubagentEmbeddedSection({ state }: { state: OverviewSubagentsState }) {
  useLocale();
  const { records, scope, team, stopStates, error, onSelect, onStop, onRefresh } = state;
  const bodyId = useId();
  const [view, setView] = useState(() => views.get(scope) ?? freshView());
  const prevScopeRef = useRef(scope);
  useEffect(() => {
    if (prevScopeRef.current === scope) return;
    prevScopeRef.current = scope;
    setView(views.get(scope) ?? freshView());
  }, [scope]);

  const filterActive = view.filter !== 'all' || Boolean(view.query.trim());
  const [filterOpen, setFilterOpen] = useState(filterActive);
  useEffect(() => {
    if (filterActive) setFilterOpen(true);
  }, [filterActive]);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const counts = useMemo(() => subagentCounts(records), [records]);
  const now = useNow(1000, counts.active > 0);
  const change = (patch: Partial<ViewState>) =>
    setView((previous) => {
      const next = { ...previous, ...patch };
      views.set(scope, next);
      return next;
    });

  const filtered = useMemo(() => filterSubagents(records, view.filter, view.query), [records, view.filter, view.query]);
  const hierarchy = useMemo(() => indexSubagents(records), [records]);
  const active = useMemo(() => filtered.filter((item) => !subagentTerminal(item.status)), [filtered]);
  const ended = useMemo(() => filtered.filter((item) => subagentTerminal(item.status)), [filtered]);
  const endedTotal = counts.total - counts.active;
  const showEnded = view.ended || view.filter !== 'all' || Boolean(view.query.trim());
  const showFilterTrigger = records.length > 4 || filterActive;
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

  const toggleFilterDrawer = () => {
    if (!view.open) change({ open: true });
    setFilterOpen((prev) => {
      const next = !prev;
      if (next) {
        window.setTimeout(() => searchInputRef.current?.focus(), 60);
      } else if (filterActive) {
        change({ filter: 'all', query: '', scroll: 0 });
      }
      return next;
    });
  };

  const renderRows = (items: NativeSubagentRecord[], isEndedGroup: boolean) => {
    const sectionIds = new Set(items.map((item) => item.id));
    return subagentGroups(items, team).map((group) => (
      <div key={group.id} className="overview-subagent-group">
        {team ? <div className="overview-subagent-owner">{group.name}</div> : null}
        {group.records.map((item) => {
          const ancestors = hierarchy.ancestors.get(item.id) ?? [];
          const hiddenByParent = ancestors.some(
            (ancestor) => sectionIds.has(ancestor.id) && !expanded.has(ancestor.id),
          );
          if (hiddenByParent) return null;
          const depth = Math.min(ancestors.length, 3);
          const children = hierarchy.children.get(item.id) ?? 0;
          const hasVisibleChild =
            children > 0 &&
            items.some((other) =>
              (hierarchy.ancestors.get(other.id) ?? []).some((ancestor) => ancestor.id === item.id),
            );
          const isOpen = expanded.has(item.id);
          const stopState = resolvedStopState(item, stopStates);
          const waiting = item.status === 'waiting_input' || item.status === 'waiting_approval';
          const disconnected =
            item.observation_state === 'reconnecting' || item.observation_state === 'disconnected';
          const isTerminal = subagentTerminal(item.status);
          const subline = waiting
            ? nativeSubagentStatus(item.status)
            : disconnected
              ? tr('重连核对中', 'Reconnecting')
              : item.observation_reason === 'IMAGE_WAIT_STOPPED'
                ? tr('已停止等图', 'Stopped waiting')
                : item.observation_reason === 'IMAGE_WAIT_TIMEOUT'
                  ? tr('等图超时', 'Wait timed out')
                  : null;
          const timeText =
            stopState?.state === 'sending' || stopState?.state === 'accepted'
              ? tr('停止中', 'Stopping')
              : stopState?.state === 'unknown'
                ? tr('待核对', 'Unconfirmed')
                : subagentElapsed(item, now);
          const canShowStop = Boolean(onStop && item.can_stop && !isTerminal);

          return (
            <div
              key={item.id}
              className="overview-subagent-row"
              data-status={item.status}
              data-active={!isTerminal ? 'true' : undefined}
              data-ended={isEndedGroup ? 'true' : undefined}
              data-stoppable={canShowStop ? 'true' : undefined}
              data-stopping={stopState && stopState.state !== 'rejected' ? 'true' : undefined}
              data-depth={depth}
              style={depth ? { paddingLeft: depth * 12 } : undefined}
            >
              <div className="overview-subagent-row-main">
                {hasVisibleChild ? (
                  <button
                    type="button"
                    className="overview-subagent-branch"
                    aria-expanded={isOpen}
                    aria-label={isOpen ? tr('收起子任务', 'Collapse child tasks') : tr('展开子任务', 'Expand child tasks')}
                    onClick={() =>
                      setExpanded((previous) => {
                        const next = new Set(previous);
                        if (next.has(item.id)) next.delete(item.id);
                        else next.add(item.id);
                        return next;
                      })
                    }
                  >
                    <Icon name="chev" size={10} />
                  </button>
                ) : null}
                <button
                  type="button"
                  className="overview-subagent-open"
                  onClick={() => onSelect(item)}
                  title={item.title || (item.kind === 'workflow' ? tr('工作流', 'Workflow') : tr('子任务', 'Subagent'))}
                >
                  <SubagentMark status={item.status} provider={item.provider} />
                  <span className="overview-subagent-label">
                    <span className="overview-subagent-name-row">
                      {item.kind === 'workflow' ? <span className="overview-subagent-kind">{tr('工作流', 'Workflow')}</span> : null}
                      <span className="overview-subagent-name">{item.title || (item.kind === 'workflow' ? tr('工作流', 'Workflow') : tr('子任务', 'Subagent'))}</span>
                    </span>
                    {subline ? (
                      <small className="overview-subagent-sub" data-tone={waiting ? 'warn' : undefined}>
                        {subline}
                      </small>
                    ) : null}
                  </span>
                  {children > 0 ? <span className="overview-subagent-children">+{children}</span> : null}
                  <span className="overview-subagent-time" aria-label={nativeSubagentStatus(item.status)}>
                    {timeText}
                  </span>
                </button>
                {canShowStop ? (
                  <button
                    type="button"
                    className="overview-subagent-stop"
                    aria-label={(item.kind === 'workflow' ? tr('停止工作流：', 'Stop workflow: ') : tr('停止子任务：', 'Stop subagent: ')) + item.title}
                    title={item.kind === 'workflow' ? tr('停止此工作流', 'Stop this workflow') : tr('停止此子任务', 'Stop this subagent')}
                    disabled={Boolean(stopState && stopState.state !== 'rejected')}
                    onClick={() => onStop?.(item)}
                  >
                    <Icon name="stop" size={12} />
                  </button>
                ) : null}
              </div>
              {stopState?.state === 'rejected' ? (
                <span className="overview-subagent-stop-error" role="status">
                  {stopState.message}
                </span>
              ) : null}
            </div>
          );
        })}
      </div>
    ));
  };

  const filterTabs: Array<{ id: SubagentFilter; label: string; count?: number }> = [
    { id: 'all', label: tr('全部', 'All'), count: counts.total },
    { id: 'running', label: tr('进行中', 'Active'), count: counts.active },
    ...(counts.attention > 0 || view.filter === 'attention'
      ? [{ id: 'attention' as const, label: tr('待处理', 'Attention'), count: counts.attention }]
      : []),
    { id: 'ended', label: tr('已结束', 'Finished'), count: endedTotal },
  ];

  return (
    <section className="overview-section overview-section-subagents" aria-label={tr('子任务', 'Background tasks')}>
      <div className="overview-section-head">
        <button
          type="button"
          className="overview-section-toggle"
          aria-expanded={view.open}
          aria-controls={bodyId}
          onClick={() => change({ open: !view.open })}
        >
          <span className="overview-section-title">{tr('子任务', 'Background tasks')}</span>
          <span className="overview-section-count">{counts.total}</span>
          {counts.active > 0 ? (
            <span className="overview-subagent-live-pill">
              <span className="overview-subagent-live-dot" aria-hidden="true" />
              <span>
                {counts.active} {tr('运行中', 'running')}
              </span>
            </span>
          ) : null}
          <Icon
            name="chev"
            size={12}
            className="overview-chev"
            data-open={view.open ? 'true' : undefined}
          />
        </button>
        {showFilterTrigger ? (
          <Tip label={filterOpen ? tr('收起筛选', 'Hide filter') : tr('搜索与筛选子任务', 'Search & filter tasks')} side="bottom">
            <button
              type="button"
              className="overview-icon-btn"
              aria-pressed={filterOpen}
              data-active={filterOpen || filterActive ? 'true' : undefined}
              onClick={toggleFilterDrawer}
              aria-label={tr('筛选子任务', 'Filter subtasks')}
            >
              <Icon name="search" size={13} />
            </button>
          </Tip>
        ) : null}
      </div>

      <SmoothHeight>
        {view.open ? (
          <div id={bodyId} className="overview-subagents-body">
            <SmoothHeight>
              {filterOpen ? (
                <div className="overview-subagent-filter-panel">
                  <label className="overview-subagent-search">
                    <Icon name="search" size={12} />
                    <input
                      ref={searchInputRef}
                      type="search"
                      value={view.query}
                      placeholder={tr('查找子任务…', 'Find task…')}
                      aria-label={tr('查找子任务', 'Find subagent')}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                          if (view.query) change({ query: '', scroll: 0 });
                          else if (!filterActive) setFilterOpen(false);
                        }
                      }}
                      onChange={(event) => change({ query: event.target.value, scroll: 0 })}
                    />
                    {view.query ? (
                      <button
                        type="button"
                        className="overview-subagent-search-clear"
                        onClick={() => change({ query: '', scroll: 0 })}
                        aria-label={tr('清空搜索', 'Clear search')}
                      >
                        <Icon name="close" size={11} />
                      </button>
                    ) : null}
                  </label>
                  <div className="overview-subagent-tabs" role="tablist" aria-label={tr('筛选子任务状态', 'Filter subagent status')}>
                    {filterTabs.map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={view.filter === tab.id}
                        className="overview-subagent-tab"
                        data-selected={view.filter === tab.id ? 'true' : undefined}
                        onClick={() => change({ filter: tab.id, scroll: 0 })}
                      >
                        <span>{tab.label}</span>
                        {tab.count !== undefined && tab.count > 0 ? (
                          <span className="overview-subagent-tab-count">{tab.count}</span>
                        ) : null}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </SmoothHeight>

            <div className="overview-subagents-list">
              {active.length > 0 ? renderRows(active, false) : null}
              {ended.length > 0 ? (
                <div className="overview-subagent-ended-block">
                  <button
                    type="button"
                    className="overview-subagent-finished"
                    aria-expanded={showEnded}
                    disabled={view.filter !== 'all' || Boolean(view.query.trim())}
                    onClick={() =>
                      change({
                        ended: !showEnded,
                        ...(view.filter === 'ended' ? { filter: 'all' as const } : {}),
                      })
                    }
                  >
                    <span className="overview-subagent-finished-icon" aria-hidden="true">
                      <Icon name="check" size={12} />
                    </span>
                    <span className="overview-subagent-finished-label">
                      {ended.length} {tr('已结束', 'finished')}
                    </span>
                    <Icon
                      name="chev"
                      size={11}
                      className="overview-chev"
                      data-open={showEnded ? 'true' : undefined}
                    />
                  </button>
                  {showEnded ? (
                    <div className="overview-subagent-ended-rows">{renderRows(ended, true)}</div>
                  ) : null}
                </div>
              ) : null}
              {filtered.length === 0 && records.length > 0 ? (
                <p className="overview-subagent-empty">{tr('没有匹配的子任务', 'No matching subtasks')}</p>
              ) : null}
            </div>

            {error ? (
              <div className="overview-subagent-error" role="status" title={subagentRefreshErrorTitle(error)}>
                <span>{subagentRefreshErrorLabel(error, false)}</span>
                <button type="button" className="overview-quiet-link" onClick={onRefresh}>
                  {tr('重试', 'Retry')}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </SmoothHeight>
    </section>
  );
}

// Braille-cell dots (2 columns x 3 rows), listed in the order they light up around the cell.
const SPINNER_DOTS: Array<[number, number]> = [[5, 3.5], [5, 9], [5, 14.5], [13, 14.5], [13, 9], [13, 3.5]];

/** Claude Code's working glyph: dots chase around a braille cell while the task runs. */
function SubagentSpinner() {
  return <svg className="native-subagent-spinner" viewBox="0 0 18 18">
    {SPINNER_DOTS.map(([cx, cy], index) => <circle key={index} cx={cx} cy={cy} r={1.7}
      style={{ animationDelay: (index * 0.15 - 0.9).toFixed(2) + 's' }} />)}
  </svg>;
}

function SubagentMark({status, provider}: {status: NativeSubagentRecord['status']; provider?: NativeSubagentRecord['provider']}) {
  // Only Claude Code conversations use the animated glyph for now.
  if (status === 'running' && provider === 'claude')
    return <span className="native-subagent-mark" data-status={status} data-provider="claude" aria-hidden="true"><SubagentSpinner /></span>;
  return <span className="native-subagent-mark" data-status={status} aria-hidden="true">
    {status === 'completed' ? <Icon name="check" size={13} /> : status === 'failed' || status === 'unknown' ? <Icon name="alert" size={13} />
      : status === 'cancelled' ? <Icon name="stop" size={12} /> : <svg viewBox="0 0 18 18" fill="none"><path d="m7 4-5 5 5 5 5-5-5-5Z" /><path d="m11 4 5 5-5 5" /></svg>}
  </span>;
}

function NativeSubagentDetail({record, records, projectId, onClose, onStop, stopState}: {
  record: NativeSubagentRecord; records: NativeSubagentRecord[]; projectId: string;
  onClose: () => void; onStop?: () => void; stopState?: StopState;
}) {
  useLocale();
  const projectStream = useProjectStreamSafe();
  const itemTick = useSubagentItemTick(record.id);
  const detail = useLiveResource('subagent-detail:' + projectId + ':' + record.id,
    signal => read('subagents.get', {project_id: projectId, subagent_id: record.id}, signal));
  const [loadedEvents, setLoadedEvents] = useState<DetailEventRow[]>([]);
  const [olderNext, setOlderNext] = useState<number | null | undefined>(undefined);
  const [olderBusy, setOlderBusy] = useState(false);
  const [olderError, setOlderError] = useState<ApiError>();
  const gapFetching = useRef(false);

  const finishedRecord = subagentTerminal(record.status);
  const detailPollMs = subagentPollIntervalMs({
    hidden: finishedRecord && !detail.error,
    hasActive: !finishedRecord,
    streamLive: projectStream === 'live',
    hasError: Boolean(detail.error),
  });
  useVisiblePoll(() => { if (detailPollMs !== null) detail.reload(false); }, detailPollMs ?? 60_000);
  useOnChange(() => detail.reload(false), [record.updated_at, itemTick]);

  // Monotonically retain every loaded event interval so refreshing the latest page never drops boundary rows (e.g. #201).
  useEffect(() => {
    const incoming = detail.data?.events;
    if (!incoming) return;
    let missingRange: { after: number; before: number } | null = null;
    setLoadedEvents(previous => {
      const merged = mergeSubagentEvents(previous, incoming);
      if (merged.gapAfter !== null && merged.gapBefore !== null) {
        missingRange = { after: merged.gapAfter, before: merged.gapBefore };
      }
      return merged.events;
    });
    setOlderNext(previous => {
      if (previous === null) return null;
      if (previous === undefined) return detail.data?.next_before ?? null;
      const latestBefore = detail.data?.next_before;
      return latestBefore != null ? Math.min(previous, latestBefore) : previous;
    });
    if (missingRange && !gapFetching.current) {
      const range: { after: number; before: number } = missingRange;
      gapFetching.current = true;
      void read('subagents.get', {
        project_id: projectId,
        subagent_id: record.id,
        after: range.after,
        limit: Math.min(1000, Math.max(200, range.before - range.after)),
      })
        .then(page => {
          setLoadedEvents(previous => mergeSubagentEvents(previous, page.events).events);
        })
        .catch(() => { /* Keep already-loaded events; next refresh or manual retry can bridge. */ })
        .finally(() => { gapFetching.current = false; });
    }
  }, [detail.data?.events, detail.data?.next_before, projectId, record.id]);

  const current = {...record, ...(detail.data && detail.data.updated_at >= record.updated_at ? detail.data : {}),
    task: detail.data?.task ?? record.task, output: detail.data?.output ?? record.output};
  const finished = subagentTerminal(current.status);
  const nextBefore = olderNext === undefined ? detail.data?.next_before : olderNext;
  const loadOlder = async () => {
    if (olderBusy || nextBefore == null) return;
    setOlderBusy(true); setOlderError(undefined);
    try {
      const page = await read('subagents.get', {project_id: projectId, subagent_id: record.id, before: nextBefore});
      setLoadedEvents(previous => mergeSubagentEvents(page.events, previous).events);
      setOlderNext(page.next_before);
    } catch (error) { setOlderError(toApiError(error)); }
    finally { setOlderBusy(false); }
  };
  const steps = useMemo(
    () => buildSteps(record.provider, subagentStepEvents(loadedEvents), finished),
    [loadedEvents, record.provider, finished],
  );
  const ancestors = subagentAncestors(record, records);
  const note = observationNote(current);
  return <Dialog open layout="drawer" onClose={onClose} title={record.title || (current.kind === 'workflow' ? tr('工作流详情', 'Workflow details') : tr('子任务详情', 'Subagent details'))}>
    <div className="native-subagent-detail">
      <div className="native-subagent-detail-state" data-status={current.status}><SubagentMark status={current.status} provider={current.provider} />
        <span>{nativeSubagentStatus(current.status)}</span>
        {current.kind === 'workflow' && <span className="native-subagent-kind">{tr('工作流', 'Workflow')}</span>}
        {(current.attempt_seq ?? 1) > 1 && <span className="native-subagent-attempt">{tr('第 ', 'Attempt #')}{current.attempt_seq}{tr(' 轮', '')}</span>}
        <span className="grow" />
        {onStop && current.can_stop && !finished && <button type="button" className="native-subagent-detail-stop"
          disabled={!!stopState && stopState.state !== 'rejected'} onClick={onStop}><Icon name="stop" size={13} />
          {stopState?.state === 'sending' || stopState?.state === 'accepted' ? tr('停止中…', 'Stopping…') : current.kind === 'workflow' ? tr('停止此工作流', 'Stop workflow') : tr('停止此任务', 'Stop task')}</button>}
      </div>
      {note && <p className="native-subagent-detail-note" role="status">{note}</p>}
      {stopState && !finished && <p className="native-subagent-detail-note" role="status">{stopState.message ?? tr('正在发送停止请求…', 'Sending stop request…')}</p>}
      {stopState?.state === 'unknown' && !finished && <button type="button" className="native-subagent-load" onClick={() => detail.reload(true)}>{tr('核对最新状态', 'Check latest state')}</button>}
      <dl className="native-subagent-meta">
        <div><dt>{tr('所属 Agent', 'Parent Agent')}</dt><dd>{[record.owner_name, ...ancestors.map(item => item.title)].join(' → ')}</dd></div>
        {current.kind === 'workflow' && <div><dt>{tr('工作流', 'Workflow')}</dt><dd>{current.workflow_name || tr('动态工作流', 'Dynamic workflow')}</dd></div>}
        <div><dt>{tr('模型', 'Model')}</dt><dd>{current.model || tr('原生运行时未提供', 'Not reported by runtime')}</dd></div>
        <div><dt>{tr('执行节点', 'Execution node')}</dt><dd>{record.execution_node}</dd></div>
        <div><dt>{tr('权限来源', 'Permission source')}</dt><dd>{tr('父 Agent 授权范围内，由原生运行时管理', 'Managed natively within the parent Agent’s authorization')}</dd></div>
      </dl>
      {current.task && <section><h3>{tr('任务要求', 'Task')}</h3><p className="native-subagent-task">{current.task}</p></section>}
      {current.activity && <p className="native-subagent-activity">{current.activity}</p>}
      <section><h3>{tr('输出', 'Output')}</h3>{current.output ? <Markdown text={current.output} streaming={!finished} />
        : <p className="native-subagent-empty">{finished ? tr('原生运行时未返回文本结果。', 'The native runtime did not return a text result.') : tr('等待子 Agent 输出…', 'Waiting for subagent output…')}</p>}</section>
      {(steps.length > 0 || nextBefore != null) && <section><h3>{tr('执行记录', 'Execution history')} <span>{steps.length}</span></h3>
        {nextBefore != null && <button type="button" className="native-subagent-load" disabled={olderBusy} onClick={() => void loadOlder()}>
          {olderBusy ? tr('正在加载…', 'Loading…') : tr('加载更早记录', 'Load earlier events')}</button>}
        <ErrorNote error={olderError} onRetry={() => void loadOlder()} /><div className="native-subagent-steps">
        {steps.map(step => <details key={step.id} data-status={step.status}><summary><span>{step.verb}</span><span>{step.target}</span></summary>
          {step.detail && <p>{step.detail}</p>}{step.output && <pre>{step.output}</pre>}
          {!step.detail && !step.output && step.result !== undefined && <pre>{typeof step.result === 'string' ? step.result : JSON.stringify(step.result, null, 2)}</pre>}
          {!step.detail && !step.output && step.result === undefined && <pre>{step.input ? JSON.stringify(step.input, null, 2) : step.toolName ?? step.kind}</pre>}
        </details>)}
      </div></section>}
      <ErrorNote error={detail.error} onRetry={() => detail.reload(true)} />
      <div className="native-subagent-detail-footer">{providers[record.provider]}<span>{current.updated_at ? new Date(current.updated_at).toLocaleString(getLocale()) : ''}</span></div>
    </div>
  </Dialog>;
}
