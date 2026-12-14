import { Fragment, cloneElement, memo, useEffect, useMemo, useState, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import type { SpinnerActivityLike } from './lib-agent-activity.ts';
import { buildPlan, getCachedPlan, setCachedPlan, type Plan } from './lib-plan.ts';
import { buildSteps } from './lib-steps.ts';
import { timelineSegments } from './lib-turn-timeline.ts';
import { t as tr, opT, useLocale } from './lib-i18n.ts';
import { href } from './lib-hooks.ts';
import type { Interjection, ReplyTimelinePart } from './lib-interjection-transcript.ts';
import { AssistantMessagePart } from './ui-assistant-output.tsx';
import { ReplyImageContext } from './ui-reply-image.tsx';
import type { ReplyImageSnapshot } from '../../contracts/src/assistant-output.ts';
import type { ChatMessage } from './ui-conversation.tsx';
import { ErrorNote } from './ui-kit.tsx';
import { Icon } from './ui-icons.tsx';
import { PlanCard } from './ui-plan.tsx';
import { StepGroup, useStepEvents } from './ui-steps.tsx';
import { UserQuestionEntries } from './ui-user-questions.tsx';
import { extractClaudeTurnTokens } from './lib-claude-spinner.ts';
import { ClaudeLiveSpinner } from './ui-claude-spinner.tsx';
import { extractAntigravityTurnTokens } from './lib-antigravity-spinner.ts';
import { AntigravityLiveSpinner } from './ui-antigravity-spinner.tsx';
import { extractCodexTurnTokens, extractDshTurnTokens, extractGrokTurnTokens, extractHermesTurnTokens, extractMinimaxTurnTokens } from './lib-provider-spinner.ts';
import { CodexLiveSpinner, DshLiveSpinner, GrokLiveSpinner, HermesLiveSpinner, MinimaxLiveSpinner } from './ui-provider-spinner.tsx';

export type TurnExecution = {
  provider: string;
  sessionId: string;
  live: boolean;
  interrupted?: boolean;
  startedAt?: string | null;
  activity?: SpinnerActivityLike | null;
  /** When true, lift the live plan card into the composer dock instead of rendering it inline. */
  dockPlan?: boolean;
  initialPlan?: Plan | null;
  onPlanChange?: (sessionId: string, plan: Plan | null) => void;
  /** Hide the live spinner's elapsed time when a surrounding header already shows it. */
  hideElapsed?: boolean;
};
export type ReplyElement = ReactElement<ComponentProps<typeof ChatMessage>>;

function LegacyTimelineText({ scopeKey, snapshots, children }: {
  scopeKey: string;
  snapshots?: ReadonlyArray<ReplyImageSnapshot>;
  children: ReactNode;
}) {
  const value = useMemo(() => ({ scopeKey, snapshots }), [scopeKey, snapshots]);
  return <ReplyImageContext.Provider value={value}>{children}</ReplyImageContext.Provider>;
}

function thinkingFirstLine(text: string) {
  const first = text.split('\n').map(line => line.trim()).find(Boolean) ?? '';
  const chars = Array.from(first);
  return chars.length > 96 ? chars.slice(0, 96).join('').trimEnd() + '…' : first;
}

function Thinking({ text, active }: { text: string; active?: boolean }) {
  const [userOpen, setUserOpen] = useState(false);
  const firstLine = thinkingFirstLine(text);
  const trimmed = text.trim();
  const canExpand = trimmed !== firstLine;
  // One quiet line, live or not: auto-opening the full thought and folding it once work moved on
  // made the whole conversation jump. The reader opens it on demand.
  const open = canExpand && userOpen;
  const label = active ? tr('思考中', 'Thinking') : tr('思考', 'Thought');
  return <div className="timeline-thinking" data-active={active ? '1' : undefined} data-open={open ? '1' : '0'}>
    {active ? <i className="status-dot" aria-hidden="true" data-state="running" /> : null}
    {canExpand ? (
      <button
        type="button"
        className="timeline-thinking-toggle"
        aria-expanded={open}
        onClick={() => setUserOpen(!open)}
      >
        <span className="timeline-thinking-label">{label}</span>
        {!open ? <span className="timeline-thinking-preview">{firstLine}</span> : null}
        <Icon name="chev" size={12} className="timeline-thinking-chev" />
      </button>
    ) : (
      <div className="timeline-thinking-static">
        <span className="timeline-thinking-label">{label}</span>
        <span className="timeline-thinking-preview">{firstLine}</span>
      </div>
    )}
    {open ? <div className="timeline-thinking-body"><p>{text}</p></div> : null}
  </div>;
}

export const TurnTimeline = memo(function TurnTimeline({ element, parts, projectId, execution: { provider, sessionId, live, interrupted, startedAt, activity, dockPlan, initialPlan, onPlanChange, hideElapsed },
  renderInput, onQuestionChanged, memberName, renderCall }: {
  element: ReplyElement;
  parts: ReplyTimelinePart[];
  projectId: string;
  execution: TurnExecution;
  renderInput: (item: Interjection) => ReactNode;
  /** Collaborator calls sent while this reply was being written. */
  renderCall?: (batchId: string) => ReactNode;
  onQuestionChanged: () => void;
  memberName?: (memberId: string) => string | undefined;
}) {
  const locale = useLocale();
  const { events, truncated, error, root, liveUsage, liveUsageTick, retry, historyLoaded, lastSequence } = useStepEvents(sessionId, live, provider);
  const steps = useMemo(() => {
    void locale;
    return events ? buildSteps(provider, events, !live) : [];
  }, [events, live, provider, locale]);
  const cachedPlan = getCachedPlan(sessionId);
  const fallbackPlan = initialPlan ?? cachedPlan ?? null;
  const eventsPlan = useMemo(() => (events ? buildPlan(provider, events) : null), [events, provider]);
  const plan =
    eventsPlan ??
    (!historyLoaded || truncated || (fallbackPlan !== null && lastSequence < fallbackPlan.sequence)
      ? fallbackPlan
      : null);
  useEffect(() => {
    if (plan) {
      setCachedPlan(sessionId, plan);
    } else if (historyLoaded && !truncated && !initialPlan) {
      setCachedPlan(sessionId, null);
    }
  }, [sessionId, plan, historyLoaded, truncated, initialPlan]);
  // Do not splice the plan between tool steps or thinking blocks: keep contiguous operations
  // intact, dock the live plan above the composer when supported, and place non-docked plans
  // right before the final answer (or at the bottom of the turn's work).
  const segments = useMemo(() => timelineSegments(parts, steps, null), [parts, steps]);
  useEffect(() => {
    if (!dockPlan || !onPlanChange) return;
    if (!plan && !historyLoaded) return;
    onPlanChange(sessionId, plan);
  }, [dockPlan, onPlanChange, sessionId, plan, historyLoaded]);
  useEffect(() => {
    if (!dockPlan || !onPlanChange) return;
    return () => onPlanChange(sessionId, null);
  }, [dockPlan, onPlanChange, sessionId]);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const { assistantOutput, streaming, pending, text } = element.props;
  const claudeLive = provider === 'claude' && live;
  const antigravityLive = provider === 'antigravity' && live;
  const codexLive = provider === 'codex' && live;
  const dshLive = provider === 'dsh' && live;
  const minimaxLive = provider === 'minimax' && live;
  const grokLive = provider === 'grok' && live;
  const hermesLive = provider === 'hermes' && live;
  const customLiveSpinner = claudeLive || antigravityLive || codexLive || dshLive || minimaxLive || grokLive || hermesLive;
  const claudeTokens = useMemo(() => {
    void liveUsageTick;
    return claudeLive ? extractClaudeTurnTokens(events ?? [], liveUsage) : undefined;
  }, [claudeLive, events, liveUsage, liveUsageTick]);
  const antigravityTokens = useMemo(
    () => (antigravityLive ? extractAntigravityTurnTokens(events ?? []) : undefined),
    [antigravityLive, events],
  );
  const codexTokens = useMemo(
    () => (codexLive ? extractCodexTurnTokens(events ?? []) : undefined),
    [codexLive, events],
  );
  const dshTokens = useMemo(() => {
    void liveUsageTick;
    return dshLive ? extractDshTurnTokens(sessionId, events ?? []) : undefined;
  }, [dshLive, sessionId, events, liveUsageTick]);
  const minimaxTokens = useMemo(() => {
    void liveUsageTick;
    return minimaxLive ? extractMinimaxTurnTokens(events ?? [], sessionId) : undefined;
  }, [minimaxLive, sessionId, events, liveUsageTick]);
  const grokTokens = useMemo(() => {
    void liveUsageTick;
    return grokLive ? extractGrokTurnTokens(events ?? [], sessionId) : undefined;
  }, [grokLive, sessionId, events, liveUsageTick]);
  const hermesTokens = useMemo(() => {
    void liveUsageTick;
    return hermesLive ? extractHermesTurnTokens(events ?? [], sessionId) : undefined;
  }, [hermesLive, sessionId, events, liveUsageTick]);
  const streamText = !!streaming && assistantOutput?.status === 'streaming' && !assistantOutput.rebuilding;
  const lastGroup = segments.findLastIndex(segment => segment.kind === 'steps');
  // A group is still in progress only while nothing has been said after it.
  const groupDone = lastGroup >= 0 && segments.slice(lastGroup + 1)
    .some(segment => segment.kind === 'text' || segment.kind === 'message');
  const showInlinePlan = !!plan && !dockPlan;
  const inlinePlanBeforeIndex = showInlinePlan
    ? segments.findLastIndex(
        segment =>
          (segment.kind === 'message' && !segment.progress && !segment.original) ||
          segment.kind === 'text',
      )
    : -1;
  const recordHref = href({ project: projectId, view: 'sessions', item: sessionId });
  return <div ref={root} className="turn-timeline" data-live={live ? '1' : undefined} data-provider={provider}>
    {error ? <ErrorNote error={error} onRetry={retry} /> : null}
    {segments.map((segment, index) => {
      const planBefore = showInlinePlan && index === inlinePlanBeforeIndex && plan
        ? <PlanCard key={'plan:' + plan.id} plan={plan} live={live} interrupted={interrupted} />
        : null;
      let node: ReactNode = null;
      switch (segment.kind) {
        case 'input': node = <Fragment key={'input:' + segment.item.id}>{renderInput(segment.item)}</Fragment>; break;
        case 'call': node = <Fragment key={'call:' + segment.item.id}>{renderCall?.(segment.item.id)}</Fragment>; break;
        case 'question': node = <UserQuestionEntries key={'question:' + segment.item.id}
          records={[segment.item]} onChanged={onQuestionChanged} memberName={memberName} />; break;
        case 'plan': node = plan ? <PlanCard key={segment.id} plan={plan} live={live} interrupted={interrupted} /> : null; break;
        case 'steps': {
          // A block with no operations yet (or ever) is just its thought line. When the first
          // operation joins it, it becomes a step group: one line either way, so nothing jumps.
          if (segment.steps.every(step => step.kind === 'thinking')) {
            node = <Fragment key={'steps:' + segment.id}>{segment.steps.map((step, at) => <Thinking
              key={'thinking:' + step.id}
              text={step.detail ?? ''}
              active={live && index === segments.length - 1 && at === segment.steps.length - 1}
            />)}</Fragment>;
            break;
          }
          const hasRunning = segment.steps.some(step => step.status === 'running');
          const groupLive = live && (hasRunning || (index === lastGroup && !groupDone));
          // Folded by default, live or not: the heading names the current action; the list opens on demand.
          const isOpen = expanded[segment.id] ?? false;
          node = <StepGroup key={'steps:' + segment.id} projectId={projectId} steps={segment.steps}
            live={groupLive} open={isOpen}
            onToggle={() => setExpanded(previous => ({ ...previous, [segment.id]: !isOpen }))}
            foot={truncated && index === lastGroup ? <div className="steps-foot">
              {opT('步骤较多，这里只列出前一部分，完整内容见', 'Only the first steps are shown. See all in')}{' '}
              <a className="steps-link" href={recordHref}>{opT('执行记录', 'Execution records')}</a>.
            </div> : null} />;
          break;
        }
        case 'message': node = <div
          key={'message:' + segment.id}
          className="timeline-message"
          data-progress={segment.progress ? '1' : undefined}
          data-final={!segment.progress && !segment.original ? '1' : undefined}
        >
          <AssistantMessagePart
            message={segment.message}
            streaming={streamText}
            original={segment.original}
            sessionId={live && streamText && segment.message.status === 'streaming' ? sessionId : undefined}
            snapshots={assistantOutput?.reply_images}
            imageScopeKey={`${sessionId}:${segment.message.id}`}
          />
        </div>; break;
        case 'text': node = (
          <LegacyTimelineText
            key={'text:' + segment.id}
            scopeKey={`${sessionId}:${segment.id}`}
            snapshots={assistantOutput?.reply_images}
          >
            {cloneElement(element, {
              text: segment.text, before: null, hideHeader: true,
              pending: false, meta: null, timing: undefined, children: null, footer: null, footerPersistent: false,
              imageScopeKey: undefined,
            })}
          </LegacyTimelineText>
        ); break;
      }
      return planBefore ? <Fragment key={'plan-wrap:' + index}>{planBefore}{node}</Fragment> : node;
    })}
    {showInlinePlan && inlinePlanBeforeIndex === -1 && plan ? (
      <PlanCard key={'plan:' + plan.id} plan={plan} live={live} interrupted={interrupted} />
    ) : null}
    {claudeLive ? (
      <ClaudeLiveSpinner seed={sessionId} startedAt={startedAt} tokens={claudeTokens} activity={activity} hideElapsed={hideElapsed} />
    ) : antigravityLive ? (
      <AntigravityLiveSpinner seed={sessionId} startedAt={startedAt} tokens={antigravityTokens} activity={activity} hideElapsed={hideElapsed} />
    ) : codexLive ? (
      <CodexLiveSpinner seed={sessionId} startedAt={startedAt} tokens={codexTokens} activity={activity} hideElapsed={hideElapsed} />
    ) : dshLive ? (
      <DshLiveSpinner seed={sessionId} startedAt={startedAt} tokens={dshTokens} activity={activity} hideElapsed={hideElapsed} />
    ) : minimaxLive ? (
      <MinimaxLiveSpinner seed={sessionId} startedAt={startedAt} tokens={minimaxTokens} activity={activity} hideElapsed={hideElapsed} />
    ) : grokLive ? (
      <GrokLiveSpinner seed={sessionId} startedAt={startedAt} tokens={grokTokens} activity={activity} hideElapsed={hideElapsed} />
    ) : hermesLive ? (
      <HermesLiveSpinner seed={sessionId} startedAt={startedAt} tokens={hermesTokens} activity={activity} hideElapsed={hideElapsed} />
    ) : null}
    {cloneElement(element, {
      key: 'tail',
      text: '',
      textInTimeline: true,
      before: null,
      pending: !customLiveSpinner && pending && (!!assistantOutput || !text),
    })}
  </div>;
});
