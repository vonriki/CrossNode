import { z } from 'zod';

/** Native identity is supplied by the provider adapter, never inferred from prose. */
export const nativeAgentSourceSchema = z.object({
  native_id: z.string().min(1),
  parent_native_id: z.string().min(1).optional(),
  title: z.string().optional(),
}).strict();
export type NativeAgentSource = z.infer<typeof nativeAgentSourceSchema>;

export const subagentObservationStateSchema = z.enum([
  'live',
  'reconnecting',
  'disconnected',
  'detached',
  'ended',
]);
export type SubagentObservationState = z.infer<typeof subagentObservationStateSchema>;

export const nativeSubagentKindSchema = z.enum(['subagent', 'workflow']);
export type NativeSubagentKind = z.infer<typeof nativeSubagentKindSchema>;

export const nativeSubagentUpdateSchema = z.object({
  provider: z.enum(['codex', 'claude', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok', 'hermes']),
  kind: nativeSubagentKindSchema.optional(),
  workflow_name: z.string().min(1).max(200).nullable().optional(),
  native_id: z.string().min(1),
  parent_native_id: z.string().min(1).nullable().optional(),
  root_native_id: z.string().min(1).optional(),
  attempt_id: z.string().min(1).max(200).optional(),
  attempt_seq: z.number().int().positive().optional(),
  aliases: z.array(z.string().min(1).max(200)).max(32).optional(),
  title: z.string().optional(),
  task: z.string().optional(),
  model: z.string().nullable().optional(),
  status: z.enum(['running', 'waiting_input', 'waiting_approval', 'completed', 'failed', 'cancelled', 'unknown']),
  activity: z.string().optional(),
  output: z.string().optional(),
  started_at: z.string().optional(),
  ended_at: z.string().nullable().optional(),
  can_stop: z.boolean().optional(),
  observation_state: subagentObservationStateSchema.optional(),
  observation_reason: z.string().max(400).nullable().optional(),
}).strict();
export type NativeSubagentUpdate = z.infer<typeof nativeSubagentUpdateSchema>;

export const seededSubagentSchema = z.object({
  kind: nativeSubagentKindSchema.optional(),
  workflow_name: z.string().min(1).max(200).nullable().optional(),
  native_id: z.string().min(1).max(200),
  parent_native_id: z.string().min(1).max(200).nullable().optional(),
  title: z.string().max(500).optional(),
  task: z.string().max(4000).optional(),
  model: z.string().max(200).nullable().optional(),
  status: nativeSubagentUpdateSchema.shape.status.optional(),
  attempt_id: z.string().min(1).max(200).nullable().optional(),
  attempt_seq: z.number().int().positive().optional(),
  aliases: z.array(z.string().min(1).max(200)).max(32).optional(),
}).strict();
export type SeededSubagent = z.infer<typeof seededSubagentSchema>;

export interface NativeSubagentStopState {
  attempt_id: string | null;
  attempt_seq: number;
  status: 'accepted' | 'rejected' | 'unknown';
  reason?: string | null;
  requested_at: string;
}

export interface NativeSubagentAttemptSummary {
  attempt_key: string;
  attempt_id: string | null;
  attempt_seq: number;
  session_id: string;
  status: NativeSubagentUpdate['status'];
  started_at: string;
  updated_at: string;
  ended_at: string | null;
  activity: string;
  stop_state?: NativeSubagentStopState | null;
}

export interface NativeSubagentRecord {
  id: string;
  project_id: string;
  session_id: string;
  conversation_id: string | null;
  team_id: string | null;
  member_id: string | null;
  owner_name: string;
  provider: NativeSubagentUpdate['provider'];
  kind?: NativeSubagentKind;
  workflow_name?: string | null;
  native_id: string;
  parent_native_id: string | null;
  root_native_id: string | null;
  attempt_id?: string | null;
  attempt_seq?: number;
  aliases?: string[];
  title: string;
  task: string;
  model: string | null;
  status: NativeSubagentUpdate['status'];
  activity: string;
  output: string;
  started_at: string;
  updated_at: string;
  ended_at: string | null;
  can_stop: boolean;
  execution_node: string;
  observation_state?: SubagentObservationState;
  observation_reason?: string | null;
  stop_state?: NativeSubagentStopState | null;
}

export { subagentTerminal } from './native-subagents-terminal.ts';
