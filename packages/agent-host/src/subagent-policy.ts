import type { AgentProvider, SubagentPolicy } from './profile.ts';
import { antigravitySubagentPolicyContext } from './antigravity-subagents.ts';
import {
  grokSwarmPolicyContext,
  hermesSwarmPolicyContext,
  minimaxSwarmPolicyContext,
  zcodeSwarmPolicyContext,
  type SwarmRuntimeControls,
} from './swarm-controls.ts';

export const SUBAGENT_POLICY_OFF_DENY_REASON =
  'Subagent delegation is disabled by the current Crossnode subagent policy (off); complete the task directly using batched parallel Crossnode MCP tools.';

export function normalizeSubagentPolicy(
  policy: SubagentPolicy | null | undefined,
): SubagentPolicy {
  return policy === 'off' || policy === 'aggressive' ? policy : 'balanced';
}

/**
 * Per-turn tail guidance appended after `[Crossnode current-turn authorization]` so the
 * conversation prefix (system prompt, MCP schemas, and prior turns) stays byte-identical
 * and preserves KV/prompt cache hits when switching policies between turns.
 */
export function providerSubagentPolicyContext(
  provider: AgentProvider,
  policy?: SubagentPolicy | null,
  swarm?: SwarmRuntimeControls,
): string {
  if (provider === 'antigravity') {
    return antigravitySubagentPolicyContext(policy, swarm);
  }
  if (provider === 'minimax' || provider === 'zcode' || provider === 'grok' || provider === 'hermes') {
    if (swarm) {
      if (provider === 'zcode') return zcodeSwarmPolicyContext(swarm, policy);
      if (provider === 'grok') return grokSwarmPolicyContext(swarm, policy);
      if (provider === 'hermes') return hermesSwarmPolicyContext(swarm, policy);
      return minimaxSwarmPolicyContext(swarm, policy);
    }
    const mode = normalizeSubagentPolicy(policy);
    if (mode === 'off') {
      return (
        '\n\n[Crossnode subagent policy]\n' +
        '{"mode":"off"}\n' +
        'Hard constraint: do not invoke native subagent tools. Complete the task directly in this turn, batching all independent read/search/edit Crossnode MCP tool calls in parallel within each turn for minimum latency.'
      );
    }
    if (mode === 'aggressive') {
      return (
        '\n\n[Crossnode subagent policy]\n' +
        '{"mode":"aggressive"}\n' +
        'User-explicit instructions on whether or how many subagents to spawn always take precedence over this default policy. ' +
        'When the user does not specify a count: before executing, check if the task contains >=2 independent items, modules, review angles, or strictly disjoint file sets; if native subagent tools are available, launch parallel subagents (typically 2-4 by default) on the very first action instead of serially reading everything in the parent first. ' +
        'For parallel edits assign strictly non-overlapping file ownership in each brief and keep shared global builds, port-binding tests, and final integration in the parent agent. ' +
        'For single-file or tightly coupled steps handled directly in the parent, batch all independent Crossnode MCP tool calls in parallel within a single turn.'
      );
    }
    return (
      '\n\n[Crossnode subagent policy]\n' +
      '{"mode":"balanced"}\n' +
      'User-explicit instructions on whether or how many subagents to spawn always take precedence over this default policy. ' +
      'When the user does not specify: handle small or linear tasks (<=3 known files or 1-2 tool rounds) directly in the parent using parallel Crossnode MCP tool batches in one turn. ' +
      'For independent read-only exploration across >=2 modules, multi-angle reviews, or multi-step checks, spawn parallel subagents (typically 2-3) when native subagent tools are available. ' +
      'Keep file edits, shared builds, and final verification serialized in the parent agent unless the user asks otherwise.'
    );
  }
  if (swarm) return '';
  const mode = normalizeSubagentPolicy(policy);
  if (provider === 'claude') {
    if (mode === 'off') {
      return (
        '\n\n[Crossnode subagent policy]\n' +
        '{"mode":"off"}\n' +
        'Hard constraint (enforced by PreToolUse hook): do not invoke the Agent subagent tool. Complete the task directly in this turn, batching all independent read/search/edit Crossnode MCP tool calls in parallel within each turn for minimum latency.'
      );
    }
    if (mode === 'aggressive') {
      return (
        '\n\n[Crossnode subagent policy]\n' +
        '{"mode":"aggressive"}\n' +
        'User-explicit instructions on whether or how many subagents to spawn always take precedence over this default policy. ' +
        'When the user does not specify a count: before executing, check if the task contains >=2 independent items, modules, review angles, or strictly disjoint file sets; if so, launch parallel Agent subagents (typically 2-4 by default) on the very first action instead of serially reading everything in the parent first. ' +
        'Prefer a lighter model (e.g. "haiku" or "sonnet") for read-only exploration when appropriate; for parallel edits assign strictly non-overlapping file ownership in each brief and keep shared global builds, port-binding tests, and final integration in the parent agent. ' +
        'For single-file or tightly coupled steps handled directly in the parent, batch all independent Crossnode MCP tool calls in parallel within a single turn.'
      );
    }
    return (
      '\n\n[Crossnode subagent policy]\n' +
      '{"mode":"balanced"}\n' +
      'User-explicit instructions on whether or how many subagents to spawn always take precedence over this default policy. ' +
      'When the user does not specify: handle small or linear tasks (<=3 known files or 1-2 tool rounds) directly in the parent using parallel Crossnode MCP tool batches in one turn. ' +
      'For independent read-only exploration across >=2 modules, multi-angle reviews, or multi-step checks, spawn parallel Agent subagents (typically 2-3; prefer a lighter model such as "haiku" or "sonnet" for read-only scouts when appropriate). ' +
      'Keep file edits, shared builds, and final verification serialized in the parent agent unless the user asks otherwise.'
    );
  }
  if (provider === 'codex') {
    if (mode === 'off') {
      return (
        '\n\n[Crossnode subagent policy]\n' +
        '{"mode":"off"}\n' +
        'Hard constraint (enforced by runtime multi_agent=false): native subagents are disabled for this turn. Complete the task directly in this turn, batching all independent read/search/edit Crossnode MCP tool calls in parallel within each turn for minimum latency.'
      );
    }
    if (mode === 'aggressive') {
      return (
        '\n\n[Crossnode subagent policy]\n' +
        '{"mode":"aggressive"}\n' +
        'User-explicit instructions on whether or how many subagents to spawn always take precedence over this default policy. ' +
        'When the user does not specify a count: before executing, check if the task contains >=2 independent items, modules, review angles, or strictly disjoint file sets; if multi-agent tools are available, launch parallel subagents (typically 2-4 by default) on the very first action instead of serially reading everything in the parent first. ' +
        'For parallel edits assign strictly non-overlapping file ownership in each brief and keep shared global builds, port-binding tests, and final integration in the parent agent. ' +
        'For single-file or tightly coupled steps handled directly in the parent, batch all independent Crossnode MCP tool calls in parallel within a single turn.'
      );
    }
    return (
      '\n\n[Crossnode subagent policy]\n' +
      '{"mode":"balanced"}\n' +
      'User-explicit instructions on whether or how many subagents to spawn always take precedence over this default policy. ' +
      'When the user does not specify: handle small or linear tasks (<=3 known files or 1-2 tool rounds) directly in the parent using parallel Crossnode MCP tool batches in one turn. ' +
      'For independent read-only exploration across >=2 modules, multi-angle reviews, or multi-step checks, spawn parallel subagents (typically 2-3) when multi-agent tools are available. ' +
      'Keep file edits, shared builds, and final verification serialized in the parent agent unless the user asks otherwise.'
    );
  }
  // DeepSeek Harness (dsh)
  if (mode === 'off') {
    return (
      '\n\n[Crossnode subagent policy]\n' +
      '{"mode":"off"}\n' +
      'Hard constraint (enforced by runtime tool guard): do not invoke subagent or subagent_fork tools. Complete the task directly in this turn, batching all independent read/search/edit Crossnode MCP tool calls in parallel within each turn for minimum latency.'
    );
  }
  if (mode === 'aggressive') {
    return (
      '\n\n[Crossnode subagent policy]\n' +
      '{"mode":"aggressive"}\n' +
      'User-explicit instructions on whether or how many subagents to spawn always take precedence over this default policy. ' +
      'When the user does not specify a count: before executing, check if the task contains >=2 independent items, modules, review angles, or strictly disjoint file sets; if subagent tools are available, launch parallel subagents (typically 2-4 by default) on the very first action instead of serially reading everything in the parent first. ' +
      'For parallel edits assign strictly non-overlapping file ownership in each brief and keep shared global builds, port-binding tests, and final integration in the parent agent. ' +
      'For single-file or tightly coupled steps handled directly in the parent, batch all independent Crossnode MCP tool calls in parallel within a single turn.'
    );
  }
  return (
    '\n\n[Crossnode subagent policy]\n' +
    '{"mode":"balanced"}\n' +
    'User-explicit instructions on whether or how many subagents to spawn always take precedence over this default policy. ' +
    'When the user does not specify: handle small or linear tasks (<=3 known files or 1-2 tool rounds) directly in the parent using parallel Crossnode MCP tool batches in one turn. ' +
    'For independent read-only exploration across >=2 modules, multi-angle reviews, or multi-step checks, spawn parallel subagents (typically 2-3) when subagent tools are available. ' +
    'Keep file edits, shared builds, and final verification serialized in the parent agent unless the user asks otherwise.'
  );
}
