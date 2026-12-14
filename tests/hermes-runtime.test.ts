import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  createHermesRuntime,
  evaluateHermesPermissionGate,
  prepareHermesRuntime,
  readHermesSessionTitle,
} from '../packages/agent-host/src/hermes-runtime.ts';
import { readHermesAccount } from '../packages/agent-host/src/hermes-account.ts';
import {
  buildHermesResidentCatalog,
  hermesModels,
  readHermesModelCatalog,
} from '../packages/agent-host/src/hermes-model-catalog.ts';
import { hermesLaunchArgs } from '../packages/agent-host/src/hermes-acp-probe.ts';
import { classifyHermesRpcError, classifyHermesText } from '../packages/agent-host/src/hermes-diagnostics.ts';
import { normalizeHermesEvent } from '../packages/agent-host/src/hermes-events.ts';
import { extractHermesUsage } from '../packages/agent-host/src/dashboard-hermes.ts';

const FAKE_HERMES_ACP_SCRIPT = `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let activeSessionId = 'hermes-sess-live-1';
let currentModelId = 'openrouter:anthropic/claude-sonnet-4';
let currentModeId = 'default';
let lastMcpServers = [];
const noAuth = process.argv.includes('--no-auth');
const noFork = process.argv.includes('--no-fork');
const badProto = process.argv.includes('--bad-proto');
const rejectModel = process.argv.includes('--reject-model');

const availableModels = [
  { modelId: 'openrouter:anthropic/claude-sonnet-4', name: 'OpenRouter · anthropic/claude-sonnet-4', description: 'Provider: OpenRouter • current' },
  { modelId: 'openrouter:deepseek/deepseek-chat-v3', name: 'OpenRouter · deepseek/deepseek-chat-v3', description: 'Provider: OpenRouter' },
  { modelId: 'custom:local:qwen3-coder', name: 'qwen3-coder', description: 'Provider: Local' },
];
const availableModes = [
  { id: 'default', name: 'Default', description: 'Ask before edits.' },
  { id: 'accept_edits', name: 'Accept Edits', description: 'Auto-allow workspace edits.' },
  { id: 'dont_ask', name: "Don't Ask", description: 'Auto-allow edits.' },
];

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let frame;
  try { frame = JSON.parse(trimmed); } catch { return; }
  const { id, method, params } = frame;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: badProto ? 99 : 1,
        agentInfo: { name: 'hermes-agent', version: '0.8.2' },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true },
          sessionCapabilities: {
            ...(noFork ? {} : { fork: {} }),
            list: {},
            resume: {},
          },
        },
        authMethods: noAuth
          ? [{ id: 'hermes-setup', name: 'Configure Hermes provider', type: 'terminal', args: ['--setup'] }]
          : [
              { id: 'openrouter', name: 'openrouter runtime credentials' },
              { id: 'hermes-setup', name: 'Configure Hermes provider', type: 'terminal', args: ['--setup'] },
            ],
      },
    });
    return;
  }

  if (method === 'authenticate') {
    send({ jsonrpc: '2.0', id, result: noAuth ? null : {} });
    return;
  }

  if (method === 'session/new') {
    lastMcpServers = params?.mcpServers ?? [];
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: activeSessionId,
        models: { currentModelId, availableModels },
        modes: { currentModeId, availableModes },
        receivedMcpServers: lastMcpServers,
        hermesHome: process.env.HERMES_HOME ?? null,
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'help', description: 'List available commands' },
            { name: 'compress', description: 'Compress conversation context' },
            { name: 'model', description: 'Switch model' },
          ],
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: activeSessionId,
        update: { sessionUpdate: 'usage_update', size: 200000, used: 4200 },
      },
    });
    return;
  }

  if (method === 'session/resume') {
    activeSessionId = params.sessionId;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: activeSessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed history' } },
      },
    });
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: activeSessionId,
        models: { currentModelId, availableModels },
        modes: { currentModeId, availableModes },
      },
    });
    return;
  }

  if (method === 'session/fork') {
    activeSessionId = 'hermes-sess-forked-2';
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: activeSessionId,
        models: { currentModelId, availableModels },
        modes: { currentModeId, availableModes },
      },
    });
    return;
  }

  if (method === 'session/set_model') {
    if (rejectModel) {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Cannot switch to model' } });
      return;
    }
    currentModelId = params.modelId;
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'session/set_mode') {
    currentModeId = params.modeId;
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'session/cancel') {
    return;
  }

  if (method === 'session/prompt') {
    const firstText = Array.isArray(params?.prompt)
      ? params.prompt.find((b) => b.type === 'text')?.text ?? ''
      : '';
    if (firstText.includes('TRIGGER_PERM:')) {
      const toolName = firstText.split('TRIGGER_PERM:')[1].trim();
      const permId = 9001;
      const permPromise = new Promise((resolve) => {
        const onLine = (l) => {
          try {
            const resp = JSON.parse(l);
            if (resp.id === permId) {
              rl.off('line', onLine);
              resolve(resp.result?.outcome);
            }
          } catch {}
        };
        rl.on('line', onLine);
      });
      send({
        jsonrpc: '2.0',
        id: permId,
        method: 'session/request_permission',
        params: {
          sessionId: activeSessionId,
          toolCall: { toolCallId: 'perm-1', title: toolName, name: toolName, rawInput: { tool_name: toolName } },
          options: [
            { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'allow_session', kind: 'allow_always', name: 'Allow for session' },
            { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
          ],
        },
      });
      const outcome = await permPromise;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'PERM_RESULT:' + JSON.stringify(outcome) },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 120, outputTokens: 24, totalTokens: 144, cachedReadTokens: 20 },
        },
      });
      return;
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: activeSessionId,
        update: { sessionUpdate: 'session_info_update', title: 'Hermes Task Title' },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: activeSessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'echo:' + firstText + '|model:' + currentModelId + '|mode:' + currentModeId },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      id,
      result: {
        stopReason: 'end_turn',
        usage: { inputTokens: 500, outputTokens: 80, totalTokens: 580, thoughtTokens: 15, cachedReadTokens: 100 },
      },
    });
    return;
  }
});
`;

async function withFakeHermes(fn: (ctx: { dir: string; script: string; hermesHome: string }) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-hermes-test-'));
  const script = path.join(dir, 'hermes-acp.mjs');
  const hermesHome = path.join(dir, '.hermes');
  await fs.mkdir(hermesHome, { recursive: true });
  await fs.writeFile(script, FAKE_HERMES_ACP_SCRIPT, 'utf8');
  try {
    await fn({ dir, script, hermesHome });
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

test('hermesLaunchArgs uses direct argv for hermes-acp and appends acp for hermes', () => {
  assert.deepEqual(hermesLaunchArgs('/usr/local/bin/hermes'), ['acp']);
  assert.deepEqual(hermesLaunchArgs('hermes.exe', ['--flag']), ['--flag', 'acp']);
  assert.deepEqual(hermesLaunchArgs('/usr/local/bin/hermes-acp'), []);
  assert.deepEqual(hermesLaunchArgs('C:\\bin\\hermes-acp.exe', ['--flag']), ['--flag']);
});

test('Hermes diagnostics, events, usage, and model catalog parsers work cleanly', () => {
  assert.equal(classifyHermesText('HTTP 429 Too Many Requests'), 'HERMES_RATE_LIMITED');
  assert.equal(classifyHermesText('Run hermes setup to configure credentials'), 'AUTHENTICATION_REQUIRED');
  assert.equal(classifyHermesText('ECONNREFUSED 127.0.0.1'), 'NETWORK_UNREACHABLE');
  assert.equal(classifyHermesText('Invalid config.yaml entry'), 'CONFIGURATION_ERROR');
  assert.equal(classifyHermesRpcError({ rpcCode: -32000, message: 'auth' }), 'AUTHENTICATION_REQUIRED');
  assert.equal(classifyHermesRpcError({ rpcCode: -32602, message: 'bad model' }), 'CONFIGURATION_ERROR');

  assert.deepEqual(
    normalizeHermesEvent({
      method: 'session/update',
      params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } },
    }),
    { kind: 'message.delta', text: 'hi' },
  );
  assert.deepEqual(
    normalizeHermesEvent({
      method: 'crossnode/hermes',
      params: { event: 'session_started', sessionId: 's1' },
    }),
    { kind: 'session.started', native_session_id: 's1' },
  );

  const usage = extractHermesUsage({
    usage: { inputTokens: 500, outputTokens: 80, totalTokens: 580, thoughtTokens: 15, cachedReadTokens: 100 },
  });
  assert.equal(usage?.input_tokens, 400);
  assert.equal(usage?.cache_read_tokens, 100);
  assert.equal(usage?.output_tokens, 80);
  assert.equal(usage?.reasoning_tokens, 15);

  const catalog = hermesModels(undefined, {
    currentModelId: 'openrouter:deepseek/deepseek-chat-v3',
    availableModels: [
      { modelId: 'openrouter:anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
      { modelId: 'openrouter:deepseek/deepseek-chat-v3', name: 'DeepSeek V3' },
    ],
  });
  assert.equal(catalog.provider, 'hermes');
  assert.equal(catalog.current_model, 'openrouter:deepseek/deepseek-chat-v3');
  assert.equal(catalog.models.length, 2);
  assert.equal(catalog.models[1]?.is_default, true);
});

test('Hermes permission gate enforces bridge allow, read_only, swarm, subagent off, and full_access', () => {
  assert.deepEqual(
    evaluateHermesPermissionGate({ toolName: 'mcp_crossnode_files_read', isBridge: true, activePermission: 'read_only' }),
    { action: 'allow', reason: 'CROSSNODE_BRIDGE' },
  );
  assert.equal(
    evaluateHermesPermissionGate({ toolName: 'terminal', isBridge: false, activePermission: 'read_only' }).action,
    'deny',
  );
  assert.equal(
    evaluateHermesPermissionGate({
      toolName: 'delegate_task',
      isBridge: false,
      activePermission: 'full_access',
      subagentPolicy: 'off',
    }).action,
    'deny',
  );
  assert.equal(
    evaluateHermesPermissionGate({
      toolName: 'cronjob',
      isBridge: false,
      activePermission: 'full_access',
      swarm: { role: 'worker', depth: 1, unattended: true, worktree_jailed_writes: false },
    }).action,
    'deny',
  );
  assert.deepEqual(
    evaluateHermesPermissionGate({ toolName: 'write_file', isBridge: false, activePermission: 'full_access' }),
    { action: 'allow', reason: 'FULL_ACCESS' },
  );
  assert.deepEqual(
    evaluateHermesPermissionGate({ toolName: 'write_file', isBridge: false, activePermission: 'default' }),
    { action: 'delegate' },
  );
});

test('Hermes ACP runtime lifecycle: prompt, live model switch, compact, fork, resume, prewarm, and permission gate', async () => {
  await withFakeHermes(async ({ dir, script, hermesHome }) => {
    const mcpConfigPath = path.join(dir, 'mcp.json');
    await fs.writeFile(
      mcpConfigPath,
      JSON.stringify({
        mcpServers: {
          crossnode: { command: 'node', args: ['bridge.mjs'], env: { TOKEN: 'x' } },
        },
      }),
      'utf8',
    );

    const dashboardUpdates: unknown[] = [];
    const titles: Array<{ sessionId: string; title: string }> = [];
    const runtime = await createHermesRuntime({
      executable: process.execPath,
      executableArgs: [script],
      cwd: dir,
      mcpConfig: mcpConfigPath,
      nativeConfig: { kind: 'hermes', hermes_home: hermesHome },
      nativeControls: { provider: 'hermes', permission_mode: 'auto' },
      model: 'openrouter:deepseek/deepseek-chat-v3',
      dashboard: (u) => dashboardUpdates.push(u),
      onSessionInfo: (info) => titles.push(info),
    });

    try {
      assert.equal(runtime.alive, true);
      assert.equal(runtime.sessionId, 'hermes-sess-live-1');
      assert.equal((runtime.nativeSession as { hermesHome?: string }).hermesHome, hermesHome);
      const residentCatalog = buildHermesResidentCatalog(runtime.nativeSession);
      assert.equal(residentCatalog?.current_model, 'openrouter:deepseek/deepseek-chat-v3');

      // Run a normal prompt
      const events: unknown[] = [];
      let submitted = false;
      const res = await runtime.prompt({
        prompt: 'hello hermes',
        signal: new AbortController().signal,
        onSubmissionStarted: () => {
          submitted = true;
        },
        emit: (e) => events.push(e),
      });
      assert.equal(submitted, true);
      assert.equal(res.status, 'completed');
      assert.equal(res.reusable, true);
      assert.equal(titles[0]?.title, 'Hermes Task Title');
      assert.ok(dashboardUpdates.length >= 2);
      const joinedText = events
        .map((e) => (e as { params?: { update?: { content?: { text?: string } } } })?.params?.update?.content?.text ?? '')
        .join('');
      assert.match(joinedText, /echo:hello hermes\|model:openrouter:deepseek\/deepseek-chat-v3\|mode:accept_edits/);

      // Live model switch via configureTurn
      const switched = await runtime.configureTurn(
        { model: 'custom:local:qwen3-coder' },
        new AbortController().signal,
      );
      assert.equal(switched, true);

      // Permission gate: Crossnode bridge tool allowed even in read_only, native tool denied in read_only
      const permEvents: unknown[] = [];
      await runtime.prompt({
        prompt: 'TRIGGER_PERM:mcp_crossnode_files_read',
        nativeControls: { provider: 'hermes', permission_mode: 'read_only' },
        signal: new AbortController().signal,
        emit: (e) => permEvents.push(e),
      });
      const permText = permEvents
        .map((e) => (e as { params?: { update?: { content?: { text?: string } } } })?.params?.update?.content?.text ?? '')
        .join('');
      assert.match(permText, /"optionId":"allow_once"/);

      const deniedEvents: unknown[] = [];
      await runtime.prompt({
        prompt: 'TRIGGER_PERM:terminal',
        nativeControls: { provider: 'hermes', permission_mode: 'read_only' },
        signal: new AbortController().signal,
        emit: (e) => deniedEvents.push(e),
      });
      const deniedText = deniedEvents
        .map((e) => (e as { params?: { update?: { content?: { text?: string } } } })?.params?.update?.content?.text ?? '')
        .join('');
      assert.match(deniedText, /"optionId":"deny"/);

      // Compaction (/compress)
      const compactRes = await runtime.control({
        action: 'compact',
        signal: new AbortController().signal,
        emit: () => {},
      });
      assert.equal(compactRes.status, 'completed');
    } finally {
      await runtime.close();
    }

    // Resume + replay tagging
    const replayEvents: Array<{ crossnode?: { replay?: boolean } }> = [];
    const resumed = await createHermesRuntime({
      executable: process.execPath,
      executableArgs: [script],
      cwd: dir,
      resume: 'hermes-sess-live-1',
      nativeConfig: { kind: 'hermes', hermes_home: hermesHome },
      emit: (e) => replayEvents.push(e as { crossnode?: { replay?: boolean } }),
    });
    assert.equal(resumed.sessionId, 'hermes-sess-live-1');
    assert.ok(replayEvents.some((e) => e.crossnode?.replay === true));
    await resumed.close();

    // Fork (head-only)
    const forked = await createHermesRuntime({
      executable: process.execPath,
      executableArgs: [script],
      cwd: dir,
      fork: { source_native_session_id: 'hermes-sess-live-1', boundary: 'after' },
      nativeConfig: { kind: 'hermes', hermes_home: hermesHome },
    });
    assert.equal(forked.sessionId, 'hermes-sess-forked-2');
    await forked.close();

    // Prewarm handoff
    const prepared = await prepareHermesRuntime({
      executable: process.execPath,
      executableArgs: [script],
      cwd: dir,
      nativeConfig: { kind: 'hermes', hermes_home: hermesHome },
    });
    assert.equal(prepared.alive, true);
    const activated = await prepared.activateSession({
      executable: process.execPath,
      executableArgs: [script],
      cwd: dir,
      nativeConfig: { kind: 'hermes', hermes_home: hermesHome },
    });
    assert.equal(activated.sessionId, 'hermes-sess-live-1');
    await activated.close();
  });
});

test('Hermes account probe, model catalog (live + config.yaml fallback), and state.db title reader', async () => {
  await withFakeHermes(async ({ script, hermesHome }) => {
    await fs.writeFile(
      path.join(hermesHome, 'config.yaml'),
      [
        'model:',
        '  default: deepseek/deepseek-chat-v3',
        '  provider: openrouter',
        'providers:',
        '  worldrouter:',
        '    name: WorldRouter',
        '    model: qwen3-coder',
      ].join('\n'),
      'utf8',
    );

    // Live ACP account probe
    const acct = await readHermesAccount({
      provider: 'hermes',
      executable: process.execPath,
      executable_args: [script],
      nativeConfig: { kind: 'hermes', hermes_home: hermesHome },
    });
    assert.equal(acct.source, 'hermes_acp');
    assert.equal(acct.status, 'available');
    assert.equal(acct.signed_in, true);
    assert.equal(acct.auth_method, 'openrouter');

    // Unauthenticated ACP probe
    const unauth = await readHermesAccount({
      provider: 'hermes',
      executable: process.execPath,
      executable_args: [script, '--no-auth'],
      nativeConfig: { kind: 'hermes', hermes_home: hermesHome },
    });
    assert.equal(unauth.status, 'unauthenticated');
    assert.equal(unauth.signed_in, false);

    // Live ACP model catalog
    const liveCatalog = await readHermesModelCatalog({
      node_id: 'local',
      provider: 'hermes',
      executable: process.execPath,
      executable_args: [script],
      environment_keys: [],
      web_search: 'disabled',
      native_config: { kind: 'hermes', hermes_home: hermesHome },
    });
    assert.equal(liveCatalog.source, 'agent');
    assert.equal(liveCatalog.models.length, 3);
    assert.equal(liveCatalog.current_model, 'openrouter:anthropic/claude-sonnet-4');

    // Config.yaml fallback when ACP is unauthenticated
    const fallbackCatalog = await readHermesModelCatalog({
      node_id: 'local',
      provider: 'hermes',
      executable: process.execPath,
      executable_args: [script, '--no-auth'],
      environment_keys: [],
      web_search: 'disabled',
      native_config: { kind: 'hermes', hermes_home: hermesHome },
    });
    assert.equal(fallbackCatalog.source, 'native_configuration');
    assert.ok(fallbackCatalog.models.some((m) => m.id === 'openrouter:deepseek/deepseek-chat-v3'));
    assert.ok(fallbackCatalog.models.some((m) => m.id === 'custom:worldrouter:qwen3-coder'));

    // Read-only SQLite state.db title lookup
    const db = new DatabaseSync(path.join(hermesHome, 'state.db'));
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT)');
    db.prepare('INSERT INTO sessions (id, title) VALUES (?, ?)').run('hermes-db-1', 'Persisted Hermes Title');
    db.close();

    const title = await readHermesSessionTitle('hermes-db-1', undefined, {
      kind: 'hermes',
      hermes_home: hermesHome,
    });
    assert.deepEqual(title, { value: 'Persisted Hermes Title', source: 'provider' });
  });
});
