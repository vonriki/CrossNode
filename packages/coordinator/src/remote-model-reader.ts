import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import {compressedReader, readerBootstrap, missing, unavailable} from './remote-reader-cache.ts';
import type { ClientChannel } from 'ssh2';
import { emptyModelCatalog, modelCatalogSchema } from '../../agent-host/src/model-catalog.ts';
import { readRemoteBundleText } from '../../platform/src/protected-runtime.ts';
import type { CatalogProfile, ModelCatalog } from '../../agent-host/src/model-catalog.ts';
import type { Nodes } from './nodes.ts';
import { execRemoteNodeChannel, WINDOWS_LOGON_EXEC_FAILED_EXIT } from './windows-logon-exec.ts';

const logonFallback = 'CROSSNODE_WINDOWS_LOGON_FALLBACK';
type Reply = ModelCatalog | { cache_status: typeof missing | typeof unavailable | typeof logonFallback };

/** Reuses a content-addressed reader on the actual execution user's server home. */
export async function readRemoteModelCatalog(
  profile: CatalogProfile,
  nodes: Nodes,
  signal?: AbortSignal,
  options: { configOnly?: boolean } = {},
): Promise<ModelCatalog> {
  const started = performance.now();
  const deadline = started + 32000;
  const node = nodes.config(profile.node_id);
  const executable =
    profile.executable ??
    (profile.provider === 'codex'
      ? node.remote_codex
      : profile.provider === 'dsh'
        ? node.remote_dsh
        : profile.provider === 'claude'
          ? node.remote_claude
          : profile.provider === 'minimax'
            ? node.remote_minimax
            : profile.provider === 'zcode'
              ? node.remote_zcode
              : profile.provider === 'grok'
                ? node.remote_grok
                : profile.provider === 'hermes'
                  ? node.remote_hermes
                  : undefined);
  if (!executable) return emptyModelCatalog(profile.provider, 'EXECUTABLE_REQUIRED');
  const bundle = await readRemoteBundleText(
    'crossnode-agent-models.mjs',
    new URL('../../../dist/remote/crossnode-agent-models.mjs', import.meta.url),
  ).catch(() => null);
  if (!bundle || Buffer.byteLength(bundle) > 4 * 1024 * 1024)
    return emptyModelCatalog(profile.provider, 'MODEL_READER_UNAVAILABLE');
  const digest = createHash('sha256').update(bundle).digest('hex');
  const nodeArgs = [
    '--input-type=module',
    '-',
    '--profile-base64',
    Buffer.from(JSON.stringify({ ...profile, executable })).toString('base64'),
    ...(options.configOnly ? ['--config-only'] : []),
  ];
  const useLogon = profile.provider === 'antigravity' && node.remote_platform === 'windows';

  const execute = async (source: string, allowLogon = useLogon): Promise<Reply> => {
    if (signal?.aborted) return emptyModelCatalog(profile.provider, 'CANCELLED');
    const remaining = deadline - performance.now();
    if (remaining <= 0) return emptyModelCatalog(profile.provider, 'MODEL_CATALOG_TIMEOUT');
    return new Promise<Reply>((resolve) => {
      let channel: ClientChannel | undefined;
      let settled = false;
      let bytes = 0;
      let output = '';
      const owned = new AbortController();
      const decoder = new StringDecoder('utf8');
      const finish = (reply: Reply) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        owned.abort();
        channel?.close();
        resolve(reply);
      };
      const abort = () => finish(emptyModelCatalog(profile.provider, 'CANCELLED'));
      const timer = setTimeout(
        () => finish(emptyModelCatalog(profile.provider, 'MODEL_CATALOG_TIMEOUT')),
        remaining,
      );
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) {
        abort();
        return;
      }
      void execRemoteNodeChannel(nodes, node.id, nodeArgs, {
        useWindowsLogon: allowLogon,
        signal: owned.signal,
      }).then(
        ({ channel: stream, usedWindowsLogon }) => {
          channel = stream;
          if (settled) {
            stream.close();
            return;
          }
          stream.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > 1024 * 1024)
              finish(emptyModelCatalog(profile.provider, 'MODEL_CATALOG_LIMIT'));
            else output += decoder.write(chunk);
          });
          stream.stderr.resume();
          stream.once('error', () =>
            finish(emptyModelCatalog(profile.provider, 'MODEL_CATALOG_UNAVAILABLE')),
          );
          stream.once('close', (code: number | null) => {
            if (usedWindowsLogon && code === WINDOWS_LOGON_EXEC_FAILED_EXIT && !output.trim()) {
              finish({ cache_status: logonFallback });
              return;
            }
            try {
              const parsed = JSON.parse((output + decoder.end()).trim());
              if (parsed?.cache_status === missing || parsed?.cache_status === unavailable) {
                finish({ cache_status: parsed.cache_status });
                return;
              }
              const value = modelCatalogSchema.parse(parsed);
              if (value.provider !== profile.provider) throw new Error();
              finish(value);
            } catch {
              finish(emptyModelCatalog(profile.provider, 'MODEL_CATALOG_INVALID'));
            }
          });
          try {
            stream.end(source);
          } catch {
            finish(emptyModelCatalog(profile.provider, 'MODEL_CATALOG_UNAVAILABLE'));
          }
        },
        () =>
          finish(
            emptyModelCatalog(
              profile.provider,
              signal?.aborted ? 'CANCELLED' : 'MODEL_CATALOG_UNAVAILABLE',
            ),
          ),
      );
    });
  };

  let logonAllowed = useLogon;
  const run = async (source: string): Promise<Reply> => {
    const first = await execute(source, logonAllowed);
    if ('cache_status' in first && first.cache_status === logonFallback) {
      logonAllowed = false;
      return await execute(source, false);
    }
    return first;
  };
  let transport: 'cached_runner' | 'uploaded_runner' | 'stdin' = 'cached_runner';
  let result = await run(readerBootstrap(digest));
  if ('cache_status' in result && result.cache_status === missing) {
    transport = 'uploaded_runner';
    result = await run(readerBootstrap(digest, await compressedReader(bundle)));
  }
  if ('cache_status' in result) {
    transport = 'stdin';
    result = await run(bundle);
  }
  if ('cache_status' in result) return emptyModelCatalog(profile.provider, 'MODEL_CATALOG_INVALID');
  const elapsed = Math.max(0, Math.round(performance.now() - started));
  return {
    ...result,
    timings: { connection_ms: 0, runner_ms: elapsed, total_ms: elapsed, transport },
  } as ModelCatalog;
}
