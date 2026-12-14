import type { DatabaseSync } from 'node:sqlite';
import { hash } from '../../p0-host/src/hash.ts';
import type { NativeForkSpec } from '../../agent-host/src/native-fork.ts';

type Provider = 'codex' | 'claude' | 'dsh' | 'antigravity' | 'minimax' | 'zcode' | 'grok' | 'hermes';
type Rec = Record<string, any>;
const record = (value: unknown): value is Rec =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const nativeId = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 200 &&
  !/[\x00-\x1f\x7f]/.test(value);
const promptText = (value: unknown): string | undefined => {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return undefined;
  const texts = value.filter(
    (block) => record(block) && block.type === 'text' && typeof block.text === 'string',
  );
  return texts.length ? texts.map((block) => block.text).join('') : undefined;
};

/** Exact native anchors only; similarity, timestamps and frontend text are never used. */
export function sessionForkAnchor(
  db: DatabaseSync,
  sessionId: string,
  provider: Provider,
  sourceNativeId: string,
  expectedPrompt: string,
  boundary?: 'after',
): NativeForkSpec | null {
  if (provider === 'minimax' || provider === 'zcode') return null;
  if ((provider === 'antigravity' || provider === 'grok' || provider === 'hermes') && boundary !== 'after') return null;
  const expectedHash = hash(expectedPrompt);
  const events = db
    .prepare('SELECT payload_json FROM session_events WHERE session_id=? ORDER BY seq')
    .all(sessionId);
  const natives: Rec[] = [];
  for (const row of events) {
    try {
      const payload = JSON.parse(String(row.payload_json));
      if (record(payload?.native)) natives.push(payload.native);
    } catch {
      /* A damaged historic event is not an anchor. */
    }
  }
  const source = { source_native_session_id: sourceNativeId, ...(boundary ? { boundary } : {}) };
  const recorded = natives
    .filter(
      (native) =>
        native.method === 'crossnode/promptAnchor' &&
        native.params?.provider === provider &&
        native.params?.native_session_id === sourceNativeId,
    )
    .map((native) => native.params);
  // Attachment/extension context can make the reconstructed prompt hash differ
  // from the hash recorded when the prompt was sent. A session normally has one
  // prompt anchor, so fall back to it only when it is unambiguous.
  const exact = recorded.filter((anchor) => anchor.prompt_sha256 === expectedHash);
  const anchors = exact.length ? exact : recorded;
  const anchored: NativeForkSpec[] = [];
  for (const anchor of anchors) {
    if (provider === 'codex' && nativeId(anchor.turn_id))
      anchored.push({ ...source, before_turn_id: anchor.turn_id });
    if ((provider === 'claude' || provider === 'antigravity' || provider === 'grok' || provider === 'hermes') && nativeId(anchor.message_id))
      anchored.push({ ...source, before_message_id: anchor.message_id });
    if (
      provider === 'dsh' &&
      Number.isSafeInteger(anchor.event_sequence) &&
      anchor.event_sequence >= 0
    )
      anchored.push({ ...source, before_event_sequence: anchor.event_sequence });
  }
  const uniqueAnchored = new Map(anchored.map((value) => [JSON.stringify(value), value]));
  if (uniqueAnchored.size === 1) return [...uniqueAnchored.values()][0];
  if (uniqueAnchored.size > 1) return null;
  if (provider === 'codex') {
    const turns = natives
      .filter(
        (native) =>
          native.method === 'turn/started' &&
          native.params?.threadId === sourceNativeId &&
          nativeId(native.params?.turn?.id),
      )
      .map((native) => String(native.params.turn.id));
    const unique = new Set(turns);
    return unique.size === 1 ? { ...source, before_turn_id: [...unique][0] } : null;
  }
  if (provider === 'dsh') {
    const candidates = natives.flatMap((native) => {
      const event =
        native.method === 'session.event' && native.params?.sessionId === sourceNativeId
          ? native.params?.event
          : null;
      if (
        event?.type !== 'agent/inbox/spliced' ||
        !Number.isSafeInteger(event.seq) ||
        event.seq < 0 ||
        !Array.isArray(event.data?.inserted)
      )
        return [];
      return event.data.inserted.some(
        (message: unknown) =>
          record(message) &&
          (message.role === 'user' || message.source?.kind === 'user') &&
          promptText(message.content) === expectedPrompt,
      )
        ? [Number(event.seq)]
        : [];
    });
    const unique = new Set(candidates);
    return unique.size === 1 ? { ...source, before_event_sequence: [...unique][0] } : null;
  }
  // Older Claude adapters omitted echoed UUIDs. The node-local SDK helper must
  // prove a unique full-prompt hash before making a fork, otherwise it rejects.
  return { ...source, expected_prompt_sha256: expectedHash };
}

/** Cross-chat forks may only reuse turns that the child actually inherited. */
export function conversationForkSourceAllowed(
  db: DatabaseSync,
  targetSessionId: string,
  sourceSessionId: string,
): boolean {
  const target = db.prepare('SELECT conversation_id FROM conversation_turns WHERE id=?').get(targetSessionId);
  const source = db.prepare('SELECT conversation_id FROM conversation_turns WHERE id=?').get(sourceSessionId);
  if (!target || !source) return false;
  if (target.conversation_id === source.conversation_id) return true;
  // UNION also terminates malformed cyclic lineage without accepting unrelated chats.
  const ancestor = db.prepare(`WITH RECURSIVE ancestry(conversation_id) AS (
    SELECT source_conversation_id FROM conversation_forks WHERE conversation_id=?
    UNION
    SELECT f.source_conversation_id FROM conversation_forks f JOIN ancestry a ON f.conversation_id=a.conversation_id
  ) SELECT 1 FROM ancestry WHERE conversation_id=? LIMIT 1`).get(target.conversation_id, source.conversation_id);
  if (!ancestor) return false;
  // An edit removes its source from the selected path. Keep the immutable source
  // and earlier versions eligible so retrying that edit retains the same cut.
  return !!db.prepare(`SELECT 1 FROM conversation_branches b WHERE b.conversation_id=? AND (
    b.source_turn_id=? OR EXISTS(SELECT 1 FROM json_each(b.path_json) p WHERE p.value=?)
  ) LIMIT 1`).get(target.conversation_id, sourceSessionId, sourceSessionId);
}
