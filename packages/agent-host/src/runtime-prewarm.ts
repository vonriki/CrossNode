import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { nativeControlsSchema } from './native-controls.ts';
import { runtimeSettingsSchema } from './runtime-settings.ts';
import { runtimeConfigurationSnapshot } from './runtime-config-stamp.ts';

export const PREWARM_PROVIDERS = ['claude', 'codex', 'antigravity', 'grok', 'minimax', 'zcode', 'hermes'] as const;
export type PrewarmProvider = (typeof PREWARM_PROVIDERS)[number];

export type PreparedSessionStarter<TRuntime = unknown> = {
  readonly alive: boolean;
  readonly sessionId: undefined;
  beginThread?(target:{kind:'fresh'}|{kind:'resume';thread_id:string}):void;
  activateSession(options: any): Promise<TRuntime>;
  close(): Promise<void>;
};

const absolutePath = z.string().min(1).refine(value => path.isAbsolute(value));
export const runtimePrewarmInputSchema = z.object({
  provider: z.enum(PREWARM_PROVIDERS),
  executable: z.string().min(1),
  executable_args: z.array(z.string()).max(10).default([]),
  mcp_config: absolutePath.optional(),
  history_native_id: z.string().min(1).max(200).optional(),
  codex_thread: z.discriminatedUnion('kind',[
    z.object({kind:z.literal('fresh')}).strict(),
    z.object({kind:z.literal('resume'),thread_id:z.string().regex(/^[A-Za-z0-9_-]{1,200}$/)}).strict(),
  ]).optional(),
  native_controls: nativeControlsSchema.optional(),
  native_cwd: absolutePath.optional(),
  model: z.string().min(1).max(200).optional(),
  runtime: runtimeSettingsSchema.optional(),
}).strict().superRefine((data, ctx) => {
  if (data.codex_thread && (data.provider!=='codex' || data.runtime?.swarm))
    ctx.addIssue({code:'custom',path:['codex_thread'],message:'A native standby belongs to one Codex conversation.'});
  if (data.provider === 'claude') {
    if (!data.mcp_config) {
      ctx.addIssue({ code: 'custom', path: ['mcp_config'], message: 'Claude prewarm requires mcp_config.' });
    }
    if (data.history_native_id ? data.native_controls && data.native_controls.provider!=='claude'
      : !data.native_controls || data.native_controls.provider !== 'claude' || data.native_controls.permission_mode === 'crossnode_read_only') {
      ctx.addIssue({ code: 'custom', path: ['native_controls'], message: 'Claude prewarm requires Claude native_controls outside crossnode_read_only.' });
    }
  } else if (data.history_native_id || (data.native_controls && data.native_controls.provider !== data.provider)) {
    ctx.addIssue({ code: 'custom', path: ['native_controls'], message: `Prewarm native_controls provider must match ${data.provider}.` });
  }
});
export const runtimePrewarmSchema = z.object({
  expires_at: z.number().int().positive(),
  input: runtimePrewarmInputSchema,
  mcp: z.object({ command: z.string().min(1), args: z.array(z.string()).max(20) }).strict().optional(),
}).strict().superRefine((data, ctx) => {
  if (data.input.provider === 'claude' && !data.mcp) {
    ctx.addIssue({ code: 'custom', path: ['mcp'], message: 'Claude prewarm requires mcp executable metadata.' });
  }
});
export type RuntimePrewarmInput = z.infer<typeof runtimePrewarmInputSchema>;
export type RuntimePrewarm = z.infer<typeof runtimePrewarmSchema>;
export type RuntimePrewarmState = 'preparing' | 'ready' | 'claimed' | 'discarded' | 'failed';
export type RuntimePrewarmMissReason = 'expired' | 'cancelled' | 'not_ready' | 'configuration_changed' | 'prepare_failed';

/** Only a proven refusal before native claim may use the original cold path.
 * No user input alone is insufficient: an accepted claim may have run hooks. */
export function canFallbackClaudePrewarm(error: unknown, submitted: boolean): boolean {
  if (submitted || !error || typeof error !== 'object') return false;
  const value = error as {code?:unknown;prewarm_refusal?:{reason?:unknown;claimed?:unknown;input_yielded?:unknown}};
  const proof = value.prewarm_refusal;
  return value.code === 'CLAUDE_SDK_PRECLAIM_REJECTED' && proof?.claimed === false && proof.input_yielded === false &&
    ['cwd_not_found','env_key_not_claimable','project_settings_not_claimable','permission_mode_not_claimable'].includes(String(proof.reason));
}

/** Bind the parked CLI to the future turn's configuration, never to a grant.
 * The gate replaces only its own endpoint variables when it activates. */
export async function runtimePrewarmIdentity(input: RuntimePrewarmInput, template?: {command:string;args:string[]}) {
  if (input.provider === 'claude') {
    if (!input.mcp_config) throw new Error('Claude prewarm needs a Crossnode MCP executable template.');
    const [snapshot, raw] = await Promise.all([
      runtimeConfigurationSnapshot(input),
      template ? JSON.stringify({mcpServers:{crossnode:template}}) : fs.readFile(input.mcp_config, 'utf8'),
    ]);
    const scope = snapshot.claudeScope?.stamp;
    if (!scope) throw new Error('Claude prewarm configuration scope is unavailable.');
    const entry = JSON.parse(raw)?.mcpServers?.crossnode;
    if (!entry || typeof entry.command !== 'string' || !Array.isArray(entry.args) ||
        !entry.args.every((arg: unknown) => typeof arg === 'string'))
      throw new Error('Claude prewarm needs a Crossnode MCP executable template.');
    const environment = Object.entries(entry.env ?? {}).filter(([key]) =>
      key !== 'CROSSNODE_BRIDGE_CONFIG' && key !== 'CROSSNODE_GATE_WAIT' &&
      key !== 'CROSSNODE_TOOL_CATALOG_SIGNAL').sort(([a], [b]) => a.localeCompare(b));
    const identity = (stamp: string) => createHash('sha256').update(JSON.stringify({
      stamp, scope, controls: input.native_controls, history:input.history_native_id,
      mcp: { command: entry.command, args: entry.args, environment },
    })).digest('hex');
    // The SDK can refresh credentials during startup. Only the final claim uses the full stamp.
    return { snapshot, scope, startupIdentity: identity(snapshot.startupInvariantStamp), identity: identity(snapshot.stamp) };
  }
  const snapshot = await runtimeConfigurationSnapshot(input);
  const identity = createHash('sha256').update(JSON.stringify({
    provider: input.provider,
    invariant: input.codex_thread ? snapshot.stamp : snapshot.inferenceInvariantStamp,
    ...(input.codex_thread ? {target:input.codex_thread,controlsExact:input.native_controls} : {}),
    controls: input.native_controls
      ? { provider: input.native_controls.provider, permission_mode: input.native_controls.permission_mode }
      : null,
  })).digest('hex');
  return { snapshot, scope: null, identity, startupIdentity: identity };
}

export interface PreparedRuntime<T> {
  identity: string;
  value: T;
  close(): Promise<void>;
}

/** One worker-owned spare. Only take() transfers ownership; no prompt enters the slot. */
export class RuntimePrewarmSlot<T> {
  private abort = new AbortController();
  private ready?: PreparedRuntime<T>;
  private task: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private startupIdentity?: string;
  private requestedIdentity?: string;
  private joining = false;
  private disposing = false;
  private claimed = false;
  private closed = false;
  constructor(options: {
    expiresAt: number;
    signal: AbortSignal;
    prepare(signal: AbortSignal, identify: (startupIdentity: string) => void): Promise<PreparedRuntime<T>>;
    state?(state: RuntimePrewarmState, reason?: RuntimePrewarmMissReason): void;
    /** Optional owner-side atomic idle check/fence. Returning false defers
     * automatic expiry; explicit discard/close retains cancellation semantics. */
    tryExpire?(): boolean;
  }) {
    this.options = options;
    const remaining = Math.min(300_000, options.expiresAt - Date.now());
    if (remaining <= 0 || options.signal.aborted) {
      this.closed = true;
      this.abort.abort();
      this.task = Promise.resolve();
      options.state?.('discarded', remaining <= 0 ? 'expired' : 'cancelled');
      return;
    }
    options.state?.('preparing');
    this.timer = setTimeout(() => this.expire(), remaining);
    this.timer.unref();
    this.task = (async () => {
      let value: PreparedRuntime<T>;
      try {
        value = await options.prepare(AbortSignal.any([options.signal, this.abort.signal]), identity => {
          this.startupIdentity = identity;
          if (this.requestedIdentity && this.requestedIdentity !== identity) this.discard('configuration_changed');
        });
      } catch {
        if (!this.closed) {
          this.closed = true;
          this.abort.abort();
          clearTimeout(this.timer);
          options.state?.('failed', 'prepare_failed');
        }
        return;
      }
      if (this.closed || options.signal.aborted) {
        this.disposing = true;
        await value.close();
      }
      else { this.ready = value; options.state?.('ready'); }
    })();
    void this.task.catch(() => {});
  }
  private options: { state?(state: RuntimePrewarmState, reason?: RuntimePrewarmMissReason): void; tryExpire?(): boolean };

  private expire() {
    if (this.closed || this.claimed) return;
    let permitted = !this.options.tryExpire;
    try { if (this.options.tryExpire) permitted = this.options.tryExpire(); }
    catch { /* An unavailable idle observation cannot cancel preparation. */ }
    if (permitted) this.discard('expired');
    else if (!this.closed && !this.claimed) {
      this.timer = setTimeout(() => this.expire(), 1000);
      this.timer.unref();
    }
  }

  /** Join only the first compatible initialization. A stuck spare must not block cold launch. */
  async handoff(
    readIdentity: () => Promise<{ startupIdentity: string; identity: string }>,
    signal: AbortSignal,
  ): Promise<T | undefined> {
    if (this.closed || this.claimed || this.joining) return;
    this.joining = true;
    const cancel = () => this.discard();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      signal.throwIfAborted();
      const pending = !this.ready;
      let current = await readIdentity().catch(() => null);
      signal.throwIfAborted();
      if (this.closed || this.claimed) return;
      if (!current || (pending && this.startupIdentity && this.startupIdentity !== current.startupIdentity)) {
        this.discard('configuration_changed');
        return;
      }
      if (!pending) return this.take(current.identity);
      this.requestedIdentity = current.startupIdentity;
      if (!this.ready) {
        const timer = setTimeout(() => this.discard('not_ready'), 1000);
        try {
          await new Promise<void>(resolve => {
            const wake = () => {
              this.abort.signal.removeEventListener('abort', wake);
              resolve();
            };
            this.abort.signal.addEventListener('abort', wake, { once: true });
            void this.task.then(wake, wake);
          });
        } finally { clearTimeout(timer); }
      }
      signal.throwIfAborted();
      if (this.closed || !this.ready) return;
      // Re-read after the wait: neither the command's files nor credentials are frozen.
      current = await readIdentity().catch(() => null);
      signal.throwIfAborted();
      if (current) return this.take(current.identity);
      this.discard('configuration_changed');
    } finally {
      signal.removeEventListener('abort', cancel);
      if (signal.aborted) this.discard();
    }
  }

  take(identity: string): T | undefined {
    if (this.closed || this.claimed) return undefined;
    if (!this.ready || this.ready.identity !== identity) {
      this.discard(this.ready ? 'configuration_changed' : 'not_ready');
      return undefined;
    }
    const ready = this.ready;
    this.ready = undefined;
    this.claimed = true;
    clearTimeout(this.timer);
    this.options.state?.('claimed');
    return ready.value;
  }
  discard(reason: RuntimePrewarmMissReason = 'cancelled') {
    if (this.closed || this.claimed) return;
    this.closed = true;
    this.abort.abort();
    clearTimeout(this.timer);
    const ready = this.ready;
    this.ready = undefined;
    if (ready) {
      this.disposing = true;
      this.task = this.task.then(() => ready.close());
    }
    // Retain any cleanup rejection for close(), without an unhandled rejection.
    void this.task.catch(() => {});
    this.options.state?.('discarded', reason);
  }
  async close(options: { drainPreparation?: boolean } = {}) {
    this.discard();
    // A durable owner cannot publish a closed journal before its child has drained.
    // Otherwise late results are still disposed by the preparation continuation.
    if (this.disposing || options.drainPreparation) await this.task;
  }
}
