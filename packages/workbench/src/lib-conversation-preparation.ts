import { useCallback, useEffect, useReducer, useRef } from 'react';
import type { Conversation } from '../../client/src/types.ts';
import { client } from './lib-api.ts';
import { createStore, useStoreSelector } from './lib-store.ts';

// The existing management stream is ordered and deduplicated by sequence.
const connections = createStore(new Map<string, number>());
export function preparationNodeConnected(nodeId: string, sequence: number) {
  connections.update(previous => new Map(previous).set(nodeId, sequence));
}

function eligible(c: Conversation) {
  if (c.active_session_id || c.forked || c.native_fork_pending || c.archived || c.deleted) return false;
  const provider = c.agent_profile?.provider;
  // Providers without history prewarm can still have an idle, reusable process.
  if (c.last_session_id && (provider === 'claude' || provider === 'dsh')) return true;
  if (provider === 'claude') {
    const controls = c.settings.native_controls;
    return !c.turn_count && !c.last_session_id && controls?.provider === 'claude' && controls.permission_mode !== 'crossnode_read_only';
  }
  return provider === 'codex' || provider === 'antigravity' || provider === 'grok' || provider === 'hermes' || provider === 'minimax' || provider === 'zcode';
}

/** A hint belongs to one focused, idle selection. Only the Host knows whether the spare still exists. */
export function useSelectedConversationPreparation(id: string, conversation?: Conversation, focused = true) {
  const node = conversation?.agent_profile?.node_id;
  const connection = useStoreSelector(connections, state => node && state.get(node));
  const available = focused && conversation?.id === id && eligible(conversation);
  const revision = conversation?.revision;
  const profile = conversation?.agent_profile;
  const selection = available ? JSON.stringify([id, node, connection, profile?.id, profile?.revision]) : null;
  const attempt = useRef<{selection: string; revision: number; stale: boolean; nextInputCheck: number} | null>(null);
  const [retry, recheck] = useReducer(n => n + 1, 0);
  useEffect(() => {
    if (!selection || revision === undefined) { attempt.current = null; return; }
    const previous = attempt.current;
    if (previous?.selection === selection && (!previous.stale || revision <= previous.revision)) return;
    const sent = { selection, revision, stale: false, nextInputCheck: Date.now() + 300_000 };
    attempt.current = sent;
    void client.call('conversations.prepare', {conversation_id:id, expected_revision:revision}).then(result => {
      // The live snapshot may have advanced while the stale response was in flight.
      if (attempt.current === sent && result.status === 'stale') {
        sent.stale = true;
        sent.nextInputCheck = Date.now() + 5_000;
        recheck();
      }
    }).catch(() => {
      if (attempt.current === sent) sent.nextInputCheck = Date.now() + 5_000;
    });
  }, [id, selection, revision, retry]);

  // A user returning to the editor can outlive the five-minute spare. No idle
  // timer, no input contents sent, and normal keystrokes do not trigger renders.
  return useCallback(() => {
    const previous = attempt.current;
    if (!selection || previous?.selection !== selection || Date.now() < previous.nextInputCheck) return;
    attempt.current = null;
    recheck();
  }, [selection]);
}
