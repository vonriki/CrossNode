export type ClawdMood = 'idle' | 'run' | 'dash' | 'sleep';
/** The speed card's companion: DeepSeek sessions get DeepSeek's whale, Antigravity the prism cat,
 *  Codex the GPT white dragon, MiniMax its waveform pulse, Grok its orbiting singularity, Hermes its winged cadence, everything else Clawd. */
export type SpeedMascot = 'clawd' | 'whale' | 'cat' | 'dragon' | 'minimax' | 'grok' | 'hermes';

export function speedMascot(provider?: string | null): SpeedMascot {
  return provider === 'dsh'
    ? 'whale'
    : provider === 'antigravity'
      ? 'cat'
      : provider === 'codex'
        ? 'dragon'
        : provider === 'minimax'
          ? 'minimax'
          : provider === 'grok'
            ? 'grok'
            : provider === 'hermes'
              ? 'hermes'
              : 'clawd';
}

/** Pace of Clawd's stride at the recent average; faster calls shorten it, slower ones lengthen it. */
const BASE_STRIDE = 0.36;
const SLEEP_AFTER_MS = 30 * 60000;

/** Newest call against the recent window: 1 is average, 1.3 is 30% faster than usual. */
export function clawdRelativeSpeed(samples: readonly number[]): number {
  const latest = samples.at(-1);
  if (latest === undefined || samples.length < 2) return 1;
  const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length;
  return mean > 0 ? latest / mean : 1;
}

/** Seconds per step. Squared so a modest change in speed is still visible in the gait. */
export function clawdStride(relative: number): number {
  if (!Number.isFinite(relative) || relative <= 0) return BASE_STRIDE;
  return Math.min(0.7, Math.max(0.14, BASE_STRIDE / relative ** 2));
}

export function clawdMood(input: {
  active: boolean;
  relative: number;
  observedAt?: string | null;
  now: number;
}): ClawdMood {
  if (input.active) return input.relative >= 1.1 ? 'dash' : 'run';
  const age = input.now - Date.parse(input.observedAt ?? '');
  return Number.isFinite(age) && age > SLEEP_AFTER_MS ? 'sleep' : 'idle';
}
