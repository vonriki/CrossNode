import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { classifyHermesRpcError, classifyHermesText } from './hermes-diagnostics.ts';
import { terminateOwned } from './owned-process.ts';

type ObjectValue = Record<string, unknown>;
const record = (value: unknown): value is ObjectValue =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const HERMES_ACP_BIN_PATTERN = /^hermes-acp(?:\.(?:exe|cmd|bat|ps1))?$/i;
const TERMINAL_SETUP_AUTH_METHOD_ID = 'hermes-setup';

/**
 * Resolve argv for launching Hermes Agent's ACP stdio server.
 * `hermes-acp` runs ACP directly; `hermes` takes the `acp` subcommand.
 */
export function hermesLaunchArgs(executable: string, executableArgs: string[] = []): string[] {
  const base = executable.trim().split(/[\\/]/).pop() ?? '';
  if (HERMES_ACP_BIN_PATTERN.test(base)) return [...executableArgs];
  return [...executableArgs, 'acp'];
}

export interface HermesAcpProbeOptions {
  executable: string;
  executableArgs?: string[];
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  openSession?: boolean;
}

export interface HermesAcpProbeResult {
  initialized: boolean;
  signedIn: boolean;
  agentVersion?: string | null;
  authMethodId?: string | null;
  authMethodName?: string | null;
  models?: ObjectValue;
  configOptions?: unknown[];
  authError?: string | null;
  protocolError?: string | null;
  enoent?: boolean;
  stderrText: string;
}

function selectRuntimeAuthMethod(authMethods: unknown): { id: string; name?: string } | null {
  if (!Array.isArray(authMethods)) return null;
  for (const item of authMethods) {
    if (!record(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const type = typeof item.type === 'string' ? item.type.trim().toLowerCase() : '';
    if (!id || id.toLowerCase() === TERMINAL_SETUP_AUTH_METHOD_ID || type === 'terminal') continue;
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : undefined;
    return { id, ...(name ? { name } : {}) };
  }
  return null;
}

/**
 * Lightweight one-shot Hermes ACP stdio probe (`initialize` -> `authenticate` -> optional `session/new`).
 * Reads advertised auth provider and model inventory without calling any LLM.
 */
export async function probeHermesAcp(options: HermesAcpProbeOptions): Promise<HermesAcpProbeResult> {
  const { executable, executableArgs = [], env, signal, openSession = false } = options;
  if (signal?.aborted) {
    return { initialized: false, signedIn: false, protocolError: 'CANCELLED', stderrText: '' };
  }
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 20_000, 3_000), 45_000);

  let tempRoot: string | undefined;
  try {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-hermes-probe-'));
    return await new Promise<HermesAcpProbeResult>((resolve) => {
      let settled = false;
      let nextId = 1;
      let stderrText = '';
      let buffer = '';
      let bytes = 0;
      const decoder = new StringDecoder('utf8');
      const pending = new Map<
        number,
        { resolve: (value: unknown) => void; reject: (err: unknown) => void }
      >();

      const child = spawn(executable, hermesLaunchArgs(executable, executableArgs), {
        cwd: tempRoot,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });

      const finish = (result: HermesAcpProbeResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        for (const entry of pending.values()) entry.reject(new Error('closed'));
        pending.clear();
        void terminateOwned(child, { gracefulMs: 1000 })
          .catch(() => undefined)
          .finally(() => resolve(result));
      };

      const onAbort = () =>
        finish({ initialized: false, signedIn: false, protocolError: 'CANCELLED', stderrText });
      signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        const classified = classifyHermesText(stderrText);
        finish({
          initialized: false,
          signedIn: false,
          authError: classified,
          protocolError: classified ?? 'ACP_PROBE_TIMEOUT',
          stderrText,
        });
      }, timeoutMs);

      const request = (method: string, params: ObjectValue) =>
        new Promise<unknown>((res, rej) => {
          const id = nextId++;
          pending.set(id, { resolve: res, reject: rej });
          try {
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
          } catch (err) {
            pending.delete(id);
            rej(err);
          }
        });

      child.stdin.on('error', () => {
        finish({
          initialized: false,
          signedIn: false,
          protocolError: 'ACP_STDIN_ERROR',
          stderrText,
        });
      });

      child.stderr.on('data', (chunk: Buffer) => {
        if (stderrText.length < 16_384) stderrText += chunk.toString('utf8');
      });

      child.on('error', (err: NodeJS.ErrnoException) => {
        finish({
          initialized: false,
          signedIn: false,
          enoent: err?.code === 'ENOENT',
          protocolError: err?.code === 'ENOENT' ? 'EXECUTABLE_NOT_FOUND' : 'SPAWN_ERROR',
          stderrText,
        });
      });

      child.on('close', () => {
        if (!settled) {
          const classified = classifyHermesText(stderrText);
          finish({
            initialized: false,
            signedIn: false,
            authError: classified,
            protocolError: classified ?? 'ACP_CLOSED_EARLY',
            stderrText,
          });
        }
      });

      const handleLine = (line: string) => {
        if (!line.trim()) return;
        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (!record(msg) || typeof msg.id !== 'number') return;
        const waiter = pending.get(msg.id);
        if (!waiter) return;
        pending.delete(msg.id);
        if (record(msg.error)) {
          waiter.reject(
            Object.assign(
              new Error(typeof msg.error.message === 'string' ? msg.error.message : 'ACP error'),
              { rpcCode: msg.error.code, data: msg.error.data },
            ),
          );
        } else {
          waiter.resolve(msg.result);
        }
      };

      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_FRAME_BYTES) {
          finish({
            initialized: false,
            signedIn: false,
            protocolError: 'ACP_FRAME_LIMIT',
            stderrText,
          });
          return;
        }
        buffer += decoder.write(chunk);
        let nl = buffer.indexOf('\n');
        while (nl >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          bytes = Buffer.byteLength(buffer);
          handleLine(line);
          nl = buffer.indexOf('\n');
        }
      });

      void (async () => {
        try {
          const init = await request('initialize', {
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            clientInfo: { name: 'crossnode', version: '0.4.0' },
          });
          if (!record(init) || init.protocolVersion !== 1) {
            finish({
              initialized: false,
              signedIn: false,
              protocolError: 'ACP_PROTOCOL_UNSUPPORTED',
              stderrText,
            });
            return;
          }
          const agentInfo = record(init.agentInfo) ? init.agentInfo : undefined;
          const agentVersion =
            typeof agentInfo?.version === 'string' && agentInfo.version.trim()
              ? agentInfo.version.trim()
              : null;

          const authMethod = selectRuntimeAuthMethod(init.authMethods);
          let signedIn = false;
          if (authMethod) {
            try {
              const authRes = await request('authenticate', { methodId: authMethod.id });
              signedIn = authRes !== null && authRes !== undefined;
            } catch (authErr) {
              const classified =
                classifyHermesRpcError(authErr) ?? classifyHermesText(stderrText);
              finish({
                initialized: true,
                signedIn: false,
                agentVersion,
                authMethodId: authMethod.id,
                authMethodName: authMethod.name ?? null,
                authError: classified ?? 'AUTHENTICATION_REQUIRED',
                stderrText,
              });
              return;
            }
          } else {
            finish({
              initialized: true,
              signedIn: false,
              agentVersion,
              authError: 'AUTHENTICATION_REQUIRED',
              stderrText,
            });
            return;
          }

          let models: ObjectValue | undefined;
          let configOptions: unknown[] | undefined;
          if (openSession && signedIn && tempRoot) {
            try {
              const created = await request('session/new', { cwd: tempRoot, mcpServers: [] });
              if (record(created)) {
                if (record(created.models)) models = created.models;
                if (Array.isArray(created.configOptions)) configOptions = created.configOptions;
              }
            } catch {
              // session/new failure during catalog probe is non-fatal; caller falls back to config.yaml
            }
          }

          finish({
            initialized: true,
            signedIn,
            agentVersion,
            authMethodId: authMethod.id,
            authMethodName: authMethod.name ?? null,
            ...(models ? { models } : {}),
            ...(configOptions ? { configOptions } : {}),
            stderrText,
          });
        } catch (err) {
          const classified = classifyHermesRpcError(err) ?? classifyHermesText(stderrText);
          finish({
            initialized: false,
            signedIn: false,
            authError: classified,
            protocolError: classified ?? 'ACP_PROBE_FAILED',
            stderrText,
          });
        }
      })();
    });
  } finally {
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
