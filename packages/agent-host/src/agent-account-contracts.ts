import { z } from 'zod';
import { antigravityAccountSchema, unavailableAntigravityAccount } from './antigravity-account.ts';
import { claudeAccountSchema, unavailableClaudeAccount } from './claude-account.ts';
import { codexAccountSchema, unavailableCodexAccount } from './codex-account.ts';
import { minimaxAccountSchema, unavailableMinimaxAccount } from './minimax-account.ts';
import { unavailableZcodeAccount, zcodeAccountSchema } from './zcode-account.ts';
import { grokAccountSchema, unavailableGrokAccount } from './grok-account.ts';
import { hermesAccountSchema, unavailableHermesAccount } from './hermes-account.ts';

export const agentAccountSchema = z.discriminatedUnion('source', [
  claudeAccountSchema,
  codexAccountSchema,
  antigravityAccountSchema,
  minimaxAccountSchema,
  zcodeAccountSchema,
  grokAccountSchema,
  hermesAccountSchema,
]);
export type AgentAccount = z.infer<typeof agentAccountSchema>;
export type AccountProvider = 'claude' | 'codex' | 'antigravity' | 'minimax' | 'zcode' | 'grok' | 'hermes';
export function unavailableAgentAccount(provider: AccountProvider, reason: string): AgentAccount {
  if (provider === 'codex') return unavailableCodexAccount(reason);
  if (provider === 'antigravity') return unavailableAntigravityAccount(reason);
  if (provider === 'minimax') return unavailableMinimaxAccount(reason);
  if (provider === 'zcode') return unavailableZcodeAccount(reason);
  if (provider === 'grok') return unavailableGrokAccount(reason);
  if (provider === 'hermes') return unavailableHermesAccount(reason);
  return unavailableClaudeAccount(reason);
}
