import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import {
  agentProviderSchema,
  agentProfileSchema,
  agentProfileUpdateSchema,
  agentProfileArchiveSchema,
} from '../packages/agent-host/src/profile.ts';
import { AgentProfiles } from '../packages/coordinator/src/agent-profiles.ts';

const claude = {
  id: 'claude-us',
  name: 'US Claude Code',
  node_id: 'us-node',
  provider: 'claude',
} as const;
const codex = { ...claude, id: 'codex-local', provider: 'codex', node_id: 'local' } as const;
const dsh = {
  ...claude,
  id: 'dsh-local',
  provider: 'dsh',
  model: 'deepseek-v4-pro',
  dsh: {
    home: 'D:\\Crossnode\\isolated-dsh',
    profile: 'crossnode',
    provider: 'deepseek-official',
  },
};

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return { db, profiles: new AgentProfiles(db) };
}

test('Agent profile defaults cover existing Agent products without sharing mutable arrays', () => {
  assert.deepEqual(agentProviderSchema.options, ['claude', 'codex', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok', 'hermes']);
  const first = agentProfileSchema.parse(claude);
  assert.deepEqual(first, {
    ...claude,
    executable_args: [],
    environment_keys: [],
    web_search: 'disabled',
  });
  first.executable_args.push('/temporary/wrapper.js');
  first.environment_keys.push('ANTHROPIC_API_KEY');
  assert.deepEqual(agentProfileSchema.parse(claude).executable_args, []);
  assert.deepEqual(agentProfileSchema.parse(claude).environment_keys, []);
  assert.equal(agentProfileSchema.parse({ ...codex, web_search: 'cached' }).web_search, 'cached');
  assert.equal(agentProfileSchema.parse({ ...claude, web_search: 'live' }).web_search, 'live');
  assert.deepEqual(agentProfileSchema.parse(dsh).dsh?.patches, []);
  for (const profile of [claude, codex, dsh])
    assert.equal(
      agentProfileSchema.parse({ ...profile, reasoning_effort: 'future_effort-1' })
        .reasoning_effort,
      'future_effort-1',
      'Provider adapters, not a stale cross-provider enum, validate model effort support.',
    );
});

test('profile validation rejects secret values, unknown fields and unsupported provider options', () => {
  for (const invalid of [
    { ...claude, provider: 'openai' },
    { ...claude, name: '   ' },
    { ...claude, api_key: 'must-not-store' },
    { ...claude, environment: { ANTHROPIC_API_KEY: 'must-not-store' } },
    { ...claude, settings: { allow_shell: true } },
    { ...claude, tools: ['Bash'] },
    { ...claude, web_search: 'cached' },
    { ...codex, max_turns: 2 },
    { ...claude, max_turns: 0 },
    { ...claude, dsh: dsh.dsh },
    { ...dsh, dsh: undefined },
    { ...dsh, max_turns: 2 },
    { ...dsh, web_search: 'live' },
    { ...dsh, web_search: 'cached' },
    { ...dsh, dsh: { ...dsh.dsh, home: './relative' } },
    { ...dsh, dsh: { ...dsh.dsh, profile: 'sdk' } },
    { ...dsh, dsh: { ...dsh.dsh, provider: 'custom-provider' } },
    { ...dsh, dsh: { ...dsh.dsh, patches: ['/tmp/unsafe-tools.yaml'] } },
    { ...dsh, dsh: { ...dsh.dsh, token: 'must-not-store' } },
    { ...claude, reasoning_effort: 'high --allow-shell' },
    { ...claude, reasoning_effort: 'x'.repeat(41) },
    { ...claude, model: '--tools=Bash' },
  ])
    assert.equal(agentProfileSchema.safeParse(invalid).success, false, JSON.stringify(invalid));
});

test('executable references allow portable paths and a single JS wrapper, never arbitrary flags', () => {
  for (const executable of ['claude', 'codex.cmd', '/usr/bin/node', 'C:\\Program Files\\node.exe'])
    assert.equal(agentProfileSchema.parse({ ...claude, executable }).executable, executable);
  for (const wrapper of ['/opt/claude/cli.js', 'C:\\Agent\\cli.mjs', '\\\\server\\share\\cli.cjs'])
    assert.deepEqual(
      agentProfileSchema.parse({ ...claude, executable: 'node', executable_args: [wrapper] })
        .executable_args,
      [wrapper],
    );
  for (const invalid of [
    { executable: 'node --eval=code' },
    { executable: '--allow-shell' },
    { executable: './untrusted/claude' },
    { executable: 'node\n--allow-shell' },
    { executable_args: ['--dangerously-skip-permissions'] },
    { executable_args: ['/opt/cli.js', '--allow-shell'] },
    { executable_args: ['relative.js'] },
    { executable_args: ['/tmp/script.sh'] },
  ])
    assert.equal(agentProfileSchema.safeParse({ ...claude, ...invalid }).success, false);
});

test('environment storage permits unique node-local key references but rejects runtime override names', () => {
  const refs = ['ANTHROPIC_API_KEY', 'DEEPSEEK_API_KEY', 'HTTPS_PROXY'];
  assert.deepEqual(
    agentProfileSchema.parse({ ...claude, environment_keys: refs }).environment_keys,
    refs,
  );
  for (const keys of [
    ['API_KEY=secret'],
    ['API_KEY', 'API_KEY'],
    ['api_key', 'API_KEY'],
    ['1_API_KEY'],
    ['NODE_OPTIONS'],
    ['node_path'],
    ['LD_PRELOAD'],
    ['DYLD_INSERT_LIBRARIES'],
    ['PYTHONPATH'],
    ['PYTHONSTARTUP'],
    ['CROSSNODE_TOKEN'],
    ['DSH_HOME'],
    ['CODEX_HOME'],
    ['CLAUDE_CONFIG_DIR'],
    ['HOME'],
    ['USERPROFILE'],
    ['APPDATA'],
    ['PATH'],
    ['BASH_ENV'],
    Array.from({ length: 65 }, (_, i) => `API_KEY_${i}`),
  ])
    assert.equal(
      agentProfileSchema.safeParse({ ...claude, environment_keys: keys }).success,
      false,
    );
});

test('revision request schemas reject ID substitution, extra fields and invalid revisions', () => {
  assert.equal(
    agentProfileUpdateSchema.safeParse({ id: 'another', expected_revision: 1, profile: claude })
      .success,
    false,
  );
  for (const expected_revision of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(
      agentProfileUpdateSchema.safeParse({ id: claude.id, expected_revision, profile: claude })
        .success,
      false,
    );
    assert.equal(
      agentProfileArchiveSchema.safeParse({ id: claude.id, expected_revision }).success,
      false,
    );
  }
  assert.equal(
    agentProfileArchiveSchema.safeParse({ id: claude.id, expected_revision: 1, delete: true })
      .success,
    false,
  );
});

test('profiles create, get and list independent snapshots without persisting invalid requests', (t) => {
  const { db, profiles } = setup(t);
  assert.deepEqual(profiles.list(), []);
  const created = profiles.create(claude);
  assert.equal(created.revision, 1);
  assert.equal(created.archived_at, null);
  assert.equal(created.created_at, created.updated_at);
  assert.ok(Number.isFinite(Date.parse(created.created_at)));
  profiles.create(codex);
  profiles.create(dsh);
  assert.equal(profiles.list().length, 3);
  assert.throws(() => profiles.create(claude), { code: 'VERSION_CONFLICT' });
  assert.throws(() => profiles.get('missing'), { code: 'NOT_FOUND' });
  assert.throws(() => profiles.update('missing', 1, { ...claude, id: 'missing' }), {
    code: 'NOT_FOUND',
  });
  assert.throws(() => profiles.archive('missing', 1), { code: 'NOT_FOUND' });
  assert.throws(() => profiles.create({ ...claude, id: 'secret', api_key: 'must-not-store' }));
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM agent_profiles').get()?.count, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM agent_profile_revisions').get()?.count, 3);
  created.name = 'mutated outside store';
  created.environment_keys.push('MUTATED');
  assert.equal(profiles.get(claude.id).name, claude.name);
  assert.deepEqual(profiles.get(claude.id).environment_keys, []);
});

test('profile updates preserve history and require the exact revision, including no-op saves', (t) => {
  const { profiles } = setup(t);
  const original = profiles.create(claude);
  assert.deepEqual(profiles.update(claude.id, 1, claude), original);
  const replacement = { ...claude, provider: 'codex', node_id: 'new-node', model: 'gpt-example' };
  const next = profiles.update(claude.id, 1, replacement);
  assert.equal(next.revision, 2);
  assert.equal(next.provider, 'codex');
  assert.equal(next.node_id, 'new-node');
  assert.equal(next.created_at, original.created_at);
  assert.ok(next.updated_at >= original.updated_at);
  assert.throws(() => profiles.update(claude.id, 1, replacement), { code: 'VERSION_CONFLICT' });
  assert.throws(() => profiles.update(claude.id, 2, { ...replacement, id: 'substitute' }));
  assert.throws(() => profiles.update(claude.id, 2, { ...replacement, max_turns: 12 }));
  assert.deepEqual(profiles.get(claude.id), next);
  assert.deepEqual(profiles.history(claude.id), [next, original]);
  assert.deepEqual(profiles.history(claude.id, 1), [next]);
  assert.deepEqual(profiles.update(claude.id, 2, replacement), next);
  assert.equal(profiles.history(claude.id).length, 2);
});

test('archiving is versioned, retains evidence and forbids editing or reusing the identity', (t) => {
  const { profiles } = setup(t);
  const original = profiles.create(claude);
  const next = profiles.update(claude.id, 1, { ...claude, name: 'Updated label' });
  assert.throws(() => profiles.archive(claude.id, 1), { code: 'VERSION_CONFLICT' });
  assert.equal(profiles.get(claude.id).archived_at, null);
  const archived = profiles.archive(claude.id, 2);
  assert.equal(archived.revision, 3);
  assert.equal(archived.archived_at, archived.updated_at);
  assert.ok(archived.archived_at);
  assert.deepEqual(profiles.list(), []);
  assert.deepEqual(profiles.list(true), [archived]);
  assert.deepEqual(profiles.get(claude.id), archived);
  assert.throws(() => profiles.archive(claude.id, 2), { code: 'VERSION_CONFLICT' });
  assert.deepEqual(profiles.archive(claude.id, 3), archived);
  assert.throws(() => profiles.update(claude.id, 3, claude), { code: 'AGENT_PROFILE_ARCHIVED' });
  assert.throws(() => profiles.create(claude), { code: 'VERSION_CONFLICT' });
  assert.deepEqual(profiles.history(claude.id), [archived, next, original]);
});

test('profile writes and revision evidence are committed together or rolled back together', (t) => {
  const { db, profiles } = setup(t);
  const original = profiles.create(claude);
  db.exec(`CREATE TRIGGER fail_profile_history BEFORE INSERT ON agent_profile_revisions
    BEGIN SELECT RAISE(ABORT, 'synthetic history storage failure'); END;`);
  assert.throws(() => profiles.create(codex), /synthetic history storage failure/);
  assert.throws(() => profiles.get(codex.id), { code: 'NOT_FOUND' });
  assert.throws(
    () => profiles.update(claude.id, 1, { ...claude, name: 'Must roll back' }),
    /synthetic history storage failure/,
  );
  assert.deepEqual(profiles.get(claude.id), original);
  assert.throws(() => profiles.archive(claude.id, 1), /synthetic history storage failure/);
  assert.deepEqual(profiles.get(claude.id), original);
  assert.deepEqual(profiles.history(claude.id), [original]);
  db.exec('DROP TRIGGER fail_profile_history');
  assert.equal(
    profiles.update(claude.id, 1, { ...claude, name: 'Saved after failure' }).revision,
    2,
  );
  assert.equal(profiles.history(claude.id).length, 2);
});

test('profile configuration, immutable revisions and archives survive a real database reopen', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-agent-profiles-'));
  t.after(async () => {
    const realDirectory = await fs.realpath(directory);
    assert.equal(realDirectory, path.resolve(directory));
    assert.equal(path.dirname(realDirectory), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(realDirectory).startsWith('crossnode-agent-profiles-'));
    await fs.rm(realDirectory, { recursive: true });
  });
  const database = path.join(directory, 'profiles.sqlite');
  let db = new DatabaseSync(database);
  let profiles = new AgentProfiles(db);
  let archived;
  let active;
  try {
    profiles.create(claude);
    profiles.update(claude.id, 1, {
      ...claude,
      model: 'claude-example',
      environment_keys: ['API_KEY'],
    });
    archived = profiles.archive(claude.id, 2);
    active = profiles.create(codex);
  } finally {
    db.close();
  }
  db = new DatabaseSync(database);
  try {
    profiles = new AgentProfiles(db);
    assert.deepEqual(profiles.get(claude.id), archived);
    assert.deepEqual(profiles.list(), [active]);
    assert.equal(profiles.list(true).length, 2);
    assert.deepEqual(
      profiles.history(claude.id).map((item) => item.revision),
      [3, 2, 1],
    );
    assert.equal(profiles.history(claude.id)[2].model, undefined);
    assert.deepEqual(profiles.history(claude.id)[1].environment_keys, ['API_KEY']);
    assert.throws(() => profiles.update(claude.id, 1, claude), { code: 'VERSION_CONFLICT' });
    assert.throws(() => profiles.create(claude), { code: 'VERSION_CONFLICT' });
    assert.equal(profiles.update(codex.id, 1, { ...codex, web_search: 'live' }).revision, 2);
  } finally {
    db.close();
  }
});
