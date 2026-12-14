import type { Profile } from './lib-types.ts';

export type AgentProvider = Profile['provider'];
export interface AgentProviderOption<T extends string = AgentProvider> {
  id: T;
  label: string;
  vendor?: string;
  aliases?: readonly string[];
  badge?: string;
}

/** Presentation metadata for supported adapters. New adapters need no picker layout changes. */
export const agentProviderOptions: readonly AgentProviderOption[] = [
  { id: 'claude', label: 'Claude Code', vendor: 'Anthropic', aliases: ['claude', 'claudecode', 'anthropic'], badge: 'C' },
  { id: 'antigravity', label: 'Antigravity', vendor: 'Google', aliases: ['agy', 'antigravity'], badge: 'AG' },
  { id: 'codex', label: 'Codex', vendor: 'OpenAI', aliases: ['codex', 'openai', 'gpt'], badge: 'CX' },
  { id: 'dsh', label: 'DeepSeek Harness', vendor: 'DeepSeek', aliases: ['dsh', 'ds', 'deepseek', 'deepseekharness'], badge: 'DS' },
  { id: 'minimax', label: 'MiniMax', vendor: 'MiniMax', aliases: ['minimax', 'mcode', 'mm', 'minimax-code'], badge: 'MM' },
  { id: 'zcode', label: 'ZCode', vendor: 'Z.AI / 智谱', aliases: ['zcode', 'z.ai', 'glm', 'zhipu'], badge: 'ZCode' },
  { id: 'grok', label: 'Grok', vendor: 'xAI', aliases: ['grok', 'grok-build', 'xai', 'x.ai', 'spacexai'], badge: 'Grok' },
  { id: 'hermes', label: 'Hermes Agent', vendor: 'Nous Research', aliases: ['hermes', 'hermes-agent', 'nous', 'nousresearch'], badge: 'Hermes' },
];

const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase().replace(/[\s_-]+/g, '');

export function matchesAgentProvider<T extends string>(option: AgentProviderOption<T>, query: string) {
  const text = normalize(query);
  return !text || [option.id, option.label, option.vendor ?? '', ...(option.aliases ?? [])]
    .some(value => normalize(value).includes(text));
}
