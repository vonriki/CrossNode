import { z } from 'zod';
import { nativeAgentSourceSchema, type NativeAgentSource } from './native-subagents.ts';
import { elicitationSchema, type Elicitation, type ElicitationResponse, type ElicitationCompletion } from './elicitation.ts';

/** A native question is a request for information, never an execution approval. */
export const userQuestionSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  header: z.string().optional(),
  detail: z.string().optional(),
  options: z
    .array(z.object({ label: z.string().min(1), description: z.string().optional() }))
    .optional(),
  multi_select: z.boolean().default(false),
  allow_custom: z.boolean().default(true),
  secret: z.boolean().default(false),
});
export const userAnswerSchema = z.object({
  id: z.string().min(1),
  selected: z.array(z.string()).default([]),
  custom: z.string().optional(),
});
export const userAnswersSchema = z.array(userAnswerSchema);
export const userInputRequestSchema = z
  .object({
    idempotency_key: z.string().min(1).max(200),
    provider: z.enum(['claude', 'codex', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok', 'hermes']),
    native_tool: z.string().min(1),
    execution_node: z.string().min(1),
    source: nativeAgentSourceSchema.optional(),
    questions: z.array(userQuestionSchema),
    elicitation: elicitationSchema.optional(),
  })
  .strict().refine(value => value.elicitation ? value.questions.length === 0 : value.questions.length > 0, 'Provide either native questions or one elicitation.');

export type UserQuestion = z.infer<typeof userQuestionSchema>;
export type UserAnswer = z.infer<typeof userAnswerSchema>;
export type UserInputRequest = z.infer<typeof userInputRequestSchema>;
export interface UserInputRecord {
  id: string;
  project_id: string;
  session_id: string | null;
  conversation_id: string | null;
  team_id: string | null;
  member_id: string | null;
  job_id: string | null;
  provider: UserInputRequest['provider'];
  native_tool: string;
  execution_node: string;
  source?: NativeAgentSource;
  status: 'pending' | 'answered' | 'cancelled';
  questions: UserQuestion[];
  answers: UserAnswer[] | null;
  elicitation?: Elicitation;
  elicitation_response?: ElicitationResponse;
  elicitation_completion?: ElicitationCompletion;
  created_at: string;
  updated_at: string;
}
