import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { z } from 'zod';
import { fail } from '../../contracts/src/index.ts';
import { hash } from '../../p0-host/src/hash.ts';
import { permissionAuthorization } from '../../contracts/src/permissions.ts';
import { defaultNativeControls } from '../../agent-host/src/native-controls.ts';
import type { InferenceOptions } from '../../agent-host/src/inference-options.ts';
import type { AgentProvider } from '../../agent-host/src/profile.ts';
import type { AgentProfiles } from './agent-profiles.ts';
import type { Conversations, Conversation, ConversationTurn } from './conversations.ts';
import {
  conversationProcedures,
  conversationSettingsSchema,
  type ConversationSettings,
} from './conversation-contracts.ts';
import { markRequestRejected } from '../../contracts/src/request-outcome.ts';

type Row = Record<string, SQLOutputValue>;
type CreateInput = z.infer<(typeof conversationProcedures)['conversations.side_questions.create']>;
type SendInput = z.infer<(typeof conversationProcedures)['conversations.side_questions.send']>;

/** Supported providers for isolated read-only side questions ("旁路提问"). */
export const SIDE_QUESTION_SUPPORTED_PROVIDERS = new Set<AgentProvider>([
  'antigravity',
  'claude',
  'codex',
  'dsh',
  'minimax',
  'zcode',
  'grok',
  'hermes',
]);

export function supportsSideQuestions(provider: AgentProvider | null | undefined): boolean {
  return !!provider && SIDE_QUESTION_SUPPORTED_PROVIDERS.has(provider);
}

export interface ConversationSideQuestion {
  id: string;
  project_id: string;
  host_conversation_id: string;
  sidecar_conversation_id: string;
  agent_profile_id: string;
  agent_name: string;
  provider: AgentProvider;
  source_turn_id: string | null;
  source_role: 'user' | 'assistant' | null;
  quoted_text: string;
  title: string;
  title_is_default: boolean;
  status: string;
  turn_count: number;
  active_session_id: string | null;
  last_session_id: string | null;
  runtime_options: InferenceOptions;
  created_at: string;
  updated_at: string;
}

export interface ConversationSideQuestionsListResult {
  items: ConversationSideQuestion[];
}

export interface ConversationSideQuestionPorts {
  checkExtensions?: (input: {
    project_id: string;
    session_id: string;
    provider: AgentProvider;
    agent_profile_id: string;
    extension_ids?: string[];
    disabled_extension_ids: string[];
  }) => void;
  closeSidecarRuntime?: (conversationId: string) => Promise<void>;
  refreshDshConfiguration?: (profileId: string) => Promise<unknown>;
  event?: (
    kind: string,
    payload: { project_id: string; conversation_id: string; side_question_id?: string },
  ) => void;
}

const DEFAULT_SIDE_QUESTION_TITLE = '旁路提问';
const MAX_SNAPSHOT_TOTAL_CHARS = 6000;
const MAX_SNAPSHOT_TURN_USER_CHARS = 900;
const MAX_SNAPSHOT_TURN_ASSISTANT_CHARS = 1500;
const MAX_QUOTED_PROMPT_CHARS = 12000;

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function clampText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(0, maxChars) + '…', truncated: true };
}

function summarizeTitle(text: string, maxChars = 44): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^>\s?/, '').trim())
    .find((line) => line.length > 0);
  if (!firstLine) return DEFAULT_SIDE_QUESTION_TITLE;
  const chars = [...firstLine];
  return chars.length <= maxChars ? firstLine : chars.slice(0, maxChars - 1).join('') + '…';
}

/**
 * Isolated side-question sessions ("旁路提问") backed by Crossnode sidecar conversations.
 *
 * Unlike Collaborator Calls (`ConversationCalls`), side questions:
 * - Never sync or inject results back into the host conversation's context.
 * - Run in `read_only` workspace authorization while retaining read-only `host_conversation_read`.
 * - Support multi-turn follow-ups in their own isolated sidecar session alongside an active host turn.
 */
export class ConversationSideQuestions {
  private readonly db: DatabaseSync;
  private readonly conversations: Conversations;
  private readonly profiles: AgentProfiles;
  private readonly ports: ConversationSideQuestionPorts;

  constructor(
    db: DatabaseSync,
    conversations: Conversations,
    profiles: AgentProfiles,
    ports: ConversationSideQuestionPorts,
  ) {
    this.db = db;
    this.conversations = conversations;
    this.profiles = profiles;
    this.ports = ports;
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_side_questions(
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      host_conversation_id TEXT NOT NULL,
      sidecar_conversation_id TEXT NOT NULL UNIQUE,
      source_turn_id TEXT,
      source_role TEXT,
      quoted_text TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      title_is_default INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS conversation_side_questions_host
      ON conversation_side_questions(host_conversation_id, created_at ASC, id ASC);`);
  }

  private assertHostConversation(conversationId: string): {
    hostChat: Conversation;
    profile: ReturnType<AgentProfiles['get']>;
  } {
    const hostChat = this.conversations.get(conversationId);
    if (hostChat.deleted) fail('NOT_FOUND', 'Conversation was deleted.');
    if (hostChat.archived) fail('CONVERSATION_ARCHIVED', 'Restore the archived conversation first.');
    if (this.conversations.sidecarOf(conversationId)) {
      fail('INVALID_REQUEST', 'Side questions can only be created from a primary conversation.');
    }
    const profile = this.profiles.get(hostChat.agent_profile_id);
    if (profile.archived_at) fail('AGENT_PROFILE_ARCHIVED', 'Choose an active Agent profile.');
    if (!supportsSideQuestions(profile.provider)) {
      fail(
        'PROVIDER_UNSUPPORTED',
        'Side questions are not supported for this Agent provider.',
      );
    }
    return { hostChat, profile };
  }

  private buildSideQuestionSettings(
    provider: AgentProvider,
    baseSettings: ConversationSettings,
  ): ConversationSettings {
    // Claude Code has no native `crossnode_read_only` mode in resolveNativeControls;
    // native `work_mode: 'plan'` with a `default` base (persisted authorization `'ask'`)
    // avoids legacy authorization-mismatch rewriting in persistedSettings while
    // `conversations.send` overrides the live turn grant for `work_mode: 'plan'` to strict
    // `read_only`, runs Claude CLI in native `plan` mode, and auto-denies `ExitPlanMode`
    // and native escalations. Codex & DSH use native `read-only` sandbox +
    // `approval_policy: 'never'`, and Antigravity uses native `read_only`.
    const workMode = provider === 'claude' ? 'plan' : 'default';
    const authorization = permissionAuthorization(provider === 'claude' ? 'ask' : 'read_only', []);
    const nativeControls =
      provider === 'claude'
        ? { provider: 'claude' as const, permission_mode: 'default' }
        : defaultNativeControls(provider, 'read_only');
    return conversationSettingsSchema.parse({
      work_mode: workMode,
      native_controls: nativeControls,
      authorization: {
        ...authorization,
        full_access_confirmed: false,
        browser_ids: [],
        visual_origins: [],
        ttl_seconds: baseSettings.authorization.ttl_seconds,
      },
      extension_ids: baseSettings.extension_ids,
      disabled_extension_ids: baseSettings.disabled_extension_ids,
      timeout_ms: baseSettings.timeout_ms,
      idle_warning_ms: baseSettings.idle_warning_ms,
    });
  }

  private hydrate(row: Row): ConversationSideQuestion {
    const sidecarId = String(row.sidecar_conversation_id);
    let status = 'empty';
    let turnCount = 0;
    let activeSessionId: string | null = null;
    let lastSessionId: string | null = null;
    let runtimeOptions: InferenceOptions = {};
    let agentProfileId = '';
    let agentName = '';
    let provider: AgentProvider = 'antigravity';
    try {
      const sidecar = this.conversations.get(sidecarId);
      status = sidecar.status;
      turnCount = sidecar.turn_count;
      activeSessionId = sidecar.active_session_id;
      lastSessionId = sidecar.last_session_id;
      runtimeOptions = sidecar.runtime_options;
      agentProfileId = sidecar.agent_profile_id;
      if (sidecar.agent_profile) {
        agentName = sidecar.agent_profile.name;
        provider = sidecar.agent_profile.provider;
      }
    } catch {
      /* Sidecar conversation metadata not yet available. */
    }
    if (agentProfileId && !agentName) {
      try {
        const profile = this.profiles.get(agentProfileId);
        agentName = profile.name;
        provider = profile.provider;
      } catch {
        /* Profile archived. */
      }
    }
    if (!agentName) agentName = 'Agent';
    const rawRole = row.source_role ? String(row.source_role) : null;
    return {
      id: String(row.id),
      project_id: String(row.project_id),
      host_conversation_id: String(row.host_conversation_id),
      sidecar_conversation_id: sidecarId,
      agent_profile_id: agentProfileId,
      agent_name: agentName,
      provider,
      source_turn_id: row.source_turn_id ? String(row.source_turn_id) : null,
      source_role: rawRole === 'user' || rawRole === 'assistant' ? rawRole : null,
      quoted_text: String(row.quoted_text ?? ''),
      title: String(row.title ?? DEFAULT_SIDE_QUESTION_TITLE),
      title_is_default: Number(row.title_is_default ?? 1) === 1,
      status,
      turn_count: turnCount,
      active_session_id: activeSessionId,
      last_session_id: lastSessionId,
      runtime_options: runtimeOptions,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  list(input: unknown): ConversationSideQuestionsListResult {
    const { conversation_id } =
      conversationProcedures['conversations.side_questions.list'].parse(input);
    this.conversations.get(conversation_id);
    const rows = this.db
      .prepare(
        `SELECT * FROM conversation_side_questions
         WHERE host_conversation_id=?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(conversation_id);
    return { items: rows.map((row) => this.hydrate(row)) };
  }

  create(input: unknown): ConversationSideQuestion {
    try {
      const args: CreateInput =
        conversationProcedures['conversations.side_questions.create'].parse(input);
      const { hostChat, profile } = this.assertHostConversation(args.conversation_id);
      const existing = this.db
        .prepare('SELECT * FROM conversation_side_questions WHERE id=?')
        .get(args.id);
      if (existing) {
        if (String(existing.host_conversation_id) !== hostChat.id) {
          fail('IDEMPOTENCY_CONFLICT', 'Side question ID belongs to another conversation.');
        }
        return this.hydrate(existing);
      }

      const sidecarConversationId = 'chat-sq-' + hash(`${hostChat.id}:${args.id}`).slice(7, 31);
      const quotedText = (args.quoted_text ?? '').trim();
      const explicitTitle = args.title?.trim();
      const title =
        explicitTitle ||
        (quotedText ? summarizeTitle(quotedText, 36) : DEFAULT_SIDE_QUESTION_TITLE);
      const titleIsDefault = explicitTitle ? 0 : 1;
      const settings = this.buildSideQuestionSettings(profile.provider, hostChat.settings);
      const now = new Date().toISOString();

      this.conversations.createSidecar({
        id: sidecarConversationId,
        project_id: hostChat.project_id,
        sidecar_of: hostChat.id,
        agent_profile_id: profile.id,
        expected_profile_revision: profile.revision,
        runtime_options: hostChat.runtime_options,
        settings,
      });

      this.db
        .prepare(
          `INSERT INTO conversation_side_questions(
            id,project_id,host_conversation_id,sidecar_conversation_id,source_turn_id,source_role,
            quoted_text,title,title_is_default,created_at,updated_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          args.id,
          hostChat.project_id,
          hostChat.id,
          sidecarConversationId,
          args.source_turn_id ?? null,
          args.source_role ?? null,
          quotedText,
          title,
          titleIsDefault,
          now,
          now,
        );

      this.ports.event?.('conversation.side_questions.updated', {
        project_id: hostChat.project_id,
        conversation_id: hostChat.id,
        side_question_id: args.id,
      });

      return this.hydrate(
        this.db.prepare('SELECT * FROM conversation_side_questions WHERE id=?').get(args.id)!,
      );
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
  }

  async send(input: unknown): Promise<{
    side_question: ConversationSideQuestion;
    turn: ConversationTurn;
  }> {
    let recorded = false;
    try {
      const args: SendInput =
        conversationProcedures['conversations.side_questions.send'].parse(input);
      const { hostChat, profile: initialProfile } = this.assertHostConversation(args.conversation_id);
      let profile = initialProfile;
      if (profile.provider === 'dsh') {
        await this.ports.refreshDshConfiguration?.(profile.id);
        profile = this.profiles.get(profile.id);
      }
      const row = this.db
        .prepare(
          'SELECT * FROM conversation_side_questions WHERE id=? AND host_conversation_id=?',
        )
        .get(args.side_question_id, hostChat.id);
      if (!row) fail('NOT_FOUND', 'Side question was not found in this conversation.');

      const sidecarId = String(row.sidecar_conversation_id);
      const sidecar = this.conversations.get(sidecarId);
      this.ports.checkExtensions?.({
        project_id: hostChat.project_id,
        session_id: args.id,
        provider: profile.provider,
        agent_profile_id: profile.id,
        ...(hostChat.settings.extension_ids === undefined
          ? {}
          : { extension_ids: hostChat.settings.extension_ids }),
        disabled_extension_ids: hostChat.settings.disabled_extension_ids,
      });

      const settings = this.buildSideQuestionSettings(
        profile.provider,
        hostChat.settings,
      );
      const now = new Date().toISOString();
      const nextQuoted =
        args.quoted_text !== undefined && !String(row.quoted_text ?? '').trim()
          ? args.quoted_text.trim()
          : String(row.quoted_text ?? '');
      const nextTitle =
        Number(row.title_is_default ?? 1) === 1
          ? summarizeTitle(args.text, 44)
          : String(row.title ?? DEFAULT_SIDE_QUESTION_TITLE);
      const nextTitleIsDefault =
        Number(row.title_is_default ?? 1) === 1 && nextTitle !== DEFAULT_SIDE_QUESTION_TITLE
          ? 0
          : Number(row.title_is_default ?? 1);

      this.db
        .prepare(
          `UPDATE conversation_side_questions
           SET quoted_text=?, title=?, title_is_default=?, updated_at=?
           WHERE id=?`,
        )
        .run(nextQuoted, nextTitle, nextTitleIsDefault, now, args.side_question_id);

      const sent = await this.conversations.send({
        conversation_id: sidecarId,
        id: args.id,
        expected_revision: sidecar.revision,
        text: args.text,
        runtime_options: args.runtime_options ?? hostChat.runtime_options,
        settings,
        attachments: [],
        new_context: sidecar.turn_count > 0 && sidecar.status === 'unknown',
        idempotency_key: args.idempotency_key,
      });
      recorded = true;

      this.ports.event?.('conversation.side_questions.updated', {
        project_id: hostChat.project_id,
        conversation_id: hostChat.id,
        side_question_id: args.side_question_id,
      });

      return {
        side_question: this.hydrate(
          this.db
            .prepare('SELECT * FROM conversation_side_questions WHERE id=?')
            .get(args.side_question_id)!,
        ),
        turn: sent.turn,
      };
    } catch (error) {
      if (!recorded) markRequestRejected(error);
      throw error;
    }
  }

  cancel(input: unknown): ConversationSideQuestion {
    const args = conversationProcedures['conversations.side_questions.cancel'].parse(input);
    this.conversations.get(args.conversation_id);
    const row = this.db
      .prepare('SELECT * FROM conversation_side_questions WHERE id=? AND host_conversation_id=?')
      .get(args.side_question_id, args.conversation_id);
    if (!row) fail('NOT_FOUND', 'Side question was not found in this conversation.');
    this.conversations.cancel(String(row.sidecar_conversation_id), { nativeInterrupt: true });
    this.ports.event?.('conversation.side_questions.updated', {
      project_id: String(row.project_id),
      conversation_id: args.conversation_id,
      side_question_id: args.side_question_id,
    });
    return this.hydrate(
      this.db
        .prepare('SELECT * FROM conversation_side_questions WHERE id=?')
        .get(args.side_question_id)!,
    );
  }

  async delete(input: unknown): Promise<{
    id: string;
    host_conversation_id: string;
    deleted: true;
  }> {
    const args = conversationProcedures['conversations.side_questions.delete'].parse(input);
    const hostChat = this.conversations.get(args.conversation_id);
    const row = this.db
      .prepare('SELECT * FROM conversation_side_questions WHERE id=? AND host_conversation_id=?')
      .get(args.side_question_id, hostChat.id);
    if (!row) {
      return { id: args.side_question_id, host_conversation_id: hostChat.id, deleted: true };
    }
    const sidecarId = String(row.sidecar_conversation_id);
    try {
      await this.ports.closeSidecarRuntime?.(sidecarId);
      const sidecar = this.conversations.get(sidecarId);
      if (!sidecar.deleted) {
        this.conversations.delete({
          conversation_id: sidecarId,
          expected_revision: sidecar.revision,
        });
      }
      const refreshed = this.conversations.get(sidecarId);
      this.conversations.purge({
        conversation_id: sidecarId,
        expected_revision: refreshed.revision,
      });
    } catch {
      /* Sidecar already purged or absent. */
    }
    this.db.prepare('DELETE FROM conversation_side_questions WHERE id=?').run(args.side_question_id);
    this.ports.event?.('conversation.side_questions.updated', {
      project_id: hostChat.project_id,
      conversation_id: hostChat.id,
      side_question_id: args.side_question_id,
    });
    return { id: args.side_question_id, host_conversation_id: hostChat.id, deleted: true };
  }

  /**
   * Build the model-facing prompt for side-question turns without mutating `conversation_turns.text`.
   * Returns `null` for non-side-question conversations so `ConversationCalls` handles its own sidecars.
   */
  prepareTurnPrompt(context: {
    conversation_id: string;
    turn_id: string;
    text: string;
    sidecar_of: string | null;
    is_resume: boolean;
    control?: 'compact';
  }): string | null {
    if (!context.sidecar_of || context.control === 'compact') return null;
    const row = this.db
      .prepare('SELECT * FROM conversation_side_questions WHERE sidecar_conversation_id=?')
      .get(context.conversation_id);
    if (!row) return null;

    const hostId = String(row.host_conversation_id);
    const baseText = context.text || 'Please explain the quoted excerpt.';

    if (context.is_resume) {
      return [
        '<side_question_notice>',
        'You are continuing a read-only side question ("旁路提问") beside the user\'s primary conversation.',
        'Nothing here is added to the primary conversation. Stay read-only (do not edit files or run mutating commands). Answer the question directly and concisely; do NOT run an implementation planning workflow or call ExitPlanMode. Call `host_conversation_read` only if you need newer details from the primary conversation.',
        '</side_question_notice>',
        '',
        '<user_side_question>',
        baseText,
        '</user_side_question>',
      ].join('\n');
    }

    let hostTitle = '';
    try {
      hostTitle = this.conversations.get(hostId).title;
    } catch {
      /* Ignore missing host title. */
    }

    const hostTurns = this.conversations
      .listActiveTurnsForHost(hostId)
      .filter((turn) => turn.kind !== 'compact');
    const sourceTurnId = row.source_turn_id ? String(row.source_turn_id) : null;
    const sourceRole = row.source_role ? String(row.source_role) : null;
    const selectedTurns: typeof hostTurns = [];
    const seen = new Set<string>();
    const addTurn = (turn: (typeof hostTurns)[number] | undefined) => {
      if (!turn || seen.has(turn.id)) return;
      seen.add(turn.id);
      selectedTurns.push(turn);
    };
    if (sourceTurnId) {
      addTurn(hostTurns.find((turn) => turn.id === sourceTurnId));
    }
    for (const recent of hostTurns.slice(-3)) addTurn(recent);
    selectedTurns.sort((a, b) => a.sequence - b.sequence);

    const snapshotLines: string[] = [];
    let usedChars = 0;
    for (const turn of selectedTurns) {
      const user = clampText(turn.text, MAX_SNAPSHOT_TURN_USER_CHARS);
      const assistant = clampText(turn.assistant_text, MAX_SNAPSHOT_TURN_ASSISTANT_CHARS);
      const block = [
        `<host_turn id="${escapeXmlAttr(turn.id)}" sequence="${turn.sequence}" status="${escapeXmlAttr(turn.status)}">`,
        `<user>${user.text}</user>`,
        ...(assistant.text ? [`<assistant>${assistant.text}</assistant>`] : []),
        '</host_turn>',
      ].join('\n');
      if (usedChars + block.length > MAX_SNAPSHOT_TOTAL_CHARS && snapshotLines.length > 0) break;
      snapshotLines.push(block);
      usedChars += block.length;
    }

    const quotedText = String(row.quoted_text ?? '').trim();
    const quotedClamped = quotedText ? clampText(quotedText, MAX_QUOTED_PROMPT_CHARS) : null;

    const sections = [
      '<side_question_notice>',
      `You are answering an isolated side question ("旁路提问") branched from the user's primary conversation${hostTitle ? ` ("${hostTitle}")` : ''}.`,
      'Your answer, tool calls, and follow-ups stay strictly in this side panel and are NEVER written back to the primary conversation.',
      'Stay read-only: answer the user\'s question directly and concisely; you may inspect workspace files/code or call `host_conversation_read` for earlier or untruncated turns from the primary conversation, but do not edit files, run mutating commands, draft an implementation planning workflow, or call ExitPlanMode.',
      '</side_question_notice>',
    ];

    if (snapshotLines.length) {
      sections.push(
        '',
        `<primary_conversation_context total_turns="${hostTurns.length}" note="Use host_conversation_read for earlier or untruncated turns">`,
        ...snapshotLines,
        '</primary_conversation_context>',
      );
    }

    if (quotedClamped) {
      const attrs = [
        ...(sourceRole ? [`role="${escapeXmlAttr(sourceRole)}"`] : []),
        ...(sourceTurnId ? [`turn_id="${escapeXmlAttr(sourceTurnId)}"`] : []),
        ...(quotedClamped.truncated ? ['truncated="true"'] : []),
      ].join(' ');
      sections.push(
        '',
        `<quoted_excerpt${attrs ? ' ' + attrs : ''}>`,
        quotedClamped.text,
        '</quoted_excerpt>',
      );
    }

    sections.push('', '<user_side_question>', baseText, '</user_side_question>');
    return sections.join('\n');
  }

  observeSession(sessionId: string, kind: string): void {
    const turnRow = this.db
      .prepare('SELECT conversation_id FROM conversation_turns WHERE id=?')
      .get(sessionId);
    if (!turnRow?.conversation_id) return;
    const row = this.db
      .prepare(
        'SELECT id,project_id,host_conversation_id FROM conversation_side_questions WHERE sidecar_conversation_id=?',
      )
      .get(String(turnRow.conversation_id));
    if (!row) return;
    if (
      [
        'session.accepted',
        'session.running',
        'session.cancelling',
        'session.succeeded',
        'session.failed',
        'session.cancelled',
        'session.unknown',
        'turn.finished',
      ].includes(kind)
    ) {
      this.db
        .prepare('UPDATE conversation_side_questions SET updated_at=? WHERE id=?')
        .run(new Date().toISOString(), String(row.id));
      this.ports.event?.('conversation.side_questions.updated', {
        project_id: String(row.project_id),
        conversation_id: String(row.host_conversation_id),
        side_question_id: String(row.id),
      });
    }
  }

  async onHostDeleted(hostConversationId: string): Promise<void> {
    const rows = this.db
      .prepare(
        'SELECT sidecar_conversation_id FROM conversation_side_questions WHERE host_conversation_id=?',
      )
      .all(hostConversationId);
    for (const row of rows) {
      const sidecarId = String(row.sidecar_conversation_id);
      try {
        const sidecar = this.conversations.get(sidecarId);
        if (!sidecar.deleted) {
          this.conversations.delete({
            conversation_id: sidecarId,
            expected_revision: sidecar.revision,
          });
        }
        await this.ports.closeSidecarRuntime?.(sidecarId);
      } catch {
        /* Sidecar already deleted or absent. */
      }
    }
  }

  async onHostRestored(hostConversationId: string): Promise<void> {
    const rows = this.db
      .prepare(
        'SELECT sidecar_conversation_id FROM conversation_side_questions WHERE host_conversation_id=?',
      )
      .all(hostConversationId);
    for (const row of rows) {
      const sidecarId = String(row.sidecar_conversation_id);
      try {
        const sidecar = this.conversations.get(sidecarId);
        if (sidecar.deleted) {
          this.conversations.restore({
            conversation_id: sidecarId,
            expected_revision: sidecar.revision,
          });
        }
      } catch {
        /* Sidecar absent. */
      }
    }
  }

  async onHostPurged(hostConversationId: string): Promise<void> {
    const rows = this.db
      .prepare(
        'SELECT sidecar_conversation_id FROM conversation_side_questions WHERE host_conversation_id=?',
      )
      .all(hostConversationId);
    for (const row of rows) {
      const sidecarId = String(row.sidecar_conversation_id);
      try {
        await this.ports.closeSidecarRuntime?.(sidecarId);
        const sidecar = this.conversations.get(sidecarId);
        if (!sidecar.deleted) {
          this.conversations.delete({
            conversation_id: sidecarId,
            expected_revision: sidecar.revision,
          });
        }
        const refreshed = this.conversations.get(sidecarId);
        this.conversations.purge({
          conversation_id: sidecarId,
          expected_revision: refreshed.revision,
        });
      } catch {
        /* Sidecar already purged. */
      }
    }
    this.db
      .prepare('DELETE FROM conversation_side_questions WHERE host_conversation_id=?')
      .run(hostConversationId);
  }
}
