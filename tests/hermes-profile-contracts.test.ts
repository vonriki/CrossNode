import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agentProfileSchema } from '../packages/agent-host/src/profile.ts';
import {
  agentControlCapabilities,
  defaultNativeControls,
  nativeControlsSchema,
  resolveNativeControls,
} from '../packages/agent-host/src/native-controls.ts';
import {
  availableHermesAccount,
  hermesAccountSchema,
  unauthenticatedHermesAccount,
} from '../packages/agent-host/src/hermes-account.ts';
import { normalizeHermesEvent } from '../packages/agent-host/src/hermes-events.ts';
import { readQuotaProfile } from '../packages/agent-host/src/quota-reader.ts';
import { runtimeConfigurationSnapshot } from '../packages/agent-host/src/runtime-config-stamp.ts';
import {
  providerCapabilities,
  resolveRemoteProviderExecutable,
} from '../packages/coordinator/src/provider-capabilities.ts';
import { DISCOVERY_PROVIDERS, discoveryAdapter } from '../packages/coordinator/src/agent-discovery-adapters.ts';
import { agentDiscoverySchema } from '../packages/coordinator/src/agent-discovery.ts';
import { projectAssistantOutput } from '../packages/coordinator/src/assistant-output.ts';
import { projectConversationOutput } from '../packages/coordinator/src/conversation-output.ts';
import { swarmProviderSchema } from '../packages/swarm/src/contracts.ts';
import { ALL_EXTENSION_PROVIDERS } from '../packages/extensions/src/contracts.ts';
import { USAGE_LIMIT_ERROR_CODES, isUsageLimitError } from '../packages/contracts/src/usage-limit.ts';

test('Hermes profile, native controls, swarm, extensions, and capabilities contracts', () => {
  const parsed = agentProfileSchema.parse({
    id: 'agent-hermes',
    name: 'Hermes Agent',
    provider: 'hermes',
    node_id: 'local',
    executable: '/usr/local/bin/hermes',
    executable_args: [],
    environment_keys: [],
    native_config: { kind: 'hermes', hermes_home: '/tmp/hermes-home' },
    web_search: 'disabled',
  });
  assert.equal(parsed.provider, 'hermes');
  assert.equal(parsed.native_config?.kind, 'hermes');

  const rejectedEnv = agentProfileSchema.safeParse({
    id: 'agent-hermes-bad-env',
    name: 'Hermes',
    provider: 'hermes',
    node_id: 'local',
    executable: '/usr/local/bin/hermes',
    environment_keys: ['HERMES_HOME'],
  });
  assert.equal(rejectedEnv.success, false);

  const rejectedWebSearch = agentProfileSchema.safeParse({
    id: 'agent-hermes-web',
    name: 'Hermes',
    provider: 'hermes',
    node_id: 'local',
    executable: '/usr/local/bin/hermes',
    web_search: 'live',
  });
  assert.equal(rejectedWebSearch.success, false);

  const controls = nativeControlsSchema.parse({
    provider: 'hermes',
    permission_mode: 'auto',
  });
  assert.equal(controls.provider, 'hermes');
  assert.equal(defaultNativeControls('hermes', 'auto').permission_mode, 'auto');
  assert.equal(resolveNativeControls('hermes', { provider: 'hermes', permission_mode: 'full_access' }).permission_mode, 'full_access');
  assert.equal(agentControlCapabilities('hermes').functions.compact.supported, true);

  assert.equal(swarmProviderSchema.parse('hermes'), 'hermes');
  assert.ok(ALL_EXTENSION_PROVIDERS.includes('hermes'));
  assert.ok(USAGE_LIMIT_ERROR_CODES.has('HERMES_RATE_LIMITED'));
  assert.equal(isUsageLimitError({ code: 'HERMES_RATE_LIMITED' }), true);

  const caps = providerCapabilities('hermes');
  assert.equal(caps.native_fork, true);
  assert.equal(caps.native_fork_scope, 'head_only');
  assert.equal(caps.native_compact, true);
  assert.equal(caps.live_inference_update, true);
  assert.equal(caps.remote_executable_field, 'remote_hermes');
  assert.equal(caps.account_probe_source, 'hermes_acp');
  assert.equal(
    resolveRemoteProviderExecutable('hermes', { remote_hermes: '/opt/hermes/bin/hermes' }),
    '/opt/hermes/bin/hermes',
  );
});

test('Hermes account schema, quota reader, discovery adapter, and ACP output projection', async () => {
  const acc = hermesAccountSchema.parse(
    availableHermesAccount({
      plan: 'openrouter',
      user_name: 'openrouter runtime credentials',
      auth_method: 'openrouter',
    }),
  );
  assert.equal(acc.source, 'hermes_acp');
  assert.equal(acc.status, 'available');
  assert.equal(acc.auth_method, 'openrouter');

  const unauth = hermesAccountSchema.parse(unauthenticatedHermesAccount());
  assert.equal(unauth.status, 'unauthenticated');

  const quota = await readQuotaProfile({
    node_id: 'local',
    provider: 'hermes',
    executable: '/usr/local/bin/hermes',
    executable_args: [],
    environment_keys: [],
    web_search: 'disabled',
  });
  assert.equal(quota.update.provider, 'hermes');
  assert.equal(quota.update.quota.reason, 'unsupported_provider');

  assert.ok(DISCOVERY_PROVIDERS.includes('hermes'));
  const adapter = discoveryAdapter('hermes');
  assert.equal(adapter.provider, 'hermes');
  const parsedDiscovery = agentDiscoverySchema.parse({
    providers: ['hermes'],
  });
  assert.deepEqual(parsedDiscovery.providers, ['hermes']);

  const sid = 'hermes-1';
  const rawStarted = {
    method: 'crossnode/hermes',
    params: { event: 'session_started', sessionId: sid },
  };
  const rawDelta = {
    method: 'session/update',
    params: {
      sessionId: sid,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done!' } },
    },
  };
  const rawFinished = {
    method: 'crossnode/hermes',
    params: { event: 'turn_finished', sessionId: sid, status: 'completed', stopReason: 'end_turn' },
  };
  const started = normalizeHermesEvent(rawStarted);
  const delta = normalizeHermesEvent(rawDelta);
  const finished = normalizeHermesEvent(rawFinished);

  let projected = projectAssistantOutput('hermes', null, { ...started, event_seq: 1, native: rawStarted });
  projected = projectAssistantOutput('hermes', projected, { ...delta, event_seq: 2, native: rawDelta });
  projected = projectAssistantOutput('hermes', projected, { ...finished, event_seq: 3, native: rawFinished });
  assert.equal(projected.messages.length, 1);
  assert.equal(projected.messages[0]?.text, 'Done!');
  assert.equal(projected.messages[0]?.status, 'complete');

  let convProjected = projectConversationOutput('hermes', null, { ...started, native: rawStarted });
  convProjected = projectConversationOutput('hermes', convProjected, { ...delta, native: rawDelta });
  assert.equal(convProjected.text, 'Done!');
});

test('Hermes runtime config stamp separates permission modes and tracks config.yaml writes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-hermes-stamp-'));
  try {
    const configFile = path.join(dir, 'config.yaml');
    const envFile = path.join(dir, '.env');
    await fs.writeFile(configFile, 'model:\n  default: qwen3\n', 'utf8');
    await fs.writeFile(envFile, 'OPENROUTER_API_KEY=test\n', 'utf8');

    const baseInput = {
      provider: 'hermes' as const,
      executable: '/usr/local/bin/hermes',
      native_controls: { permission_mode: 'default' },
      runtime: {
        web_search: 'disabled' as const,
        environment_keys: [],
        native_config: { kind: 'hermes' as const, hermes_home: dir },
      },
    };
    const snapDefault = await runtimeConfigurationSnapshot(baseInput);
    const snapFull = await runtimeConfigurationSnapshot({
      ...baseInput,
      native_controls: { permission_mode: 'full_access' },
    });
    assert.notEqual(snapDefault.stamp, snapFull.stamp);

    await fs.writeFile(configFile, 'model:\n  default: deepseek-v3\n', 'utf8');
    const snapAfterConfigWrite = await runtimeConfigurationSnapshot(baseInput);
    assert.notEqual(snapDefault.stamp, snapAfterConfigWrite.stamp);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
