import * as fs from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { CrossnodeError } from '../../contracts/src/index.ts';
import { readRemoteBundleText } from '../../platform/src/protected-runtime.ts';
import type { ClientChannel } from 'ssh2';
import type { AgentDiscoveryOptions, AgentDiscoveryCandidate, AgentDiscoveryReport, DiscoveryEnvironment } from './agent-discovery.ts';
import { agentDiscoverySchema } from './agent-discovery.ts';
import type { Nodes } from './nodes.ts';
import { remoteCommand } from './nodes.ts';
import { discoveryFrameBytes, discoveryWireFrame, discoverySnapshot } from './agent-discovery-wire.ts';
import type { DiscoveryReportMetadata } from './agent-discovery-wire.ts';

export interface RemoteAgentDiscoveryOptions {
  signal?: AbortSignal;
  onProgress?: (report: AgentDiscoveryReport) => void;
  project_directories?: string[];
  known_locations?: DiscoveryEnvironment['known_locations'];
}
const errors: Record<string, string> = {
  CANCELLED: 'Agent discovery was cancelled.',
  AGENT_DISCOVERY_NODE_INVALID: 'Choose a registered server to discover its Agents.',
  AGENT_DISCOVERY_RUNNER_UNAVAILABLE: 'The Agent discovery component is unavailable. Update Crossnode and try again.',
  AGENT_DISCOVERY_CONNECTION_LOST: 'The server connection was interrupted. Agent discovery did not finish.',
  EXECUTION_USER_MISMATCH: 'Agent discovery used a different server account. Check the node execution user.',
  AGENT_DISCOVERY_PROTOCOL_INVALID: 'The server returned an invalid Agent discovery response.',
  AGENT_DISCOVERY_FRAME_INVALID: 'The server returned an invalid Agent discovery frame.',
  AGENT_DISCOVERY_INCOMPLETE: 'Agent discovery did not finish. The results shown may be incomplete.',
  AGENT_DISCOVERY_FAILED: 'Agent discovery could not finish on this server.',
};
const discoveryError = (code: string) => new CrossnodeError(
  Object.hasOwn(errors, code) ? code : 'AGENT_DISCOVERY_FAILED', errors[code] ?? errors.AGENT_DISCOVERY_FAILED,
);

/** Uses the node's existing SSH pool and the same execution identity as Agent launches. */
export async function discoverRemoteAgents(
  input: AgentDiscoveryOptions,
  nodes: Nodes,
  options: RemoteAgentDiscoveryOptions = {},
): Promise<AgentDiscoveryReport> {
  const request = agentDiscoverySchema.parse(input);
  if (!request.node_id || request.node_id === 'local') throw discoveryError('AGENT_DISCOVERY_NODE_INVALID');
  const node = nodes.config(request.node_id);
  const defaultProviders: AgentDiscoveryOptions['providers'] = ['claude', 'codex', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok', 'hermes'];
  const executionUser = node.execution_user ?? node.username;
  const sameUser = (user: string) => {
    if (node.remote_platform !== 'windows') return user === executionUser;
    const actual = user.toLowerCase(), expected = executionUser.toLowerCase();
    return actual === expected || (expected.includes('\\') && !actual.includes('\\') && actual === expected.split('\\').at(-1));
  };
  if (options.signal?.aborted) throw discoveryError('CANCELLED');
  try { await nodes.ensureConnected(node.id, options.signal); }
  catch (error) {
    if (options.signal?.aborted) throw discoveryError('CANCELLED');
    if (error instanceof CrossnodeError) throw error;
    throw discoveryError('AGENT_DISCOVERY_CONNECTION_LOST');
  }
  if (options.signal?.aborted) throw discoveryError('CANCELLED');
  const bundle = await readRemoteBundleText('crossnode-agent-discovery.mjs', new URL('../../../dist/remote/crossnode-agent-discovery.mjs', import.meta.url))
    .catch(() => { throw discoveryError('AGENT_DISCOVERY_RUNNER_UNAVAILABLE'); });
  const payload = { input: {...request,providers:request.providers ?? defaultProviders}, execution_user: executionUser,
    project_directories: options.project_directories ?? [], known_locations: options.known_locations ?? [] };
  const source = 'globalThis.__crossnodeDiscoveryInput=' + JSON.stringify(payload) + ';\n' + bundle;
  const command = remoteCommand(node, ['--input-type=module', '-']);

  return new Promise<AgentDiscoveryReport>((resolve, reject) => {
    let channel: ClientChannel | undefined;
    let settled = false;
    let hello = false;
    let platform: string | undefined;
    let done = false;
    let metadata: DiscoveryReportMetadata | undefined;
    let pending = '';
    const candidates = new Map<string, AgentDiscoveryCandidate>();
    const providers = new Set(request.providers ?? defaultProviders);
    const decoder = new StringDecoder('utf8');
    const owned = new AbortController();
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener('abort', abort);
      owned.abort();
      // Closing the owned channel releases the control-pool lease. Do not disconnect the node.
      if (error) {
        try { channel?.signal('TERM'); } catch {}
      }
      try { channel?.close(); } catch {}
      if (error) reject(error);
      else resolve(discoverySnapshot(metadata!, candidates));
    };
    const abort = () => finish(discoveryError('CANCELLED'));
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) { abort(); return; }
    const parseLine = (line: string) => {
      if (!line.trim()) return;
      if (Buffer.byteLength(line) > discoveryFrameBytes) throw discoveryError('AGENT_DISCOVERY_FRAME_INVALID');
      const frame = discoveryWireFrame.parse(JSON.parse(line));
      if (done) throw discoveryError('AGENT_DISCOVERY_PROTOCOL_INVALID');
      if (frame.type === 'error') throw discoveryError(frame.code);
      if (frame.type === 'hello') {
        if (hello || frame.node_id !== node.id || !sameUser(frame.execution_user) ||
            (node.remote_platform === 'windows' && frame.platform !== 'win32') ||
            !(frame.platform === 'win32' ? path.win32 : path.posix).isAbsolute(frame.home))
          throw discoveryError('EXECUTION_USER_MISMATCH');
        hello = true;
        platform = frame.platform;
        return;
      }
      if (!hello) throw discoveryError('AGENT_DISCOVERY_PROTOCOL_INVALID');
      if (frame.type === 'candidate') {
        const candidate = frame.candidate;
        if (candidate.node_id !== node.id || !providers.has(candidate.provider) || candidate.profile_draft &&
            (candidate.profile_draft.node_id !== node.id || candidate.profile_draft.provider !== candidate.provider))
          throw discoveryError('AGENT_DISCOVERY_PROTOCOL_INVALID');
        candidates.set(candidate.candidate_id, candidate as AgentDiscoveryCandidate);
      } else if (frame.type === 'snapshot') {
        if (frame.metadata.node_id !== node.id || frame.metadata.platform !== platform ||
            !sameUser(frame.metadata.execution_user) || frame.metadata.providers.some(provider => !providers.has(provider.provider)))
          throw discoveryError('AGENT_DISCOVERY_PROTOCOL_INVALID');
        metadata = { ...frame.metadata, providers: frame.metadata.providers.map(provider => ({
          ...provider, candidate_ids: [...candidates.values()].filter(candidate => candidate.provider === provider.provider)
            .map(candidate => candidate.candidate_id),
        })) } as DiscoveryReportMetadata;
        options.onProgress?.(discoverySnapshot(metadata, candidates));
      } else if (frame.type === 'done') {
        // An exhausted scan may honestly report unreadable directories. Preserve that partial
        // coverage rather than treating an ordinary filesystem permission as transport failure.
        if (!metadata || metadata.scan.phase !== 'complete')
          throw discoveryError('AGENT_DISCOVERY_INCOMPLETE');
        done = true;
      }
    };
    const consume = (text: string) => {
      pending += text;
      let newline: number;
      while (!settled && (newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        parseLine(line);
      }
      if (Buffer.byteLength(pending) > discoveryFrameBytes) throw discoveryError('AGENT_DISCOVERY_FRAME_INVALID');
    };
    void nodes.exec(node.id, command, { signal: owned.signal }).then(stream => {
      channel = stream;
      if (settled) { try { stream.close(); } catch {} return; }
      stream.on('data', (chunk: Buffer) => {
        if (settled) return;
        try { consume(decoder.write(chunk)); }
        catch (error) { finish(discoveryError((error as { code?: string }).code ?? 'AGENT_DISCOVERY_PROTOCOL_INVALID')); }
      });
      stream.stderr.resume();
      stream.once('error', () => finish(discoveryError('AGENT_DISCOVERY_CONNECTION_LOST')));
      stream.once('close', (code: number | null) => {
        if (settled) return;
        try {
          consume(decoder.end());
          if (pending.trim()) parseLine(pending);
          if (!done || code !== 0) throw discoveryError('AGENT_DISCOVERY_CONNECTION_LOST');
          finish();
        } catch (error) {
          finish(discoveryError((error as { code?: string }).code ?? 'AGENT_DISCOVERY_PROTOCOL_INVALID'));
        }
      });
      try { stream.end(source); }
      catch { finish(discoveryError('AGENT_DISCOVERY_CONNECTION_LOST')); }
    }, () => finish(discoveryError(options.signal?.aborted ? 'CANCELLED' : 'AGENT_DISCOVERY_CONNECTION_LOST')));
  });
}
