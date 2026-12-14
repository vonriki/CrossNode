import type {
  DashboardContextBreakdown,
  DashboardContextCategory,
  DashboardUpdate,
} from '../../contracts/src/dashboard.ts';

/**
 * CJK-aware lightweight token estimator for Crossnode-injected prompt/schema overhead.
 * CJK ideographs/kana/hangul average ~1.5 chars/token; Latin/code averages ~3.8 chars/token.
 */
export function estimateTokensForText(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x3000 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.max(1, Math.round(cjk / 1.5 + other / 3.8));
}

export interface ContextBreakdownToolItem {
  server: string;
  name: string;
  tokens: number;
  deferred?: boolean;
}

export interface ContextBreakdownMemoryItem {
  path: string;
  tokens: number;
}

export interface ContextBreakdownHints {
  system_prompt_tokens?: number;
  system_tools_tokens?: number;
  mcp_tools?: ContextBreakdownToolItem[];
  mcp_instructions_tokens?: number;
  skills?: { total: number; included: number; tokens: number };
  memory_files?: ContextBreakdownMemoryItem[];
}

export interface ContextBreakdownHintsQuery {
  projectId: string;
  conversationId: string | null;
  sessionId: string | null;
  agentProfileId: string | null;
  provider: DashboardUpdate['provider'];
}

export interface ContextBreakdownEstimateInput extends ContextBreakdownHints {
  provider: DashboardUpdate['provider'];
  used_tokens: number;
  window_tokens: number | null;
}

/** Provider baseline overhead estimates (in tokens) when native breakdown is unavailable. */
export const PROVIDER_DEFAULT_SYSTEM_PROMPT_TOKENS: Record<DashboardUpdate['provider'], number> = {
  claude: 3600,
  codex: 3200,
  antigravity: 4200,
  dsh: 2600,
  minimax: 2400,
  grok: 2600,
  zcode: 2600,
  hermes: 2600,
};

export const PROVIDER_DEFAULT_CORE_MCP_TOKENS: Record<DashboardUpdate['provider'], number> = {
  claude: 4800,
  codex: 4600,
  antigravity: 5400,
  dsh: 4400,
  minimax: 4400,
  grok: 4400,
  zcode: 4400,
  hermes: 4400,
};

const safeNonNegInt = (value: number | undefined, fallback = 0): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.round(value)) : fallback;

/**
 * Produces an honest, total-calibrated context breakdown for providers without native
 * per-category telemetry (Codex, Antigravity, DSH, MiniMax, Grok, ZCode, Hermes, and Claude
 * before its first native summary).
 *
 * Guarantees:
 * - Sum of all `kind === 'used'` categories equals `Math.round(used_tokens)` exactly.
 * - `free` equals `Math.max(0, window_tokens - used_tokens)` when window is known.
 * - Deferred schemas are reported separately (`kind === 'deferred'`) outside window totals.
 * - Every category is marked `quality: 'estimated'` and `basis: 'estimated'`.
 */
export function computeContextBreakdown(
  input: ContextBreakdownEstimateInput,
): DashboardContextBreakdown {
  const totalUsed = safeNonNegInt(input.used_tokens, 0);
  const windowTokens =
    input.window_tokens !== null && Number.isFinite(input.window_tokens) && input.window_tokens > 0
      ? Math.round(input.window_tokens)
      : null;

  const defaultSystemPrompt = PROVIDER_DEFAULT_SYSTEM_PROMPT_TOKENS[input.provider] ?? 2600;
  const defaultCoreMcp = PROVIDER_DEFAULT_CORE_MCP_TOKENS[input.provider] ?? 4400;

  const rawSystemPrompt = safeNonNegInt(input.system_prompt_tokens, defaultSystemPrompt);
  const rawSystemTools = safeNonNegInt(input.system_tools_tokens, 0);
  const rawMcpInstructions = safeNonNegInt(input.mcp_instructions_tokens, 0);

  const mcpTools = input.mcp_tools ?? [];
  const loadedMcpTools = mcpTools.filter((item) => !item.deferred);
  const deferredMcpTools = mcpTools.filter((item) => item.deferred);
  const rawMcpLoaded =
    loadedMcpTools.length > 0
      ? loadedMcpTools.reduce((sum, item) => sum + safeNonNegInt(item.tokens, 0), 0)
      : defaultCoreMcp;
  const rawMcpDeferred = deferredMcpTools.reduce(
    (sum, item) => sum + safeNonNegInt(item.tokens, 0),
    0,
  );

  const rawSkills = safeNonNegInt(input.skills?.tokens, 0);
  const memoryFiles = input.memory_files ?? [];
  const rawMemory = memoryFiles.reduce((sum, item) => sum + safeNonNegInt(item.tokens, 0), 0);

  const fixedCandidates: Array<{ id: DashboardContextCategory['id']; raw: number }> = [
    { id: 'system_prompt', raw: rawSystemPrompt },
    { id: 'system_tools', raw: rawSystemTools },
    { id: 'mcp_tools', raw: rawMcpLoaded },
    { id: 'mcp_instructions', raw: rawMcpInstructions },
    { id: 'skills', raw: rawSkills },
    { id: 'memory', raw: rawMemory },
  ];
  const fixedEntries = fixedCandidates.filter((entry) => entry.raw > 0);

  const fixedSum = fixedEntries.reduce((sum, entry) => sum + entry.raw, 0);
  const categories: DashboardContextCategory[] = [];

  if (totalUsed === 0) {
    // Nothing used yet; only emit free + deferred if available.
  } else if (fixedSum <= totalUsed) {
    const messagesTokens = totalUsed - fixedSum;
    if (messagesTokens > 0) {
      categories.push({ id: 'messages', tokens: messagesTokens, kind: 'used', quality: 'estimated' });
    }
    for (const entry of fixedEntries) {
      categories.push({ id: entry.id, tokens: entry.raw, kind: 'used', quality: 'estimated' });
    }
  } else {
    // Calibrate fixed estimates proportionally so sum(used) === totalUsed strictly.
    const scale = totalUsed / fixedSum;
    let allocated = 0;
    const scaled = fixedEntries.map((entry, idx) => {
      const tokens =
        idx === fixedEntries.length - 1
          ? Math.max(0, totalUsed - allocated)
          : Math.max(0, Math.floor(entry.raw * scale));
      allocated += tokens;
      return { id: entry.id, tokens };
    });
    for (const entry of scaled) {
      if (entry.tokens > 0) {
        categories.push({ id: entry.id, tokens: entry.tokens, kind: 'used', quality: 'estimated' });
      }
    }
  }

  if (windowTokens !== null) {
    const freeTokens = Math.max(0, windowTokens - totalUsed);
    categories.push({ id: 'free', tokens: freeTokens, kind: 'free', quality: 'estimated' });
  }
  if (rawMcpDeferred > 0) {
    categories.push({
      id: 'deferred_mcp_tools',
      tokens: rawMcpDeferred,
      kind: 'deferred',
      quality: 'estimated',
    });
  }

  const details: NonNullable<DashboardContextBreakdown['details']> = {};
  if (mcpTools.length > 0) {
    details.mcp_tools = mcpTools.slice(0, 128).map((item) => ({
      server: item.server.slice(0, 120),
      name: item.name.slice(0, 160),
      tokens: safeNonNegInt(item.tokens, 0),
      ...(item.deferred ? { deferred: true } : {}),
    }));
  }
  if (memoryFiles.length > 0) {
    details.memory_files = memoryFiles.slice(0, 64).map((item) => ({
      path: item.path.slice(0, 400),
      tokens: safeNonNegInt(item.tokens, 0),
    }));
  }
  if (input.skills && (input.skills.total > 0 || input.skills.tokens > 0)) {
    details.skills = {
      total: safeNonNegInt(input.skills.total, 0),
      included: safeNonNegInt(input.skills.included, 0),
      tokens: safeNonNegInt(input.skills.tokens, 0),
    };
  }

  return {
    basis: 'estimated',
    categories,
    ...(Object.keys(details).length > 0 ? { details } : {}),
  };
}

export const estimateContextBreakdown = computeContextBreakdown;
