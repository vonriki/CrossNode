import {z} from 'zod';

const identity = z.string().min(1).max(200).regex(/^[^\x00-\x1f\x7f]+$/);
export const claudePromptAnchorSchema = z.object({
  native_session_id: identity,
  message_id: identity,
  prompt_sha256: z.string().regex(/^sha256:[a-f0-9]{64}$/),
}).strict();
export const codexPromptAnchorSchema=z.object({
  native_session_id:identity,turn_id:identity,prompt_sha256:z.string().regex(/^sha256:[a-f0-9]{64}$/),
}).strict();
export const antigravityPromptAnchorSchema=z.object({
  native_session_id:identity,message_id:identity,prompt_sha256:z.string().regex(/^sha256:[a-f0-9]{64}$/),
}).strict();
export const minimaxPromptAnchorSchema=z.object({
  native_session_id:identity,message_id:identity,prompt_sha256:z.string().regex(/^sha256:[a-f0-9]{64}$/),
}).strict();
export const zcodePromptAnchorSchema=z.object({
  native_session_id:identity,message_id:identity,prompt_sha256:z.string().regex(/^sha256:[a-f0-9]{64}$/),
}).strict();
export const grokPromptAnchorSchema=z.object({
  native_session_id:identity,message_id:identity,prompt_sha256:z.string().regex(/^sha256:[a-f0-9]{64}$/),
}).strict();
export const hermesPromptAnchorSchema=z.object({
  native_session_id:identity,message_id:identity,prompt_sha256:z.string().regex(/^sha256:[a-f0-9]{64}$/),
}).strict();
const receiptFields={
  version: z.literal(1),
  lease_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  command_id: identity,
  anchor_seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
};
export const runtimeContextReceiptSchema = z.union([
  claudePromptAnchorSchema.extend(receiptFields).strict(),
  codexPromptAnchorSchema.extend({...receiptFields,provider:z.literal('codex')}).strict(),
  antigravityPromptAnchorSchema.extend({...receiptFields,provider:z.literal('antigravity')}).strict(),
  minimaxPromptAnchorSchema.extend({...receiptFields,provider:z.literal('minimax')}).strict(),
  zcodePromptAnchorSchema.extend({...receiptFields,provider:z.literal('zcode')}).strict(),
  grokPromptAnchorSchema.extend({...receiptFields,provider:z.literal('grok')}).strict(),
  hermesPromptAnchorSchema.extend({...receiptFields,provider:z.literal('hermes')}).strict(),
]);
export type ClaudePromptAnchor = z.infer<typeof claudePromptAnchorSchema>;
export type CodexPromptAnchor = z.infer<typeof codexPromptAnchorSchema>;
export type AntigravityPromptAnchor = z.infer<typeof antigravityPromptAnchorSchema>;
export type MinimaxPromptAnchor = z.infer<typeof minimaxPromptAnchorSchema>;
export type ZcodePromptAnchor = z.infer<typeof zcodePromptAnchorSchema>;
export type GrokPromptAnchor = z.infer<typeof grokPromptAnchorSchema>;
export type HermesPromptAnchor = z.infer<typeof hermesPromptAnchorSchema>;
export type RuntimeContextReceipt = z.infer<typeof runtimeContextReceiptSchema>;
export function readRuntimeOwnerContext(owner:unknown,leaseDigest:string):RuntimeContextReceipt|undefined {
  const value=owner as Record<string,unknown>|null;
  if(!value || value.lease_sha256!==leaseDigest)return;
  const parsed=runtimeContextReceiptSchema.safeParse(value.context);
  return parsed.success&&parsed.data.lease_sha256===leaseDigest?parsed.data:undefined;
}

/** Only the adapter's exact native acknowledgement is a prompt anchor. Tool,
 * assistant and arbitrary user payloads cannot assert conversation ownership. */
export function readClaudePromptAnchor(event: unknown): ClaudePromptAnchor | undefined {
  const value=event as Record<string,any>|null;
  if(!value || value.method!=='crossnode/promptAnchor' || value.parent_tool_use_id || value.agent_id ||
      value.params?.provider!=='claude' || value.params.parent_tool_use_id || value.params.agent_id)return;
  const parsed=claudePromptAnchorSchema.safeParse({native_session_id:value.params.native_session_id,
    message_id:value.params.message_id,prompt_sha256:value.params.prompt_sha256});
  return parsed.success ? parsed.data : undefined;
}

/** Codex acknowledges a native turn, not a Claude user-message UUID. */
export function readCodexPromptAnchor(event:unknown):CodexPromptAnchor|undefined {
  const value=event as Record<string,any>|null;
  if(!value||value.method!=='crossnode/promptAnchor'||value.params?.provider!=='codex'||
    value.parent_tool_use_id||value.agent_id||value.params.parent_tool_use_id||value.params.agent_id)return;
  const parsed=codexPromptAnchorSchema.safeParse({native_session_id:value.params.native_session_id,
    turn_id:value.params.turn_id,prompt_sha256:value.params.prompt_sha256});
  return parsed.success?parsed.data:undefined;
}

/** Antigravity ACP acknowledges submission against its exact native session and prompt request ID. */
export function readAntigravityPromptAnchor(event:unknown):AntigravityPromptAnchor|undefined {
  const value=event as Record<string,any>|null;
  if(!value||value.method!=='crossnode/promptAnchor'||value.params?.provider!=='antigravity'||
    value.parent_tool_use_id||value.agent_id||value.params.parent_tool_use_id||value.params.agent_id)return;
  const parsed=antigravityPromptAnchorSchema.safeParse({native_session_id:value.params.native_session_id,
    message_id:value.params.message_id,prompt_sha256:value.params.prompt_sha256});
  return parsed.success?parsed.data:undefined;
}

/** MiniMax ACP acknowledges submission against its exact native session and prompt request ID. */
export function readMinimaxPromptAnchor(event:unknown):MinimaxPromptAnchor|undefined {
  const value=event as Record<string,any>|null;
  if(!value||value.method!=='crossnode/promptAnchor'||value.params?.provider!=='minimax'||
    value.parent_tool_use_id||value.agent_id||value.params.parent_tool_use_id||value.params.agent_id)return;
  const parsed=minimaxPromptAnchorSchema.safeParse({native_session_id:value.params.native_session_id,
    message_id:value.params.message_id,prompt_sha256:value.params.prompt_sha256});
  return parsed.success?parsed.data:undefined;
}

/** ZCode app-server acknowledges submission against its exact native session and turn/request ID. */
export function readZcodePromptAnchor(event:unknown):ZcodePromptAnchor|undefined {
  const value=event as Record<string,any>|null;
  if(!value||value.method!=='crossnode/promptAnchor'||value.params?.provider!=='zcode'||
    value.parent_tool_use_id||value.agent_id||value.params.parent_tool_use_id||value.params.agent_id)return;
  const parsed=zcodePromptAnchorSchema.safeParse({native_session_id:value.params.native_session_id,
    message_id:value.params.message_id,prompt_sha256:value.params.prompt_sha256});
  return parsed.success?parsed.data:undefined;
}

/** Grok Build ACP acknowledges submission against its exact native session and prompt request ID. */
export function readGrokPromptAnchor(event:unknown):GrokPromptAnchor|undefined {
  const value=event as Record<string,any>|null;
  if(!value||value.method!=='crossnode/promptAnchor'||value.params?.provider!=='grok'||
    value.parent_tool_use_id||value.agent_id||value.params.parent_tool_use_id||value.params.agent_id)return;
  const parsed=grokPromptAnchorSchema.safeParse({native_session_id:value.params.native_session_id,
    message_id:value.params.message_id,prompt_sha256:value.params.prompt_sha256});
  return parsed.success?parsed.data:undefined;
}

/** Hermes Agent ACP acknowledges submission against its exact native session and prompt request ID. */
export function readHermesPromptAnchor(event:unknown):HermesPromptAnchor|undefined {
  const value=event as Record<string,any>|null;
  if(!value||value.method!=='crossnode/promptAnchor'||value.params?.provider!=='hermes'||
    value.parent_tool_use_id||value.agent_id||value.params.parent_tool_use_id||value.params.agent_id)return;
  const parsed=hermesPromptAnchorSchema.safeParse({native_session_id:value.params.native_session_id,
    message_id:value.params.message_id,prompt_sha256:value.params.prompt_sha256});
  return parsed.success?parsed.data:undefined;
}

/** A terminal owner receipt establishes context only. It is not a model result,
 * input replay, journal cursor advancement or proof of completed execution. */
export function retainedRuntimeContext(event:unknown,provider:'claude'|'codex'|'antigravity'|'minimax'|'zcode'|'grok'|'hermes'='claude'): RuntimeContextReceipt | undefined {
  const value=event as Record<string,any>|null;
  if(!value || value.method!=='crossnode/runtimeContextRetained' || value.params?.provider!==provider ||
      value.params.source!=='owned_terminal_prompt_anchor')return;
  const parsed=runtimeContextReceiptSchema.safeParse(value.params.receipt);
  return parsed.success && ('provider' in parsed.data?parsed.data.provider:'claude')===provider ? parsed.data : undefined;
}
