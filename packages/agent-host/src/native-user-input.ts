import { createHash } from 'node:crypto';
import { z } from 'zod';
import { userQuestionSchema, userAnswersSchema, type UserQuestion, type UserAnswer } from '../../contracts/src/user-input.ts';
import type { BridgeClient } from '../../mcp-bridge/src/client.ts';
import type { NativeProvider } from './native-controls.ts';
import type { NativeAgentSource } from '../../contracts/src/native-subagents.ts';

export interface NativeUserInputRequest {
  request_id: string;
  tool_name: string;
  questions: UserQuestion[];
  source?: NativeAgentSource;
}
export type NativeUserInputHandler = (request: NativeUserInputRequest, signal?: AbortSignal) => Promise<UserAnswer[]>;

/** Keep the native invocation pending until its human answer or cancellation. */
export function nativeUserInputBroker(bridge: BridgeClient, provider: NativeProvider, executionNode: string, signal: AbortSignal): NativeUserInputHandler {
  return async (request, requestSignal) => {
    const result = await bridge.call('agent_user_input', {
      idempotency_key: 'question-' + createHash('sha256').update(request.request_id).digest('hex'),
      provider, native_tool: request.tool_name, execution_node: executionNode, questions: request.questions,
      ...(request.source ? {source:request.source} : {}),
    }, { signal: requestSignal ? AbortSignal.any([signal, requestSignal]) : signal }) as {
      data?: { status?: string; result?: { answers?: unknown } };
    };
    if (result.data?.status !== 'succeeded')
      throw Object.assign(new Error('The user question was cancelled before an answer was submitted.'), { code: 'CANCELLED' });
    return userAnswersSchema.parse(result.data.result?.answers);
  };
}

const nativeOption = z.union([
  z.string().min(1).transform(label => ({ label })),
  z.object({ label: z.string(), description: z.string().optional() }),
]);
const nativeQuestions = z.array(z.object({
  id: z.string().optional(), question: z.string(), header: z.string().optional(), detail: z.string().optional(),
  options: z.array(nativeOption).nullish(),
  isOther: z.boolean().optional(), isSecret: z.boolean().optional(),
  multiSelect: z.boolean().optional(), is_multi_select: z.boolean().optional(),
})).min(1);

export function normalizeNativeQuestions(provider: NativeProvider, value: unknown): UserQuestion[] {
  return nativeQuestions.parse(value).map((question, index) => userQuestionSchema.parse({
    id: provider === 'claude' || provider === 'antigravity' ? String(index) : provider === 'minimax' || provider === 'zcode' || provider === 'grok' || provider === 'hermes' ? (question.id ?? String(index)) : question.id,
    question: question.question, header: question.header, detail: question.detail,
    options: question.options ?? undefined,
    multi_select: question.multiSelect ?? question.is_multi_select ?? false,
    allow_custom: provider !== 'codex' || !question.options?.length || question.isOther !== false,
    secret: question.isSecret ?? false,
  }));
}

export function nativeAnswerValues(answer: UserAnswer): string[] {
  return [...answer.selected, ...(answer.custom !== undefined && answer.custom !== '' ? [answer.custom] : [])];
}
