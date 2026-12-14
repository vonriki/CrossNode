import * as fs from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import {checkReaderCache, compressedReader, ReaderCacheMiss, runRemoteReader} from './remote-reader-cache.ts';
import {
  agentLoadSchema,
  agentLoadResultSchema,
  loadLocalAgent,
} from '../../agent-host/src/agent-loader.ts';
import { CrossnodeError } from '../../contracts/src/index.ts';
import { readRemoteBundleText } from '../../platform/src/protected-runtime.ts';
import { nodeRuntimeHash, remoteCommand } from './nodes.ts';
import type { Nodes } from './nodes.ts';
import type { AgentProfiles } from './agent-profiles.ts';
import { seedAgentModelCatalog } from './agent-models.ts';

export { agentLoadSchema };
type LoadOptions = { timeoutMs?: number; signal?: AbortSignal };

/** Bound the complete read, including transport preparation and SSH channel queuing. */
export function loadAgent(input: unknown, nodes: Nodes, profiles?: AgentProfiles, options: LoadOptions = {}) {
  return withLoadDeadline(async (signal) => {
    const loaded = await loadAgentMetadata(input, nodes, signal);
    signal.throwIfAborted();
    if (loaded.catalog.reason !== 'MODEL_CATALOG_DEFERRED')
      await seedAgentModelCatalog(loaded.profile, loaded.catalog, nodes);
    signal.throwIfAborted();
    const existing = profiles?.findEquivalent({ ...loaded.profile, id: 'agent-load', name: 'Agent load' }) ?? null;
    return { ...loaded, existing_profile: existing };
  }, options);
}

function withLoadDeadline<T>(work: (signal: AbortSignal) => Promise<T>, options: LoadOptions): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const controller = new AbortController();
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: unknown, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', cancel);
      if (error !== undefined) { controller.abort(error); reject(error); }
      else resolve(value!);
    };
    const cancel = () => finish(new CrossnodeError('CANCELLED', 'Agent loading was cancelled.'));
    const timeout = () => finish(new CrossnodeError('AGENT_LOAD_TIMEOUT', 'Agent loading timed out. Retry loading this Agent.'));
    options.signal?.addEventListener('abort', cancel, { once: true });
    if (options.signal?.aborted) { cancel(); return; }
    const timeoutMs = options.timeoutMs ?? 25000;
    if (timeoutMs <= 0) { timeout(); return; }
    timer = setTimeout(timeout, timeoutMs);
    void Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return work(controller.signal);
    }).then(value => finish(undefined, value), error => finish(error));
  });
}

async function loadAgentMetadata(input: unknown, nodes: Nodes, signal: AbortSignal) {
  const args = agentLoadSchema.parse(input);
  if (args.profile.node_id === 'local') {
    return loadLocalAgent(args);
  }
  const node = nodes.config(args.profile.node_id);
  const binding = nodeRuntimeHash(node);
  await nodes.ensureConnected(node.id, signal);
  signal.throwIfAborted();
  const executable =
    args.profile.executable ??
    (args.profile.provider === 'codex'
      ? node.remote_codex
      : args.profile.provider === 'claude'
        ? node.remote_claude
        : args.profile.provider === 'dsh'
          ? node.remote_dsh
          : args.profile.provider === 'minimax'
            ? node.remote_minimax
            : args.profile.provider === 'zcode'
              ? node.remote_zcode
              : args.profile.provider === 'grok'
                ? node.remote_grok
                : args.profile.provider === 'hermes'
                  ? node.remote_hermes
                  : undefined);
  const payload = { ...args, profile: { ...args.profile, executable } };
  const bundle = await readRemoteBundleText(
    'crossnode-agent-loader.mjs',
    new URL('../../../dist/remote/crossnode-agent-loader.mjs', import.meta.url),
  );
  signal.throwIfAborted();
  const cache = args.profile.provider === 'dsh' && args.profile.native_config?.kind === 'dsh' &&
    !!node.remote_root && node.remote_platform !== 'windows';
  const inline = async () => {
    // Its generated createRequire banner must retain the original stdin/CWD base;
    // a data URL cannot itself be passed to createRequire.
    const executableBundle = bundle.replace('crossnodeCreateRequire(import.meta.url)',
      'crossnodeCreateRequire(process.cwd() + "/crossnode-agent-loader.mjs")');
    const compressed = await compressedReader(executableBundle);
    return `import{brotliDecompressSync}from'node:zlib';await import('data:text/javascript;base64,'+brotliDecompressSync(Buffer.from('${compressed}','base64')).toString('base64'));`;
  };
  const execute = async (source: string) => {
    signal.throwIfAborted();
    if (nodeRuntimeHash(nodes.config(node.id)) !== binding)
      throw new CrossnodeError('NODE_CONFIG_CHANGED', 'The execution node changed during metadata loading.');
    const channel = await nodes.exec(
      node.id,
      remoteCommand(node, [
        '--input-type=module',
        '-',
        '--profile-base64',
        Buffer.from(JSON.stringify(payload)).toString('base64'),
      ]),
      { signal },
    );
    // A transport can finish opening after our deadline, despite cancellation.
    // Dispose only that late channel and never send the bundle to it.
    channel.on('error', () => {});
    if (signal.aborted) {
      try { channel.close(); } catch {}
      try { channel.destroy(); } catch {}
      signal.throwIfAborted();
    }
    return new Promise<Awaited<ReturnType<typeof loadLocalAgent>>>((resolve, reject) => {
      const decoder = new StringDecoder('utf8');
      let output = '',
        bytes = 0,
        settled = false;
      const finish = (error?: string | Error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', abort);
        try { channel.close(); } catch {}
        if (error) {
          try { channel.destroy(); } catch {}
          reject(typeof error === 'string' ? new CrossnodeError(error,
            'Unable to load this Agent. Check its installation and native configuration.') : error);
          return;
        }
        try {
          const reply = JSON.parse(output);
          checkReaderCache(reply);
          resolve(agentLoadResultSchema.parse(reply));
        } catch (cause) {
          if (cause instanceof ReaderCacheMiss) { reject(cause); return; }
          reject(new CrossnodeError('AGENT_LOAD_RESPONSE_INVALID', 'The Agent returned invalid loading metadata.'));
        }
      };
      const abort = () => finish(signal.reason instanceof Error ? signal.reason : new CrossnodeError('CANCELLED', 'Agent loading was cancelled.'));
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) { abort(); return; }
      channel.on('data', (chunk: Buffer) => {
        if (settled) return;
        bytes += chunk.length;
        if (bytes > 1024 * 1024) finish('AGENT_LOAD_LIMIT');
        else output += decoder.write(chunk);
      });
      channel.stderr.resume();
      channel.on('error', () => finish('AGENT_LOAD_FAILED'));
      channel.once('close', () => {
        if (settled) return;
        output += decoder.end();
        let code: unknown;
        try {
          code = JSON.parse(output).error;
        } catch {}
        finish(typeof code === 'string' && /^[A-Z0-9_]{1,100}$/.test(code) ? code : undefined);
      });
      try { channel.end(source); } catch { finish('AGENT_LOAD_FAILED'); }
    });
  };
  return runRemoteReader(bundle,cache,signal,execute,inline);
}
