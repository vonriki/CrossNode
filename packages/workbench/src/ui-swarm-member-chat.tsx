import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type JSX } from 'react';
import type { SessionEvent } from '../../client/src/index.ts';
import { mutate, newId, read, type Data, type Params } from './lib-api.ts';
import { readAttachmentTransfer } from './lib-attachment-drop.ts';
import { attachmentLimitsForProvider } from './lib-chat-attachments.ts';
import { createComposerKeys } from './lib-composer-keys.ts';
import { ago, field } from './lib-format.ts';
import { useCoalesced, useResource } from './lib-hooks.ts';
import { t as tr, useLocale } from './lib-i18n.ts';
import { providerLabel } from './lib-labels.ts';
import { extractLiveTextDelta } from './lib-live-stream.ts';
import { buildSteps, type StepEvent } from './lib-steps.ts';
import { toast } from './lib-store.ts';
import { isCoordinatorCalmStandby } from './lib-swarm-core.ts';
import {
  boardKindLabel,
  memberStateLabel,
  memberTone,
  runtimeStateLabel,
  swarmMemberPresence,
  type SwarmBoardMessage,
  type SwarmMember,
  type SwarmSnapshot,
} from './lib-swarm.ts';
import { Avatar } from './ui-avatar.tsx';
import { MessageAttachments, PendingAttachments, useChatAttachments } from './ui-chat-attachments.tsx';
import { Icon } from './ui-icons.tsx';
import { Button, ErrorNote, Loading, useAction } from './ui-kit.tsx';
import { Markdown } from './ui-markdown.tsx';
import { StepGroup, useStepEvents } from './ui-steps.tsx';

export interface SwarmMemberChatDrawerProps {
  projectId: string;
  conversationId: string;
  swarm: SwarmSnapshot;
  member: SwarmMember;
  onClose: () => void;
  onChanged?: () => void;
  onOpenTelemetry?: (anchorEl: HTMLElement) => void;
  onFilterBoard?: (memberName: string) => void;
}

export interface MemberChatComposerGate {
  canSend: boolean;
  reasonZh: string | null;
  reasonEn: string | null;
}

export interface BuildMemberMessagePayloadInput {
  swarmId: string;
  memberName: string;
  text: string;
  artifactIds?: readonly string[];
  priority?: 'urgent' | 'normal';
  interruptIfUnsteerable?: boolean;
  idempotencyKey?: string;
}

type MemberSessionEntry = Data<'swarm.member_sessions'>['sessions'][number];
type MemberMessageResult = Data<'swarm.member_message'>;

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  dsh: 'DeepseekHarness',
  minimax: 'MiniMax',
  grok: 'Grok',
  zcode: 'ZCode',
  hermes: 'Hermes Agent',
};

const LIVE_SESSION_STATUSES = new Set([
  'active', 'running', 'starting', 'preparing', 'accepted', 'queued', 'cancelling',
]);

export function memberChatProviderLabel(provider: string): string {
  const key = provider.trim().toLowerCase();
  return PROVIDER_LABELS[key] ?? providerLabel[key] ?? provider;
}

export function memberChatComposerGate(swarmStatus: string, memberState: string): MemberChatComposerGate {
  if (swarmStatus !== 'active') {
    const reasons: Record<string, [string, string]> = {
      paused: ['Swarm 已暂停，恢复后才能向成员发送指令', 'Swarm is paused — resume it before messaging members'],
      needs_attention: ['Swarm 需要处理，请先处理异常后再向成员发送指令', 'Swarm needs attention — resolve issues before messaging members'],
      completed: ['Swarm 已完成，无法继续发送指令', 'Swarm has completed and no longer accepts messages'],
      cancelled: ['Swarm 已取消，无法继续发送指令', 'Swarm was cancelled and no longer accepts messages'],
      shutdown: ['Swarm 已结束，无法继续发送指令', 'Swarm has shut down and no longer accepts messages'],
    };
    const [reasonZh, reasonEn] = reasons[swarmStatus] ?? [
      '仅在 Swarm 进行中时才能向成员发送指令',
      'Members can only be messaged while the Swarm is active',
    ];
    return { canSend: false, reasonZh, reasonEn };
  }
  if (memberState === 'killed' || memberState === 'killing') {
    return { canSend: false, reasonZh: '该成员已移除', reasonEn: 'This member has been removed' };
  }
  if (memberState === 'unknown') {
    return {
      canSend: false,
      reasonZh: '该成员状态待核对，请先核对/重试',
      reasonEn: 'Member status is unknown — reconcile or retry first',
    };
  }
  return { canSend: true, reasonZh: null, reasonEn: null };
}

export function buildMemberMessagePayload(input: BuildMemberMessagePayloadInput): Params<'swarm.member_message'> {
  const seen = new Set<string>();
  const attachments: Array<{ artifact_id: string }> = [];
  for (const rawId of input.artifactIds ?? []) {
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    attachments.push({ artifact_id: id });
  }
  return {
    swarm_id: input.swarmId,
    member_name: input.memberName,
    text: input.text.trim(),
    attachments,
    priority: input.priority ?? 'urgent',
    interrupt_if_unsteerable: Boolean(input.interruptIfUnsteerable),
    idempotency_key: input.idempotencyKey?.trim() || newId('swmsg'),
  };
}

function asRec(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractTextFromBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .map((block) => asRec(block))
    .filter((rec): rec is Record<string, unknown> =>
      Boolean(rec && (rec.type === 'text' || rec.type === 'output_text') && typeof rec.text === 'string' && rec.text.trim()),
    )
    .map((rec) => String(rec.text).trim())
    .join('\n\n');
}

function extractReplyFromEvents(events: readonly StepEvent[] | null): string {
  if (!events?.length) return '';
  let latest = '';
  const deltaSegments: string[] = [];
  let currentDelta = '';
  const flushDelta = () => {
    const trimmed = currentDelta.trim();
    if (trimmed) deltaSegments.push(trimmed);
    currentDelta = '';
  };
  for (const event of events) {
    const payload = asRec(event.payload);
    if (!payload) continue;
    if (event.kind === 'session.output_recovered' && typeof payload.text === 'string' && payload.text.trim()) {
      flushDelta();
      latest = payload.text.trim();
      continue;
    }
    const native = asRec(payload.native) ?? payload;
    if (native.method === 'session/update') {
      if (asRec(native.crossnode)?.replay === true) continue;
      const update = asRec(asRec(native.params)?.update);
      if (
        event.kind === 'message.delta' &&
        update?.sessionUpdate === 'agent_message_chunk' &&
        asRec(update.content)?.type === 'text' &&
        typeof payload.text === 'string'
      ) {
        currentDelta += payload.text;
        continue;
      }
      if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
        flushDelta();
      }
      continue;
    }
    if (event.kind === 'message.delta' && typeof payload.text === 'string') {
      currentDelta += payload.text;
      continue;
    }
    if (native.type === 'assistant') {
      flushDelta();
      const msg = asRec(native.message);
      const fromBlocks = extractTextFromBlocks(msg?.content ?? native.content);
      if (fromBlocks) latest = fromBlocks;
      continue;
    }
    if (native.method === 'item/completed') {
      flushDelta();
      const item = asRec(asRec(native.params)?.item);
      if (item?.type === 'agentMessage') {
        const txt = typeof item.text === 'string' ? item.text.trim() : extractTextFromBlocks(item.content);
        if (txt) latest = txt;
      }
      continue;
    }
    const data = asRec(native.data) ?? asRec(native.params) ?? native;
    if (typeof data.final_text === 'string' && data.final_text.trim()) {
      flushDelta();
      latest = data.final_text.trim();
    } else if (typeof data.assistant_text === 'string' && data.assistant_text.trim()) {
      flushDelta();
      latest = data.assistant_text.trim();
    } else if ((native.type === 'result' || native.eventType === 'assistant/message') && typeof data.result === 'string' && data.result.trim()) {
      flushDelta();
      latest = data.result.trim();
    } else if (native.eventType === 'assistant/message' || native.type === 'assistant_message') {
      flushDelta();
      const txt = typeof data.text === 'string' ? data.text.trim() : extractTextFromBlocks(data.content);
      if (txt) latest = txt;
    }
  }
  flushDelta();
  return latest || deltaSegments.join('\n\n');
}

export function extractMemberSessionReply(input: {
  assistantOutput?: MemberSessionEntry['assistant_output'];
  assistantText?: string | null;
  events?: readonly StepEvent[] | null;
  sessionResult?: unknown;
}): string {
  const messages = input.assistantOutput?.messages;
  if (Array.isArray(messages) && messages.length > 0) {
    const parts = messages
      .map((msg) => (typeof msg.text === 'string' ? msg.text.trim() : ''))
      .filter(Boolean);
    if (parts.length > 0) return parts.join('\n\n');
  }
  if (typeof input.assistantText === 'string' && input.assistantText.trim()) {
    return input.assistantText.trim();
  }
  const fromEvents = extractReplyFromEvents(input.events ?? null);
  if (fromEvents) return fromEvents;
  const res = asRec(input.sessionResult);
  const fallback = field<string>(res, 'final_text') ?? field<string>(res, 'output_text') ?? field<string>(res, 'assistant_text') ?? field<string>(res, 'result');
  return typeof fallback === 'string' ? fallback.trim() : '';
}

function sessionStatusMeta(status: string, live: boolean): { label: string; tone: string } {
  if (live) return { label: tr('运行中', 'Live'), tone: 'live' };
  if (status === 'succeeded' || status === 'completed') return { label: tr('已完成', 'Done'), tone: 'ok' };
  if (status === 'failed') return { label: tr('失败', 'Failed'), tone: 'bad' };
  if (status === 'cancelled' || status === 'stopped') return { label: tr('已停止', 'Stopped'), tone: 'muted' };
  if (status === 'unknown') return { label: tr('状态待核对', 'Unknown'), tone: 'attention' };
  return { label: status, tone: 'muted' };
}

function deliveryToastText(result: MemberMessageResult, memberName: string): string {
  const delivery = result.urgent_receipts[0]?.delivery;
  if (delivery === 'mid_turn_steer') return tr(`已实时注入 @${memberName} 当前轮次`, `Steered into @${memberName}'s active turn`);
  if (delivery === 'cancelled_and_requeued') return tr(`已中断本轮并带附件重排 @${memberName}`, `Interrupted turn and requeued @${memberName} with attachments`);
  if (delivery === 'queued_next_turn') return tr(`已排队，将在 @${memberName} 本轮结束后送达`, `Queued for @${memberName}'s next turn`);
  return tr(`已发送给 @${memberName}`, `Sent to @${memberName}`);
}

interface LiveDeltaChunk {
  seq: number;
  text: string;
  sep: boolean;
}

function SessionTurnBody({
  projectId, provider, entry, live, onRefreshSessions,
}: {
  projectId: string;
  provider: string;
  entry: MemberSessionEntry;
  live: boolean;
  onRefreshSessions?: () => void;
}) {
  const locale = useLocale();
  const sessionId = entry.session_id;
  const baseSeq = entry.assistant_output_seq ?? 0;
  const baseSeqRef = useRef(baseSeq);
  baseSeqRef.current = baseSeq;
  const liveRef = useRef(live);
  liveRef.current = live;
  const lastLiveSeqRef = useRef(0);
  const pendingSepRef = useRef(false);
  const hasStreamedTextRef = useRef(false);
  const [liveDeltas, setLiveDeltas] = useState<LiveDeltaChunk[]>([]);

  useEffect(() => {
    lastLiveSeqRef.current = 0;
    pendingSepRef.current = false;
    hasStreamedTextRef.current = false;
    setLiveDeltas([]);
  }, [sessionId]);

  useEffect(() => {
    if (!live) {
      pendingSepRef.current = false;
      setLiveDeltas((prev) => (prev.length > 0 ? [] : prev));
      return;
    }
    if (baseSeq > 0) {
      setLiveDeltas((prev) => {
        const next = prev.filter((chunk) => chunk.seq > baseSeq);
        return next.length === prev.length ? prev : next;
      });
    }
  }, [live, baseSeq]);

  const handleLiveEvent = useCallback((event: StepEvent & { sequence: number }) => {
    if (!liveRef.current) return;
    if (event.kind === 'session.activity') return;
    if (event.sequence <= baseSeqRef.current || event.sequence <= lastLiveSeqRef.current) return;
    lastLiveSeqRef.current = event.sequence;
    if (
      event.kind === 'turn.finished' ||
      /^session\.(succeeded|failed|cancelled|unknown|cleaned_up)$/.test(event.kind)
    ) {
      onRefreshSessions?.();
      return;
    }
    const classified = extractLiveTextDelta(
      'swarm-mc:' + sessionId,
      event as unknown as SessionEvent,
    );
    if (classified.kind === 'delta') {
      const sep = pendingSepRef.current;
      pendingSepRef.current = false;
      hasStreamedTextRef.current = true;
      setLiveDeltas((prev) => [
        ...prev.filter((chunk) => chunk.seq > baseSeqRef.current),
        { seq: event.sequence, text: classified.text, sep },
      ]);
    } else if (classified.kind === 'structural') {
      if (hasStreamedTextRef.current) pendingSepRef.current = true;
      onRefreshSessions?.();
    }
  }, [sessionId, onRefreshSessions]);

  const { events, truncated, error, root, retry } = useStepEvents(sessionId, live, provider, handleLiveEvent);
  const [stepsOpen, setStepsOpen] = useState(live);
  const session = useResource('swarm-mc-session:' + sessionId, (signal) =>
    read('sessions.get', { session_id: sessionId }, signal),
  );
  const steps = useMemo(() => {
    void locale;
    return events ? buildSteps(provider, events, !live) : [];
  }, [events, live, provider, locale]);

  const baseReplyText = useMemo(
    () =>
      extractMemberSessionReply({
        assistantOutput: entry.assistant_output,
        assistantText: entry.assistant_text,
        events,
        sessionResult: session.data?.result,
      }),
    [entry.assistant_output, entry.assistant_text, events, session.data],
  );

  const replyText = useMemo(() => {
    if (!live || liveDeltas.length === 0) return baseReplyText;
    const pending = liveDeltas.filter((chunk) => chunk.seq > baseSeq);
    if (pending.length === 0) return baseReplyText;
    const lastBaseMsg = entry.assistant_output?.messages.at(-1);
    const baseEndedMessage = Boolean(lastBaseMsg && lastBaseMsg.status !== 'streaming');
    let combined = baseReplyText;
    for (let i = 0; i < pending.length; i++) {
      const chunk = pending[i];
      if (combined && (chunk.sep || (i === 0 && baseEndedMessage)) && !combined.endsWith('\n\n')) {
        combined += '\n\n';
      }
      combined += chunk.text;
    }
    return combined;
  }, [baseReplyText, live, liveDeltas, baseSeq, entry.assistant_output]);

  const sessionError = useMemo(() => {
    const err = field<{ code?: string; message?: string }>(asRec(session.data?.result), 'error');
    return err?.message ? (err.code ? `${err.code}: ${err.message}` : err.message) : null;
  }, [session.data]);

  return (
    <div ref={root} className="swarm-mc-turn-body">
      {error ? (
        <ErrorNote error={error} onRetry={retry} />
      ) : !events ? (
        <span className="swarm-mc-turn-loading">
          {live ? tr('连接实时步骤流…', 'Streaming live steps…') : tr('读取执行步骤…', 'Loading steps…')}
        </span>
      ) : steps.length > 0 ? (
        <StepGroup
          projectId={projectId}
          steps={steps}
          live={live}
          open={stepsOpen}
          provider={provider}
          onToggle={() => setStepsOpen((value) => !value)}
          foot={truncated ? <div className="steps-foot">{tr('步骤较多，仅展示前一部分。', 'Showing the first steps of this turn.')}</div> : null}
        />
      ) : null}
      {replyText ? (
        <div className="swarm-mc-reply"><Markdown text={replyText} streaming={live} /></div>
      ) : !live && events && steps.length === 0 && !sessionError ? (
        <p className="swarm-mc-turn-empty">{tr('本轮未产生可展示的文本输出或步骤。', 'No text output or tool steps recorded for this turn.')}</p>
      ) : null}
      {sessionError ? (
        <div className="swarm-mc-turn-err" role="alert"><Icon name="alert" size={14} /><span>{sessionError}</span></div>
      ) : null}
    </div>
  );
}

function SessionTurnView({
  projectId, provider, entry, turnIndex, isLive, defaultExpanded, onRefreshSessions,
}: {
  projectId: string;
  provider: string;
  entry: MemberSessionEntry;
  turnIndex: number;
  isLive: boolean;
  defaultExpanded: boolean;
  onRefreshSessions?: () => void;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  useEffect(() => { if (isLive) setExpanded(true); }, [isLive]);
  const meta = sessionStatusMeta(entry.status, isLive);

  return (
    <section className="swarm-mc-turn" data-live={isLive ? '1' : undefined} data-open={expanded ? '1' : '0'}>
      <button type="button" className="swarm-mc-turn-head" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
        <Icon name="chev" size={13} className="swarm-mc-chev" />
        <span className="swarm-mc-turn-title">{tr(`轮次 #${turnIndex}`, `Turn #${turnIndex}`)}</span>
        <span className="swarm-mc-turn-pill" data-tone={meta.tone}><i aria-hidden="true" />{meta.label}</span>
        {entry.board_seq_at_settle !== null ? <span className="swarm-mc-turn-seq">#{entry.board_seq_at_settle}</span> : null}
        <span className="swarm-mc-turn-time">{ago(entry.created_at)}</span>
      </button>
      {expanded ? (
        <SessionTurnBody
          projectId={projectId}
          provider={provider}
          entry={entry}
          live={isLive}
          onRefreshSessions={onRefreshSessions}
        />
      ) : null}
    </section>
  );
}

export function SwarmMemberChatDrawer({
  projectId,
  conversationId,
  swarm,
  member,
  onClose,
  onChanged,
  onOpenTelemetry,
  onFilterBoard,
}: SwarmMemberChatDrawerProps): JSX.Element {
  useLocale();
  const swarmId = swarm.swarm.id;
  const calmStandby = isCoordinatorCalmStandby(member, swarm);
  const tone = memberTone(member, { calmStandby });
  const gate = memberChatComposerGate(swarm.swarm.status, member.member_state);

  const sessionsRes = useResource(
    `swarm-member-sessions:${swarmId}:${member.name}`,
    (signal) => read('swarm.member_sessions', { swarm_id: swarmId, member_name: member.name, limit: 30 }, signal),
  );
  const refreshSessions = useCoalesced(() => sessionsRes.reload(), 200);
  const triggerKey = `${swarm.swarm.board_head_seq}:${member.active_session_id ?? ''}:${member.member_state}`;
  const prevTriggerRef = useRef(triggerKey);
  useEffect(() => {
    if (triggerKey !== prevTriggerRef.current) {
      prevTriggerRef.current = triggerKey;
      refreshSessions();
    }
  }, [triggerKey, refreshSessions]);

  const [briefOpen, setBriefOpen] = useState(false);
  const [text, setText] = useState('');
  const [priority, setPriority] = useState<'urgent' | 'normal'>('urgent');
  const [interruptIfUnsteerable, setInterruptIfUnsteerable] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const keysRef = useRef(createComposerKeys());
  const sendAction = useAction();

  const limits = useMemo(() => attachmentLimitsForProvider(member.provider), [member.provider]);
  const attachments = useChatAttachments(projectId, limits, `swarm-member:${conversationId}:${swarmId}:${member.name}`);
  const uploading = attachments.items.some((item) => item.state === 'queued' || item.state === 'uploading');
  const sending = sendAction.busy === 'send';
  const showInterruptToggle = member.member_state === 'working' && priority === 'urgent' && attachments.items.length > 0;
  useEffect(() => { if (!showInterruptToggle) setInterruptIfUnsteerable(false); }, [showInterruptToggle]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.isComposing) onClose(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const fullBrief = sessionsRes.data?.full_brief ?? (member.role === 'coordinator' ? swarm.swarm.goal : null);
  const briefSeq = sessionsRes.data?.brief_seq ?? null;
  const sessions = sessionsRes.data?.sessions ?? [];
  const recentDirectives = useMemo<SwarmBoardMessage[]>(
    () => swarm.recent_messages.filter((m) => m.kind === 'directive' && (m.mentions.includes(member.name) || m.sender_name === member.name)).slice(-4).reverse(),
    [swarm.recent_messages, member.name],
  );

  const receiveFiles = useCallback((transfer: DataTransfer | null) => {
    if (!transfer) return false;
    const incoming = readAttachmentTransfer(transfer);
    if (!incoming.handled) return false;
    if (!gate.canSend || sending) attachments.reportError(tr('当前无法添加附件。', 'Cannot attach files right now.'));
    else if (incoming.error) attachments.reportError(incoming.error);
    else attachments.add(incoming.files);
    return true;
  }, [attachments, gate.canSend, sending]);

  const canSubmit = gate.canSend && !sending && !uploading && (text.trim().length > 0 || attachments.ids.length > 0);
  const submit = useCallback(async () => {
    if (!canSubmit) return;
    const payload = buildMemberMessagePayload({
      swarmId,
      memberName: member.name,
      text,
      artifactIds: attachments.ids,
      priority,
      interruptIfUnsteerable: showInterruptToggle && interruptIfUnsteerable,
    });
    const result = await sendAction.run('send', () =>
      mutate('swarm.member_message', payload, tr(`向 @${member.name} 发送指令`, `Message @${member.name}`), { project_id: projectId }),
    );
    if (!result) return;
    toast(deliveryToastText(result, member.name), 'ok');
    setText('');
    attachments.clear();
    setInterruptIfUnsteerable(false);
    refreshSessions();
    onChanged?.();
  }, [canSubmit, swarmId, member.name, text, attachments, priority, showInterruptToggle, interruptIfUnsteerable, sendAction, projectId, refreshSessions, onChanged]);

  const modelEffort = [member.model, member.reasoning_effort].filter(Boolean).join(' · ');

  return (
    <aside
      className="swarm-member-chat"
      role="region"
      aria-label={tr(`@${member.name} 成员对话`, `Direct chat with @${member.name}`)}
      data-member={member.name}
      data-swarm-status={swarm.swarm.status}
    >
      <header className="swarm-mc-head">
        <span className="swarm-figure" data-tone={tone} style={{ '--swarm-fig': '38px' } as CSSProperties}>
          <Avatar
            seedId={member.agent_profile_id}
            provider={member.provider}
            size={38}
            framing="portrait"
            surface="board"
            animated
            label={member.name}
            state={swarmMemberPresence(member, swarm.swarm.status, calmStandby)}
            waitingForUser={member.member_state === 'waiting_for_user' && !calmStandby}
          />
        </span>
        <div className="swarm-mc-identity">
          <div className="swarm-mc-title-row">
            <b className="swarm-mc-name">@{member.name}</b>
            <span className="swarm-role-badge">{member.role === 'coordinator' ? tr('主控', 'Lead') : tr('队员', 'Worker')}</span>
            <span className="swarm-state" data-tone={tone}>
              <i aria-hidden="true" />
              {memberStateLabel(member.member_state, { calmStandby })}
              {member.runtime_state === 'reconnecting' ? <em>{runtimeStateLabel('reconnecting')}</em> : null}
            </span>
          </div>
          <div className="swarm-mc-meta-row">
            <span className="swarm-mc-provider">{memberChatProviderLabel(member.provider)}</span>
            {modelEffort ? <span className="swarm-mc-model" title={modelEffort}>{modelEffort}</span> : null}
            {member.workspace_mode === 'worktree' ? (
              <span className="swarm-mc-tag" title={member.checkout_id}>
                <Icon name="branch" size={11} />{tr('独立工作树', 'Worktree')}
              </span>
            ) : null}
          </div>
        </div>
        <div className="swarm-mc-actions">
          {onOpenTelemetry ? <Button small variant="quiet" icon="usage" onClick={(e) => onOpenTelemetry(e.currentTarget)}>{tr('状态', 'Status')}</Button> : null}
          {onFilterBoard ? <Button small variant="quiet" icon="records" onClick={() => onFilterBoard(member.name)}>{tr('看板', 'Board')}</Button> : null}
          <Button small variant="quiet" icon="close" iconOnly aria-label={tr('关闭成员对话', 'Close member chat')} onClick={onClose}>{tr('关闭', 'Close')}</Button>
        </div>
      </header>

      <div className="swarm-mc-body">
        {fullBrief ? (
          <section className="swarm-mc-brief" data-open={briefOpen ? '1' : '0'}>
            <button type="button" className="swarm-mc-brief-toggle" aria-expanded={briefOpen} onClick={() => setBriefOpen((o) => !o)}>
              <Icon name="chev" size={13} className="swarm-mc-chev" />
              <span>{tr('任务说明', 'Assignment brief')}</span>
              {briefSeq !== null ? <span className="swarm-mc-turn-seq">#{briefSeq}</span> : null}
            </button>
            {briefOpen ? <div className="swarm-mc-brief-content"><Markdown text={fullBrief} /></div> : null}
          </section>
        ) : null}

        {recentDirectives.length > 0 ? (
          <section className="swarm-mc-directives" aria-label={tr('近期定向指令', 'Recent directives')}>
            <h4 className="swarm-mc-section-label">{tr('近期定向指令', 'Recent directives')}<small>{recentDirectives.length}</small></h4>
            <div className="swarm-mc-directive-list">
              {recentDirectives.map((msg) => (
                <article key={msg.seq} className="swarm-mc-directive">
                  <div className="swarm-mc-directive-meta">
                    <b>{msg.sender_name ? '@' + msg.sender_name : tr('你', 'You')}</b>
                    <span>{boardKindLabel(msg.kind)}</span>
                    <span className="swarm-mc-turn-seq">#{msg.seq}</span>
                    <span className="swarm-mc-turn-time">{ago(msg.created_at)}</span>
                  </div>
                  <p className="swarm-mc-directive-body">{msg.body}</p>
                  {msg.artifact_ids.length > 0 ? (
                    <MessageAttachments projectId={projectId} attachments={msg.artifact_ids.map((artifact_id) => ({ artifact_id }))} compact />
                  ) : null}
                </article>
              ))}
            </div>
          </section>
        ) : null}

        <section className="swarm-mc-sessions" aria-label={tr('成员执行轮次', 'Member sessions')}>
          <div className="swarm-mc-section-head">
            <h4 className="swarm-mc-section-label">
              {tr('执行轮次与步骤', 'Turns & live steps')}
              {sessions.length > 0 ? <small>{sessions.length}</small> : null}
            </h4>
            <button type="button" className="swarm-mc-refresh-btn" onClick={() => sessionsRes.reload()} aria-label={tr('刷新轮次', 'Refresh turns')}>
              <Icon name="refresh" size={12} />
            </button>
          </div>
          {sessionsRes.error ? (
            <ErrorNote error={sessionsRes.error} onRetry={sessionsRes.reload} />
          ) : sessionsRes.loading && !sessionsRes.data ? (
            <Loading label={tr('读取成员轮次', 'Loading member turns')} />
          ) : sessions.length === 0 ? (
            <p className="swarm-mc-empty">{tr('该成员尚未开始执行轮次。', 'This member has not started any turns yet.')}</p>
          ) : (
            <div className="swarm-mc-turn-list">
              {sessions.map((entry, index) => {
                const isLive = entry.session_id === member.active_session_id || LIVE_SESSION_STATUSES.has(entry.status);
                return (
                  <SessionTurnView
                    key={entry.session_id}
                    projectId={projectId}
                    provider={member.provider}
                    entry={entry}
                    turnIndex={sessions.length - index}
                    isLive={isLive}
                    defaultExpanded={isLive || index === 0}
                    onRefreshSessions={refreshSessions}
                  />
                );
              })}
            </div>
          )}
        </section>
      </div>

      <footer className="swarm-mc-composer" data-disabled={gate.canSend ? undefined : '1'}>
        {!gate.canSend ? (
          <div className="swarm-mc-gate" role="status">
            <Icon name="info" size={14} /><span>{tr(gate.reasonZh ?? '', gate.reasonEn ?? '')}</span>
          </div>
        ) : null}
        <ErrorNote error={sendAction.error} onDismiss={sendAction.clear} />
        <PendingAttachments value={attachments} disabled={!gate.canSend || sending} />
        <div
          className="swarm-mc-input-box"
          onDragOver={(e) => { if (gate.canSend && !sending) e.preventDefault(); }}
          onDrop={(e) => { if (receiveFiles(e.dataTransfer)) e.preventDefault(); }}
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            disabled={!gate.canSend || sending}
            aria-label={tr(`给 @${member.name} 添加附件`, `Attach files for @${member.name}`)}
            onChange={(e) => { attachments.add(Array.from(e.currentTarget.files ?? [])); e.currentTarget.value = ''; }}
          />
          <textarea
            className="swarm-mc-textarea"
            rows={2}
            value={text}
            disabled={!gate.canSend || sending}
            placeholder={
              gate.canSend
                ? tr(`向 @${member.name} 发送定向指令…（Enter 发送，Shift+Enter 换行）`, `Direct message @${member.name}… (Enter to send, Shift+Enter for newline)`)
                : tr('当前无法发送指令', 'Messaging is currently unavailable')
            }
            aria-label={tr(`向 @${member.name} 发送消息`, `Message @${member.name}`)}
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => { if (receiveFiles(e.clipboardData)) e.preventDefault(); }}
            onCompositionStart={() => keysRef.current.compositionStart()}
            onCompositionEnd={() => keysRef.current.compositionEnd()}
            onKeyUp={(e) => keysRef.current.keyUp(e)}
            onBlur={() => keysRef.current.reset()}
            onKeyDown={(e) => {
              const action = keysRef.current.keyDown({
                key: e.key, shiftKey: e.shiftKey, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey,
                repeat: e.repeat, isComposing: e.nativeEvent.isComposing, keyCode: e.nativeEvent.keyCode,
              });
              if (action === 'ignore') e.preventDefault();
              else if (action === 'send') { e.preventDefault(); void submit(); }
            }}
          />
          <div className="swarm-mc-toolbar">
            <div className="swarm-mc-toolbar-left">
              <button type="button" className="swarm-mc-tool-btn" disabled={!gate.canSend || sending} title={tr('添加图片或文件附件', 'Attach images or files')} aria-label={tr('添加附件', 'Attach files')} onClick={() => fileInputRef.current?.click()}>
                <Icon name="upload" size={14} /><span>{tr('附件', 'Attach')}</span>
              </button>
              <div className="swarm-mc-priority" role="group" aria-label={tr('发送优先级', 'Priority')}>
                <button type="button" disabled={!gate.canSend || sending} aria-pressed={priority === 'urgent'} onClick={() => setPriority('urgent')}>{tr('紧急', 'Urgent')}</button>
                <button type="button" disabled={!gate.canSend || sending} aria-pressed={priority === 'normal'} onClick={() => setPriority('normal')}>{tr('常规', 'Normal')}</button>
              </div>
            </div>
            <Button small variant="primary" icon="send" busy={sending} disabled={!canSubmit} onClick={() => void submit()}>{tr('发送', 'Send')}</Button>
          </div>
          {showInterruptToggle ? (
            <label className="swarm-mc-interrupt-check">
              <input type="checkbox" checked={interruptIfUnsteerable} disabled={!gate.canSend || sending} onChange={(e) => setInterruptIfUnsteerable(e.target.checked)} />
              <span>{tr('中断当前轮次并携带附件重新派发', 'Interrupt active turn and requeue with attachments')}</span>
            </label>
          ) : null}
        </div>
      </footer>
    </aside>
  );
}
