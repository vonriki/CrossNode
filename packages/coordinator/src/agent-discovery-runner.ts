import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { z } from 'zod';
import { agentDiscoverySchema, discoverLocalAgents } from './agent-discovery.ts';
import type { AgentDiscoveryReport } from './agent-discovery.ts';
import { discoveryFrameBytes } from './agent-discovery-wire.ts';

// Input travels with the reviewed source on stdin; directories never become shell syntax.
const bootstrap = globalThis as typeof globalThis & { __crossnodeDiscoveryInput?: unknown };
const raw = bootstrap.__crossnodeDiscoveryInput;
delete bootstrap.__crossnodeDiscoveryInput;
const absolutePath = z.string().refine(value => path.isAbsolute(value) && !/[\x00-\x1f]/.test(value));
const payloadSchema = z.object({
  input: agentDiscoverySchema,
  execution_user: z.string().min(1),
  project_directories: z.array(absolutePath).default([]),
  known_locations: z.array(z.object({
    provider: z.enum(['claude', 'codex', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok', 'hermes']), executable: absolutePath,
    executable_args: z.array(z.string()).optional(),
  })).default([]),
});
const errorCode = (code: string) => Object.assign(new Error(code), { code });
async function write(frame: unknown) {
  const line = JSON.stringify(frame) + '\n';
  if (Buffer.byteLength(line) > discoveryFrameBytes) throw errorCode('AGENT_DISCOVERY_FRAME_INVALID');
  if (!process.stdout.write(line)) await once(process.stdout, 'drain');
}

try {
  const payload = payloadSchema.parse(raw);
  const user = os.userInfo();
  const expectedUser = payload.execution_user.toLowerCase();
  const actualUser = user.username.toLowerCase();
  if (process.platform === 'win32'
    ? actualUser !== expectedUser && !(expectedUser.includes('\\') && !actualUser.includes('\\') && actualUser === expectedUser.split('\\').at(-1))
    : user.username !== payload.execution_user) throw errorCode('EXECUTION_USER_MISMATCH');
  if (!payload.input.node_id || payload.input.node_id === 'local') throw errorCode('AGENT_DISCOVERY_NODE_INVALID');
  await write({ type: 'hello', protocol: 1, node_id: payload.input.node_id,
    execution_user: user.username, home: user.homedir, platform: process.platform });

  const sent = new Map<string, string>();
  let latest: AgentDiscoveryReport | undefined;
  let flushing: Promise<void> | undefined;
  let outputError: unknown;
  const flush = async () => {
    while (latest) {
      const current = latest;
      latest = undefined;
      // Only new or changed installations cross SSH. Coalesce progress while stdout is busy.
      for (const candidate of current.candidates) {
        const encoded = JSON.stringify(candidate);
        if (sent.get(candidate.candidate_id) === encoded) continue;
        await write({ type: 'candidate', candidate });
        sent.set(candidate.candidate_id, encoded);
      }
      const { candidates: _candidates, ...metadata } = current;
      // The receiver already owns the candidate index; avoid resending growing ID lists.
      const providers = metadata.providers.map(({ candidate_ids: _ids, ...provider }) => provider);
      await write({ type: 'snapshot', metadata: { ...metadata, providers, execution_user: user.username } });
    }
  };
  const onProgress = (report: AgentDiscoveryReport) => {
    latest = report;
    if (!flushing) {
      flushing = flush().catch(error => { outputError = error; }).finally(() => { flushing = undefined; });
    }
  };
  const report = await discoverLocalAgents(payload.input, {
    node_id: payload.input.node_id, execution_user: user.username, home: user.homedir,
    environment: { ...process.env, HOME: user.homedir, USERPROFILE: user.homedir },
    node_executable: process.execPath,
    project_directories: payload.project_directories, known_locations: payload.known_locations,
    onProgress,
  });
  // A previous coalesced write may be completing as the final report becomes ready.
  if (flushing) await flushing;
  latest = report;
  await flush();
  if (outputError) throw outputError;
  await write({ type: 'done' });
} catch (error) {
  const code = (error as { code?: unknown })?.code;
  await write({ type: 'error', code: typeof code === 'string' && /^[A-Z0-9_]{1,100}$/.test(code)
    ? code : 'AGENT_DISCOVERY_FAILED' }).catch(() => {});
  process.exitCode = 1;
}
