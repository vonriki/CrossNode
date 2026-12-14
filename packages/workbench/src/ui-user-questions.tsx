import { useEffect, useId, useRef, useState } from 'react';
import type { UserInputRecord, UserQuestion } from '../../contracts/src/user-input.ts';
import { forgetIntent, intents, mutate, read, replayIntent } from './lib-api.ts';
import { useLiveResource } from './lib-live-resource.ts';
import { useOnChange, useVisiblePoll } from './lib-hooks2.ts';
import { useStore } from './lib-store.ts';
import { t as tr, useLocale } from './lib-i18n.ts';
import { Button, ErrorNote, Notice, useAction } from './ui-kit.tsx';
import { lazyView } from './ui-lazy-view.tsx';

// Loaded on demand: the form card pulls in the zod-based response validation, which no
// other part of the chat needs. lazyView keeps a failed load visible and retryable.
const ElicitationCard = lazyView(async () => ({ default: (await import('./ui-elicitation.tsx')).ElicitationCard }));
import {
  currentQuestionRecord,
  emptyQuestionDraft,
  questionAnswers,
  questionAnswerText,
  questionShortcut,
  questionsReady,
  selectQuestionCustom,
  selectQuestionOption,
  typeQuestionAnswer,
  type QuestionDraft,
  type QuestionDrafts,
} from './lib-user-questions.ts';
import './styles-user-questions.css';

// Answers stay in this tab only, including drafts when the user switches conversations.
const drafts = new Map<string, QuestionDrafts>();
const pages = new Map<string, number>();
const providerNames = { codex: 'Codex', claude: 'Claude Code', dsh: 'DeepSeek', antigravity:'Antigravity', minimax: 'MiniMax', zcode: 'ZCode', grok: 'Grok', hermes: 'Hermes Agent' };

const EMPTY_QUESTIONS: UserInputRecord[] = [];

export function useUserQuestions({
  projectId,
  conversationId,
  teamId,
  refreshKey,
  onChanged,
}: {
  projectId: string;
  conversationId?: string;
  teamId?: string;
  refreshKey?: number;
  onChanged?: () => void;
}) {
  const key = projectId + ':' + (teamId ? 'team:' + teamId : 'conversation:' + conversationId);
  const source = useLiveResource('user-questions:' + key, (signal) =>
    teamId || conversationId
      ? read(
          'questions.list',
          {
            project_id: projectId,
            ...(teamId ? { team_id: teamId } : { conversation_id: conversationId }),
            include_resolved: true,
          },
          signal,
        )
      : Promise.resolve([] as UserInputRecord[]),
  );
  const records = source.data ?? EMPTY_QUESTIONS;
  const hasOpenQuestion = records.some(
    (record) => record.status !== 'answered' && record.status !== 'cancelled',
  );
  useOnChange(() => source.reload(true), [refreshKey]);
  useVisiblePoll(() => source.reload(false), hasOpenQuestion ? 2000 : 15000);
  const changed = () => {
    source.reload(true);
    onChanged?.();
  };
  return {records, error: source.error, reload: () => source.reload(true), changed};
}

export function UserQuestionEntries({records, onChanged, memberName}: {
  records: UserInputRecord[];
  onChanged: () => void;
  memberName?: (memberId: string) => string | undefined;
}) {
  useLocale();
  if (!records.length) return null;
  return <section className="user-questions" aria-label={tr('Agent 提问', 'Agent questions')}>
    {records.map(record => (
    <UserQuestionCard
      key={record.id}
      record={record}
      name={
        [((record.member_id ? memberName?.(record.member_id) : undefined) ?? providerNames[record.provider]),
          record.source?.title || record.source?.native_id].filter(Boolean).join(' → ')
      }
      onChanged={onChanged}
    />
    ))}
  </section>;
}

export function UserQuestionCard({
  record,
  name,
  onChanged,
}: {
  record: UserInputRecord;
  name: string;
  onChanged: () => void;
}) {
  return record.elicitation
    ? <ElicitationCard record={{ ...record, elicitation: record.elicitation }} name={name} onChanged={onChanged} />
    : <LegacyUserQuestionCard record={record} name={name} onChanged={onChanged} />;
}

function LegacyUserQuestionCard({
  record,
  name,
  onChanged,
}: {
  record: UserInputRecord;
  name: string;
  onChanged: () => void;
}) {
  useLocale();
  const domId = useId();
  const draftKey = record.project_id + ':' + record.id;
  const [answers, setAnswers] = useState<QuestionDrafts>(() => drafts.get(draftKey) ?? {});
  const [step, setStep] = useState(() => pages.get(draftKey) ?? 0);
  const [settled, setSettled] = useState<UserInputRecord | null>(null);
  const cardRef = useRef<HTMLElement>(null);
  const customRef = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  const submitting = useRef(false);
  const action = useAction();
  const current = currentQuestionRecord(record, settled);
  const pending = current.status === 'pending';
  const nativeDialog = record.native_tool === 'claude_dialog:refusal_fallback_prompt';
  const savedIntents = useStore(intents);
  const unresolved = savedIntents.filter(
    (intent) =>
      ['questions.answer', 'questions.cancel'].includes(intent.method) &&
      (intent.params as { question_id?: string }).question_id === record.id &&
      (intent.params as { project_id?: string }).project_id === record.project_id &&
      intent.error,
  );
  const locked = !!action.busy || unresolved.length > 0;
  const activeStep = Math.min(step, record.questions.length - 1);
  const question = record.questions[activeStep];
  const draft = answers[question.id] ?? emptyQuestionDraft();
  const options = question.options ?? [];
  const hasCustom = question.allow_custom || !options.length;
  const last = activeStep === record.questions.length - 1;
  const ready = questionsReady(record.questions, answers);
  const titleId = domId + '-title';
  const unresolvedRef = useRef(unresolved);
  unresolvedRef.current = unresolved;
  const unresolvedCount = unresolved.length;
  useEffect(() => {
    if (pending) {
      drafts.set(draftKey, answers);
      pages.set(draftKey, step);
    } else {
      drafts.delete(draftKey);
      pages.delete(draftKey);
      for (const intent of unresolvedRef.current) forgetIntent(intent.requestId);
    }
  }, [draftKey, answers, step, pending, unresolvedCount]);
  const update = (change: (value: QuestionDraft) => QuestionDraft) => {
    setAnswers((previous) => ({
      ...previous,
      [question.id]: change(previous[question.id] ?? emptyQuestionDraft()),
    }));
  };
  const navigate = (index: number) => {
    setStep(Math.max(0, Math.min(index, record.questions.length - 1)));
    requestAnimationFrame(() =>
      cardRef.current
        ?.querySelector<HTMLElement>('[data-question-heading]')
        ?.focus({ preventScroll: true }),
    );
  };
  const submit = (skip = false) => {
    if (submitting.current || locked || !pending || (!skip && !ready)) return;
    submitting.current = true;
    void action.run(skip ? 'cancel' : 'answer', async () => {
      try {
        const result = skip
          ? await mutate(
              'questions.cancel',
              { project_id: record.project_id, question_id: record.id },
              tr('跳过本次提问', 'Skip these questions'),
              { project_id: record.project_id },
            )
          : await mutate(
              'questions.answer',
              {
                project_id: record.project_id,
                question_id: record.id,
                answers: questionAnswers(record.questions, answers),
              },
              tr('提交回答', 'Submit answer'),
              { project_id: record.project_id },
            );
        setSettled(result);
      } finally {
        submitting.current = false;
        onChanged();
      }
    });
  };
  const advance = () => {
    if (locked || submitting.current || !pending) return;
    if (!last) navigate(activeStep + 1);
    else submit();
  };
  const focusCustom = () =>
    requestAnimationFrame(() => customRef.current?.focus({ preventScroll: true }));
  const customInput = (
    <label className="user-question-custom">
      <span className="sr">
        {question.question} — {tr('输入答案', 'Your answer')}
      </span>
      {question.secret ? (
        <input
          className="input"
          type="password"
          autoComplete="off"
          value={draft.custom}
          ref={(element) => {
            customRef.current = element;
          }}
          placeholder={tr('输入你的答案…', 'Type your answer…')}
          onChange={(event) =>
            update((value) => typeQuestionAnswer(question, value, event.target.value))
          }
        />
      ) : (
        <textarea
          className="input"
          rows={2}
          value={draft.custom}
          ref={(element) => {
            customRef.current = element;
          }}
          placeholder={tr('输入你的答案…', 'Type your answer…')}
          onChange={(event) =>
            update((value) => typeQuestionAnswer(question, value, event.target.value))
          }
        />
      )}
    </label>
  );
  return (
    <div className="user-question-entry" data-status={current.status}>
      <article
        ref={cardRef}
        className="user-question-card"
        data-question-id={record.id}
        data-status={current.status}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (!pending || locked || event.defaultPrevented) return;
          const target = event.target as HTMLElement;
          const shortcut = questionShortcut({
            key: event.key,
            isComposing: event.nativeEvent.isComposing,
            keyCode: event.keyCode,
            repeat: event.repeat,
            ctrlKey: event.ctrlKey,
            metaKey: event.metaKey,
            altKey: event.altKey,
            shiftKey: event.shiftKey,
            editing: target.matches(
              'textarea,input:not([type=radio]):not([type=checkbox]),[contenteditable=true]',
            ),
            button: !!target.closest('button'),
          });
          if (!shortcut) return;
          if (shortcut.type === 'continue') {
            event.preventDefault();
            event.stopPropagation();
            advance();
          } else if (shortcut.index < options.length + (hasCustom ? 1 : 0)) {
            event.preventDefault();
            event.stopPropagation();
            if (shortcut.index < options.length)
              update((value) =>
                selectQuestionOption(question, value, options[shortcut.index].label),
              );
            else {
              update((value) =>
                selectQuestionCustom(
                  question,
                  value,
                  !question.multi_select || !value.customSelected,
                ),
              );
              focusCustom();
            }
          }
        }}
      >
        <header className="user-question-heading">
          <h3 className="user-question-title" id={titleId} data-question-heading tabIndex={-1}>
            {pending ? (
              <>
                {question.question}
                {question.multi_select && (
                  <span className="user-question-multi">
                    {tr('（可多选）', ' (Select multiple)')}
                  </span>
                )}
              </>
            ) : (
              <>
                {name} ·{' '}
                {current.status === 'answered' ? tr('已回答', 'Answered') : tr('已取消', 'Cancelled')}
              </>
            )}
          </h3>
          {pending && record.questions.length > 1 && (
            <nav className="user-question-pagination" aria-label={tr('问题翻页', 'Question pages')}>
              <Button
                small
                variant="quiet"
                className="user-question-page-arrow"
                aria-label={tr('上一题', 'Previous question')}
                disabled={activeStep === 0}
                onClick={() => navigate(activeStep - 1)}
              >
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 12 12"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  aria-hidden="true"
                >
                  <path d="m8 2-4 4 4 4" />
                </svg>
              </Button>
              <span className="user-question-page-count" aria-live="polite">
                {activeStep + 1} of {record.questions.length}
              </span>
              <Button
                small
                variant="quiet"
                className="user-question-page-arrow"
                aria-label={tr('下一题', 'Next question')}
                disabled={last}
                onClick={() => navigate(activeStep + 1)}
              >
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 12 12"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  aria-hidden="true"
                >
                  <path d="m4 2 4 4-4 4" />
                </svg>
              </Button>
            </nav>
          )}
        </header>
        {pending ? (
          <form
            className="user-question-body"
            onSubmit={(event) => {
              event.preventDefault();
              advance();
            }}
          >
            <fieldset
              key={question.id}
              className="user-question-field"
              aria-labelledby={titleId}
              disabled={locked}
            >
              {question.detail && <p className="user-question-detail">{question.detail}</p>}
              {!!options.length && (
                <div className="user-question-options">
                  {options.map((option, index) => (
                    <label
                      key={index}
                      className="user-question-option"
                      data-selected={draft.selected.includes(option.label) || undefined}
                    >
                      <input
                        type={question.multi_select ? 'checkbox' : 'radio'}
                        name={domId + '-' + question.id}
                        value={option.label}
                        checked={draft.selected.includes(option.label)}
                        onChange={() =>
                          update((value) => selectQuestionOption(question, value, option.label))
                        }
                      />
                      <span className="user-question-option-copy">
                        <strong>{option.label}</strong>
                        {option.description && <small>{option.description}</small>}
                      </span>
                    </label>
                  ))}
                </div>
              )}
              {hasCustom &&
                (options.length ? (
                  <div
                    className="user-question-custom-block"
                    data-selected={draft.customSelected || undefined}
                  >
                    <label className="user-question-custom-choice">
                      <input
                        type={question.multi_select ? 'checkbox' : 'radio'}
                        name={domId + '-' + question.id}
                        checked={draft.customSelected}
                        onChange={(event) => {
                          update((value) =>
                            selectQuestionCustom(question, value, event.target.checked),
                          );
                          if (event.target.checked) focusCustom();
                        }}
                      />
                      <span>{tr('其他（自行填写）', 'Other')}</span>
                    </label>
                    {draft.customSelected && customInput}
                  </div>
                ) : (
                  customInput
                ))}
            </fieldset>
            <footer className="user-question-footer">
              <Button
                small
                variant="quiet"
                title={nativeDialog ? tr('取消本次模型选择', 'Cancel this model choice') : tr('跳过本次提问', 'Skip these questions')}
                busy={action.busy === 'cancel'}
                disabled={locked}
                onClick={() => submit(true)}
              >
                {nativeDialog ? tr('取消', 'Cancel') : tr('跳过', 'Skip')}
              </Button>
              <Button
                small
                type="submit"
                variant="primary"
                className="user-question-submit"
                busy={action.busy === 'answer'}
                disabled={locked || (last && !ready)}
              >
                {last ? tr('提交', 'Submit') : tr('下一题', 'Next')}
                <span className="user-question-submit-shortcut" aria-hidden="true">
                  <kbd>Ctrl</kbd>
                  <kbd>↵</kbd>
                </span>
              </Button>
            </footer>
          </form>
        ) : (
          <div className="user-question-history-list">
            {record.questions.map((item) => (
              <div key={item.id} className="user-question-history-item">
                <div className="user-question-history-title">{item.question}</div>
                {current.status === 'answered' && (
                  <p className="user-question-answer">
                    {questionAnswerText(
                      item,
                      current.answers?.find((answer) => answer.id === item.id),
                    )}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
      </article>
      {pending && (
        <div className="user-question-statusline">
          <span className="user-question-dot" aria-hidden="true" />
          <span className="user-question-status" role="status">
            {name} · {tr('等待你的回答', 'Needs your input')}
          </span>
        </div>
      )}
      <ErrorNote error={action.error} />
      {pending &&
        unresolved.map((intent) => (
          <Notice
            key={intent.requestId}
            tone="unknown"
            title={tr(
              '上次提交结果尚未确认，请先核对',
              'Check the previous submission before answering again',
            )}
            action={
              <div className="user-question-actions">
                <Button small disabled={!!action.busy} onClick={onChanged}>
                  {tr('刷新状态', 'Refresh status')}
                </Button>
                <Button
                  small
                  disabled={!!action.busy}
                  onClick={() => {
                    if (submitting.current) return;
                    submitting.current = true;
                    void action.run(intent.requestId, async () => {
                      try {
                        setSettled((await replayIntent(intent)) as UserInputRecord);
                      } finally {
                        submitting.current = false;
                        onChanged();
                      }
                    });
                  }}
                >
                  {tr('核对原提交', 'Retry original submission')}
                </Button>
              </div>
            }
          />
        ))}
    </div>
  );
}
