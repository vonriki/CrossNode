import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  agentDiscoverySchema,
  discoverLocalAgents,
  resolveAgentLocation,
} from '../packages/coordinator/src/agent-discovery.ts';
import { discoverySeeds } from '../packages/coordinator/src/agent-discovery-sources.ts';
import { DSH_DESKTOP_GUI, DSH_DESKTOP_LAUNCHER } from '../packages/agent-host/src/dsh-desktop.ts';
import { agentProfileSchema } from '../packages/agent-host/src/profile.ts';

async function setup(t: TestContext) {
  const tmp = await fs.realpath(os.tmpdir());
  const directory = await fs.mkdtemp(path.join(tmp, 'crossnode-agent-discovery-'));
  const bin = path.join(directory, 'bin');
  await fs.mkdir(bin);
  const node = path.join(directory, 'node.exe');
  await fs.writeFile(node, 'MZsynthetic-node-not-executed');
  t.after(async () => {
    assert.equal(await fs.realpath(directory), path.resolve(directory));
    assert.equal(path.dirname(directory), tmp);
    assert.ok(path.basename(directory).startsWith('crossnode-agent-discovery-'));
    await fs.rm(directory, { recursive: true });
  });
  const context = {
    platform: 'win32' as const,
    environment: { PATH: bin },
    home: directory,
    node_executable: node,
    include_default_directories: false,
  };
  const discover = (options: Parameters<typeof discoverLocalAgents>[0] = {}) =>
    discoverLocalAgents(options, context);
  async function packageScript(name: string, command: string, entry: string) {
    const root = path.join(bin, 'node_modules', ...name.split('/'));
    const script = path.join(root, entry);
    await fs.mkdir(path.dirname(script), { recursive: true });
    await fs.writeFile(script, 'throw new Error("Discovery must not execute an entry script");');
    await fs.writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name, bin: { [command]: entry } }),
    );
    return script;
  }
  return { directory, bin, node, context, discover, packageScript };
}

test('Local Agent discovery finds native files and npm shims without executing or importing authentication', async (t) => {
  const f = await setup(t);
  await fs.writeFile(path.join(f.bin, 'claude.exe'), 'MZsynthetic-claude');
  const entry = await f.packageScript('@openai/codex', 'codex', 'bin/codex.js');
  await fs.writeFile(
    path.join(f.bin, 'codex.cmd'),
    '@echo off\r\n"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
  );
  await fs.writeFile(
    path.join(f.bin, 'codex.ps1'),
    '& "$basedir/node_modules/@openai/codex/bin/codex.js" $args\n',
  );
  const report = await f.discover();
  assert.equal(report.execution_performed, false);
  assert.equal(report.model_called, false);
  assert.equal(report.automatic_registration, false);
  assert.equal(report.configuration_imported, false);
  assert.equal(report.candidates.length, 2);
  const native = report.candidates.find((c) => c.provider === 'claude')!;
  assert.equal(native.supported, true);
  assert.equal(native.confidence, 'filename');
  const codex = report.candidates.find((c) => c.provider === 'codex')!;
  assert.equal(codex.confidence, 'package_metadata');
  assert.equal(codex.adoptable, true);
  assert.equal(codex.executable, await fs.realpath(f.node));
  assert.deepEqual(codex.executable_args, [await fs.realpath(entry)]);
  assert.equal(
    codex.detected_paths.length,
    3,
    'CMD, PowerShell and package-metadata entries deduplicate by installation',
  );
  for (const candidate of report.candidates) {
    assert.equal(candidate.version_checked, false);
    assert.equal(candidate.version, null);
    assert.equal(candidate.authentication_checked, false);
    assert.equal(
      agentProfileSchema.safeParse({ ...candidate.profile_draft, id: candidate.candidate_id })
        .success,
      true,
    );
  }
  assert.deepEqual(
    report.providers.map((p) => [p.provider, p.found, p.manual_input_required]),
    [
      ['claude', true, false],
      ['codex', true, false],
      ['dsh', false, true],
      ['antigravity', false, true],
      ['minimax', false, true],
      ['zcode', false, true],
      ['grok', false, true],
      ['hermes', false, true],
    ],
  );
});

test('Unrecognized wrappers, absent paths and missing Node require explicit manual input', async (t) => {
  const f = await setup(t);
  const marker = path.join(f.directory, 'never-created.txt');
  await fs.writeFile(
    path.join(f.bin, 'claude.cmd'),
    '@echo private-wrapper-content > "' + marker + '"',
  );
  const report = await f.discover();
  const provider = report.providers.find((p) => p.provider === 'claude')!;
  assert.equal(provider.found, false);
  assert.equal(provider.manual_input_required, true);
  assert.equal(provider.manual_reason, 'UNSUPPORTED_DISCOVERED_WRAPPER');
  assert.equal(report.candidates[0].executable, null);
  assert.equal(report.candidates[0].profile_draft, null);
  assert.equal(
    await fs.access(marker).then(
      () => true,
      () => false,
    ),
    false,
  );
  assert.doesNotMatch(JSON.stringify(report), /private-wrapper-content/);
  await f.packageScript('@openai/codex', 'codex', 'bin/codex.js');
  await fs.writeFile(
    path.join(f.bin, 'codex.cmd'),
    '"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js"',
  );
  const noNode = await discoverLocalAgents(
    {},
    { ...f.context, node_executable: path.join(f.directory, 'missing-node.exe') },
  );
  const codex = noNode.candidates.find((c) => c.provider === 'codex')!;
  assert.equal(codex.reason, 'NODE_RUNTIME_UNAVAILABLE');
  assert.equal(codex.supported, false);
  assert.equal(noNode.providers.find((p) => p.provider === 'codex')!.manual_input_required, true);
  const missing = await discoverLocalAgents(
    {},
    { ...f.context, environment: { PATH: path.join(f.directory, 'missing') } },
  );
  assert.equal(missing.candidates.length, 0);
  assert.ok(missing.providers.every((p) => p.manual_input_required));
});

test('macOS discovery uses the DeepSeek Harness app’s bundled command without executing it', async (t) => {
  if (process.platform === 'win32') return t.skip('requires POSIX command modes and symlinks');
  const f = await setup(t);
  const app = path.join(f.directory, 'Applications', 'DeepSeek Harness.app');
  const launcher = path.join(app, DSH_DESKTOP_LAUNCHER);
  const electron = path.join(app, DSH_DESKTOP_GUI);
  const archive = path.join(app, 'Contents', 'Resources', 'app.asar');
  const plist = path.join(app, 'Contents', 'Info.plist');
  await fs.mkdir(path.dirname(launcher), { recursive: true });
  await fs.mkdir(path.dirname(electron));
  await fs.writeFile(archive, 'synthetic archive');
  await fs.writeFile(electron, 'synthetic Electron', { mode: 0o755 });
  await fs.writeFile(
    plist,
    '<dict><key>CFBundleIdentifier</key><string>com.deepseek.dsh</string>' +
      '<key>CFBundleShortVersionString</key><string>0.2.2-rc.5</string></dict>',
  );
  const marker = path.join(f.directory, 'launcher-ran');
  await fs.writeFile(
    launcher,
    [
      '#!/bin/sh',
      `touch '${marker}'`,
      'export ELECTRON_RUN_AS_NODE="1"',
      '  exec "$resources/../MacOS/DeepSeek Harness" --expose-internals --no-warnings "$resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js" "$@"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  await fs.symlink(launcher, path.join(f.bin, 'dsh'));

  const seeds = discoverySeeds({
    platform: 'darwin',
    environment: {},
    home: f.directory,
    defaults: true,
    expanded: false,
    additional: [],
    projects: [],
    providers: new Set(['dsh']),
  });
  assert.ok(seeds.some((seed) => seed.directory === app && seed.source === 'known_location'));
  const report = await discoverLocalAgents(
    { providers: ['dsh'], additional_directories: [app] },
    {
      ...f.context,
      platform: 'darwin',
      node_executable: undefined,
    },
  );
  assert.equal(report.execution_performed, false);
  assert.equal(report.candidates.length, 1);
  const candidate = report.candidates[0]!;
  assert.equal(candidate.installation_root, await fs.realpath(app));
  assert.equal(candidate.profile_draft?.executable, await fs.realpath(launcher));
  assert.deepEqual(candidate.profile_draft?.executable_args, []);
  assert.equal(candidate.version, '0.2.2-rc.5');
  assert.equal(candidate.version_checked, false);
  await assert.rejects(fs.access(marker), { code: 'ENOENT' });
  if (process.platform === 'darwin') {
    for (const location of [app, electron, launcher]) {
      assert.deepEqual(await resolveAgentLocation('dsh', location), {
        executable: await fs.realpath(launcher),
        executable_args: [],
      });
    }
  }
});

test('Package names and declared bins are checked while DSH discovery does not invent required configuration', async (t) => {
  const f = await setup(t);
  await f.packageScript('@unrelated/fake-agent', 'codex', 'bin/codex.js');
  await fs.writeFile(
    path.join(f.bin, 'codex.cmd'),
    '"%dp0%\\node_modules\\@unrelated\\fake-agent\\bin\\codex.js"',
  );
  await f.packageScript('deepseek-harness', 'dsh', 'apps/cli/lib/bin.js');
  await fs.writeFile(
    path.join(f.bin, 'dsh.cmd'),
    '"%dp0%\\node_modules\\deepseek-harness\\apps\\cli\\lib\\bin.js"',
  );
  const report = await f.discover();
  const codex = report.candidates.find((c) => c.provider === 'codex')!;
  assert.equal(codex.supported, false);
  const dsh = report.candidates.find((c) => c.provider === 'dsh')!;
  assert.equal(dsh.supported, true);
  assert.equal(dsh.adoptable, false);
  assert.equal(dsh.reason, 'DSH_CONFIGURATION_REQUIRED');
  assert.deepEqual(dsh.requires_configuration, [
    'model',
    'dsh.home',
    'dsh.profile',
    'dsh.provider',
  ]);
  const provider = report.providers.find((p) => p.provider === 'dsh')!;
  assert.equal(provider.found, true);
  assert.equal(provider.manual_input_required, false);
  assert.equal(provider.configuration_required, true);
  assert.equal(
    agentProfileSchema.safeParse({ ...dsh.profile_draft, id: dsh.candidate_id }).success,
    false,
  );
  const complete = {
    ...dsh.profile_draft,
    id: dsh.candidate_id,
    model: 'deepseek-chat',
    dsh: {
      home: path.join(f.directory, 'isolated-home'),
      profile: 'crossnode',
      provider: 'deepseek-official',
    },
  };
  assert.equal(agentProfileSchema.safeParse(complete).success, true);
});

test('Filesystem aliases deduplicate and large PATH inputs are not truncated or resolved relative to cwd', async (t) => {
  const f = await setup(t);
  await fs.writeFile(path.join(f.bin, 'codex.exe'), 'MZsynthetic-codex');
  const alias = path.join(f.directory, 'alias');
  await fs.symlink(f.bin, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const report = await f.discover({ additional_directories: [alias, f.bin], providers: ['codex'] });
  assert.equal(report.candidates.length, 1);
  assert.equal(report.providers.length, 1);
  assert.equal(report.candidates[0].detected_paths.length, 2);
  assert.ok(report.candidates[0].sources.includes('additional_directory'));
  assert.ok(report.candidates[0].sources.includes('path'));
  const entries = Array.from({ length: 150 }, (_, i) => path.join(f.directory, 'missing-' + i));
  const bounded = await discoverLocalAgents(
    {},
    { ...f.context, environment: { PATH: '.;relative;;' + entries.join(';') } },
  );
  assert.equal(bounded.scan.truncated, false);
  assert.equal(bounded.scan.directory_limit, null);
  assert.equal(bounded.scan.complete, true);
  assert.equal(bounded.scan.ignored_relative_directories, 2);
  await assert.rejects(f.discover({ additional_directories: ['relative'] }));
  assert.ok(
    agentDiscoverySchema.safeParse({ additional_directories: ['\\\\installation-server\\share'] })
      .success,
  );
  assert.ok(
    agentDiscoverySchema.safeParse({ additional_directories: ['/opt/custom-agent'] }).success,
  );
  assert.equal(
    (await f.discover({ additional_directories: Array(17).fill(f.bin) })).scan.complete,
    true,
  );
  await assert.rejects(f.discover({ providers: [] }));
});

async function installPackage(
  directory: string,
  name: string,
  command: string,
  version = '1.2.3',
  built = true,
) {
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(
    path.join(directory, 'package.json'),
    JSON.stringify({ name, version, bin: { [command]: 'output/entry.js' } }),
  );
  if (built) {
    await fs.mkdir(path.join(directory, 'output'), { recursive: true });
    await fs.writeFile(
      path.join(directory, 'output', 'entry.js'),
      'throw new Error("Entry must never execute during discovery");',
    );
  }
  return path.join(directory, 'output', 'entry.js');
}

test('Directory resolver refuses ambiguous child installations and accepts a single installation', async (t) => {
  const f = await setup(t);
  const root = path.join(f.directory, 'installation-collection');
  const firstEntry = await installPackage(path.join(root, 'first'), '@deepseek-ai/dsh', 'dsh');
  assert.deepEqual(await resolveAgentLocation('dsh', root), {
    executable: await fs.realpath(process.execPath),
    executable_args: [firstEntry],
  });
  await installPackage(path.join(root, 'second'), '@deepseek-ai/dsh', 'dsh');
  assert.equal(await resolveAgentLocation('dsh', root), null);
});

test('Directory resolver prefers its declared installation over other supported child installations', async (t) => {
  const f = await setup(t);
  const root = path.join(f.directory, 'declared-installation');
  const selectedEntry = await installPackage(root, '@deepseek-ai/dsh', 'dsh', '2.0.0');
  await installPackage(path.join(root, 'other'), '@deepseek-ai/dsh', 'dsh', '3.0.0');
  const report = await f.discover({ providers: ['dsh'], additional_directories: [root] });
  assert.equal(report.candidates.filter((candidate) => candidate.supported).length, 2);
  assert.deepEqual(await resolveAgentLocation('dsh', root), {
    executable: await fs.realpath(process.execPath),
    executable_args: [selectedEntry],
  });
});

test('Directory resolver does not infer uniqueness when child metadata could not be inspected', async (t) => {
  const f = await setup(t);
  const root = path.join(f.directory, 'incomplete-collection');
  await installPackage(path.join(root, 'available'), '@deepseek-ai/dsh', 'dsh');
  await fs.mkdir(path.join(root, 'unreadable-metadata'));
  await fs.writeFile(path.join(root, 'unreadable-metadata', 'package.json'), 'not valid JSON');
  assert.equal(await resolveAgentLocation('dsh', root), null);
});

test('More than 128 actual directories and candidates are discovered, including the final PATH entry', async (t) => {
  const f = await setup(t);
  const entries: string[] = [];
  for (let index = 0; index < 135; index++) {
    const directory = path.join(f.directory, 'installation-' + index);
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, 'codex.exe'), 'MZnot-executed');
    entries.push(directory);
  }
  const report = await discoverLocalAgents(
    { providers: ['codex'], additional_directories: entries.slice(0, 20) },
    {
      ...f.context,
      environment: { PATH: entries.join(';') },
    },
  );
  assert.equal(report.candidates.length, 135);
  assert.equal(report.scan.directories_checked, 135);
  assert.equal(report.scan.candidate_limit, null);
  assert.equal(report.scan.complete, true);
  assert.equal(report.scan.truncated, false);
  assert.ok(
    report.candidates.some(
      (candidate) => candidate.executable === path.join(entries[134], 'codex.exe'),
    ),
  );
});

test('Registered project siblings discover an arbitrarily named workspace checkout and merge its package entry', async (t) => {
  const f = await setup(t);
  const project = path.join(f.directory, 'projects', 'my-work');
  const checkout = path.join(f.directory, 'projects', 'renamed-agent-checkout');
  await fs.mkdir(project, { recursive: true });
  await fs.mkdir(checkout);
  await fs.writeFile(
    path.join(checkout, 'package.json'),
    JSON.stringify({ name: 'arbitrary-workspace', workspaces: ['applications/*'] }),
  );
  const entry = await installPackage(
    path.join(checkout, 'applications', 'launcher'),
    '@deepseek-ai/dsh',
    'dsh',
    '4.5.6',
  );
  const alias = path.join(checkout, 'packages', 'sdk', 'node_modules', '@deepseek-ai', 'dsh');
  await fs.mkdir(path.dirname(alias), { recursive: true });
  await fs.symlink(
    path.dirname(path.dirname(entry)),
    alias,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const report = await discoverLocalAgents(
    { providers: ['dsh'] },
    {
      ...f.context,
      project_directories: [project],
      known_locations: [
        {
          provider: 'dsh',
          executable: f.node,
          executable_args: [path.join(alias, 'output', 'entry.js')],
        },
      ],
    },
  );
  assert.equal(report.candidates.length, 1);
  const candidate = report.candidates[0];
  assert.equal(candidate.installation_root, await fs.realpath(checkout));
  assert.equal(
    candidate.executable_args[0],
    entry,
    'Workspace entry wins over a dependency symlink to the same package',
  );
  assert.equal(candidate.version, '4.5.6');
  assert.equal(candidate.version_source, 'package_metadata');
  assert.equal(candidate.version_checked, false);
  assert.equal(candidate.reason, 'DSH_CONFIGURATION_REQUIRED');
  assert.ok(candidate.sources.includes('project_parent'));
  assert.ok(candidate.sources.includes('registered_location'));
  assert.equal(report.scan.complete, true);
});

test('Source-only packages remain visible as requiring preparation and keep their installation identity after build', async (t) => {
  const f = await setup(t);
  const checkout = path.join(f.directory, 'source-install');
  await installPackage(checkout, '@deepseek-ai/dsh', 'dsh', '0.2.0', false);
  const missing = await f.discover({ providers: ['dsh'], additional_directories: [checkout] });
  assert.equal(missing.candidates.length, 1);
  assert.equal(missing.candidates[0].reason, 'BUILD_REQUIRED');
  assert.equal(missing.candidates[0].preparation_required, true);
  assert.equal(missing.candidates[0].supported, false);
  assert.equal(missing.providers[0].manual_reason, 'INSTALLATION_REQUIRES_PREPARATION');
  await installPackage(checkout, '@deepseek-ai/dsh', 'dsh', '0.3.0');
  const built = await f.discover({ providers: ['dsh'], additional_directories: [checkout] });
  assert.equal(built.candidates[0].installation_id, missing.candidates[0].installation_id);
  assert.equal(built.candidates[0].version, '0.3.0');
  assert.equal(built.candidates[0].supported, true);
});

test('npm, pnpm, Bun, nvm, fnm and Volta prefixes are discovered without invoking their commands', async (t) => {
  const f = await setup(t);
  const roots = Object.fromEntries(
    ['npm', 'pnpm', 'bun', 'nvm', 'fnm', 'volta'].map((name) => [
      name,
      path.join(f.directory, name),
    ]),
  );
  const installations = [
    path.join(roots.npm, 'node_modules', '@openai', 'codex'),
    path.join(roots.pnpm, 'global', '9', 'node_modules', '@openai', 'codex'),
    path.join(roots.bun, 'install', 'global', 'node_modules', '@openai', 'codex'),
    path.join(roots.nvm, 'v99.0.0', 'node_modules', '@openai', 'codex'),
    path.join(
      roots.fnm,
      'node-versions',
      'v99.0.0',
      'installation',
      'node_modules',
      '@openai',
      'codex',
    ),
    path.join(
      roots.volta,
      'tools',
      'image',
      'packages',
      '@openai',
      'codex',
      '1.0.0',
      'node_modules',
      '@openai',
      'codex',
    ),
  ];
  for (const directory of installations) await installPackage(directory, '@openai/codex', 'codex');
  const report = await discoverLocalAgents(
    { providers: ['codex'] },
    {
      ...f.context,
      include_default_directories: true,
      environment: {
        PATH: '',
        NPM_CONFIG_PREFIX: roots.npm,
        PNPM_HOME: roots.pnpm,
        BUN_INSTALL: roots.bun,
        NVM_HOME: roots.nvm,
        FNM_DIR: roots.fnm,
        VOLTA_HOME: roots.volta,
      },
    },
  );
  assert.equal(report.candidates.length, 6);
  assert.ok(report.candidates.every((candidate) => candidate.sources.includes('package_manager')));
  assert.equal(report.execution_performed, false);
});

test('pnpm package aliases keep a stable launch path and installation ID across virtual-store updates', async (t) => {
  const f = await setup(t);
  const prefix = path.join(f.directory, 'pnpm-global');
  const logical = path.join(prefix, 'node_modules', '@deepseek-ai', 'dsh');
  const store = (version: string) =>
    path.join(
      prefix,
      'node_modules',
      '.pnpm',
      '@deepseek-ai+dsh@' + version,
      'node_modules',
      '@deepseek-ai',
      'dsh',
    );
  await installPackage(store('1.0.0'), '@deepseek-ai/dsh', 'dsh', '1.0.0');
  await installPackage(store('2.0.0'), '@deepseek-ai/dsh', 'dsh', '2.0.0');
  await fs.mkdir(path.dirname(logical), { recursive: true });
  await fs.symlink(store('1.0.0'), logical, process.platform === 'win32' ? 'junction' : 'dir');
  const before = await f.discover({ providers: ['dsh'], additional_directories: [prefix] });
  assert.equal(before.candidates.length, 1);
  assert.equal(before.candidates[0].executable_args[0], path.join(logical, 'output', 'entry.js'));
  assert.equal(path.dirname(path.dirname(logical)), path.join(prefix, 'node_modules'));
  await fs.unlink(logical);
  await fs.symlink(store('2.0.0'), logical, process.platform === 'win32' ? 'junction' : 'dir');
  const after = await f.discover({ providers: ['dsh'], additional_directories: [prefix] });
  assert.equal(after.candidates[0].installation_id, before.candidates[0].installation_id);
  assert.equal(after.candidates[0].version, '2.0.0');
  assert.equal(after.candidates[0].executable_args[0], before.candidates[0].executable_args[0]);
});

test('Independent Windows Codex binaries under OpenAI\\Codex\\bin stay separate so a stale top-level CLI cannot hide a version subdirectory', async (t) => {
  const f = await setup(t);
  const local = path.join(f.directory, 'local');
  const root = path.join(local, 'OpenAI', 'Codex', 'bin');
  const hashDir = path.join(root, '0ab0e7a8f3779036');
  const semverDir = path.join(root, '0.167.0-alpha.4.1');
  for (const directory of [root, hashDir, semverDir]) {
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'codex.exe'), 'MZnot-executed');
  }
  const report = await discoverLocalAgents(
    { providers: ['codex'] },
    {
      ...f.context,
      include_default_directories: true,
      environment: { PATH: root, LOCALAPPDATA: local },
      known_locations: [
        { provider: 'codex', executable: path.join(hashDir, 'codex.exe') },
      ],
    },
  );
  assert.equal(report.candidates.length, 3);
  const byExecutable = new Map(report.candidates.map((c) => [c.executable, c]));
  assert.equal(byExecutable.get(path.join(root, 'codex.exe'))?.installation_root, root);
  assert.equal(byExecutable.get(path.join(root, 'codex.exe'))?.version, null);
  assert.equal(byExecutable.get(path.join(hashDir, 'codex.exe'))?.installation_root, hashDir);
  assert.equal(byExecutable.get(path.join(hashDir, 'codex.exe'))?.version, null);
  assert.equal(byExecutable.get(path.join(semverDir, 'codex.exe'))?.installation_root, semverDir);
  assert.equal(byExecutable.get(path.join(semverDir, 'codex.exe'))?.version, '0.167.0-alpha.4.1');
});

test('True symlink or junction Codex launcher merges with its target and wins even when the version directory is in PATH', async (t) => {
  const f = await setup(t);
  const local = path.join(f.directory, 'local');
  const root = path.join(local, 'OpenAI', 'Codex', 'bin');
  const versionDir = path.join(root, '0ab0e7a8f3779036');
  const stableLink = path.join(root, 'current');
  await fs.mkdir(versionDir, { recursive: true });
  await fs.writeFile(path.join(versionDir, 'codex.exe'), 'MZnot-executed');
  await fs.symlink(versionDir, stableLink, process.platform === 'win32' ? 'junction' : 'dir');
  const report = await discoverLocalAgents(
    { providers: ['codex'], additional_directories: [stableLink] },
    {
      ...f.context,
      include_default_directories: true,
      environment: { PATH: versionDir, LOCALAPPDATA: local },
    },
  );
  assert.equal(report.candidates.length, 1);
  assert.equal(report.candidates[0].executable, path.join(stableLink, 'codex.exe'));
  assert.equal(report.candidates[0].installation_root, await fs.realpath(versionDir));
});

function nativeFixtureBytes() {
  if (process.platform === 'win32') return Buffer.from('MZsynthetic');
  return Buffer.from(process.platform === 'darwin' ? 'cffaedfe' : '7f454c46', 'hex');
}

test('Claude stable launcher aliases survive managed version changes without pinning profiles to old binaries', async (t) => {
  const f = await setup(t);
  const binary = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const managed = path.join(f.directory, '.local', 'share', 'claude');
  const versions = [
    path.join(managed, 'versions', '1.0.0'),
    path.join(managed, 'versions', '2.0.0'),
  ];
  for (const directory of versions) {
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, binary), nativeFixtureBytes(), { mode: 0o755 });
  }
  const stable = path.join(f.directory, '.local', 'bin');
  await fs.symlink(versions[0], stable, process.platform === 'win32' ? 'junction' : 'dir');
  const context = {
    ...f.context,
    include_default_directories: false,
    platform: process.platform,
    environment: { PATH: stable },
    known_locations: [
      { provider: 'claude' as const, executable: path.join(versions[0], binary) },
    ],
  };
  const before = await discoverLocalAgents({ providers: ['claude'] }, context);
  assert.equal(before.candidates.length, 1);
  assert.equal(before.candidates[0].installation_root, managed);
  assert.equal(before.candidates[0].executable, path.join(stable, binary));
  const selected = await resolveAgentLocation('claude', path.join(stable, binary));
  assert.equal(selected?.executable, path.join(stable, binary), 'manual selection retains the same stable launcher as discovery');
  assert.equal(path.dirname(stable), path.join(f.directory, '.local'));
  await fs.unlink(stable);
  await fs.symlink(versions[1], stable, process.platform === 'win32' ? 'junction' : 'dir');
  await fs.unlink(path.join(versions[0], binary));
  const after = await discoverLocalAgents({ providers: ['claude'] }, context);
  assert.equal(after.candidates[0].installation_id, before.candidates[0].installation_id);
  assert.equal(after.candidates[0].executable, before.candidates[0].executable);
  assert.equal((await resolveAgentLocation('claude', selected!.executable))?.executable, selected!.executable);
  assert.equal(await fs.realpath(selected!.executable), path.join(versions[1], binary));
});

test('manual native selection preserves explicit custom paths rather than finding another installation', async (t) => {
  const f = await setup(t);
  const custom = path.join(
    f.directory,
    process.platform === 'win32' ? 'custom-claude.exe' : 'custom-claude',
  );
  await fs.writeFile(custom, nativeFixtureBytes(), { mode: 0o755 });
  assert.deepEqual(await resolveAgentLocation('claude', custom), { executable: custom, executable_args: [] });
  await fs.unlink(custom);
  await fs.writeFile(path.join(f.bin, path.basename(custom)), nativeFixtureBytes(), {
    mode: 0o755,
  });
  assert.equal(await resolveAgentLocation('claude', custom), null);
});

test('pnpm workspace manifests discover source bins without executing TypeScript launchers', async (t) => {
  const f = await setup(t);
  const root = path.join(f.directory, 'pnpm-workspace');
  const source = path.join(root, 'components', 'launcher');
  await fs.mkdir(source, { recursive: true });
  await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - components/*\n');
  await fs.writeFile(
    path.join(source, 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh', version: '5.0.0', bin: { dsh: 'entry.ts' } }),
  );
  await fs.writeFile(
    path.join(source, 'entry.ts'),
    'throw new Error("Never execute source during discovery")',
  );
  const report = await f.discover({ providers: ['dsh'], additional_directories: [root] });
  assert.equal(report.candidates.length, 1);
  assert.equal(report.candidates[0].installation_root, root);
  assert.equal(report.candidates[0].reason, 'BUILD_REQUIRED');
  assert.equal(report.candidates[0].preparation_required, true);
  assert.equal(report.scan.complete, true);
});

test('Cancellation yields a partial report, with no not-installed claim, while progress is throttled', async (t) => {
  const f = await setup(t);
  const controller = new AbortController();
  const snapshots: string[] = [];
  const entries = Array.from({ length: 10000 }, (_, index) =>
    path.join(f.directory, 'missing-' + index),
  );
  const timer = setTimeout(() => controller.abort(), 20);
  try {
    const report = await discoverLocalAgents(
      { additional_directories: entries },
      {
        ...f.context,
        signal: controller.signal,
        onProgress(snapshot) {
          snapshots.push(snapshot.scan.phase);
        },
      },
    );
    assert.equal(report.scan.phase, 'cancelled');
    assert.equal(report.scan.complete, false);
    assert.ok(report.providers.every((provider) => provider.manual_reason === 'SCAN_INCOMPLETE'));
    assert.equal(snapshots[0], 'searching');
    assert.equal(snapshots.at(-1), 'cancelled');
    assert.ok(snapshots.length < 5);
  } finally {
    clearTimeout(timer);
  }
});

test('Malformed metadata is reported as incomplete coverage without leaking its contents', async (t) => {
  const f = await setup(t);
  await fs.writeFile(path.join(f.bin, 'package.json'), '{ private-marker: not-json }');
  const report = await f.discover({ providers: ['dsh'] });
  assert.equal(report.scan.phase, 'complete');
  assert.equal(report.scan.complete, false);
  assert.equal(report.scan.metadata_errors, 1);
  assert.equal(report.providers[0].manual_reason, 'SCAN_INCOMPLETE');
  assert.doesNotMatch(JSON.stringify(report), /private-marker/);
});

test('Expanded search follows explicitly supplied roots deeper, and discovery carries remote identity', async (t) => {
  const f = await setup(t);
  const root = path.join(f.directory, 'selected');
  await installPackage(path.join(root, 'one', 'two', 'agent'), '@deepseek-ai/dsh', 'dsh');
  const standard = await f.discover({ providers: ['dsh'], additional_directories: [root] });
  assert.equal(standard.candidates.length, 0);
  const expanded = await discoverLocalAgents(
    { providers: ['dsh'], additional_directories: [root], search: 'expanded', node_id: 'remote-a' },
    { ...f.context, execution_user: 'researcher' },
  );
  assert.equal(expanded.candidates.length, 1);
  assert.equal(expanded.candidates[0].node_id, 'remote-a');
  assert.equal(expanded.candidates[0].profile_draft?.node_id, 'remote-a');
  assert.equal(expanded.execution_user, 'researcher');
});

test('Native npm shims deduplicate with registered binaries, exclude Desktop GUI/sidecar/Store apps, and absorb shadowed .bin shims', async (t) => {
  const f = await setup(t);
  const pkgRoot = path.join(f.bin, 'node_modules', '@anthropic-ai', 'claude-code');
  const nativeExe = path.join(pkgRoot, 'bin', 'claude.exe');
  await fs.mkdir(path.dirname(nativeExe), { recursive: true });
  await fs.writeFile(nativeExe, 'MZsynthetic-claude-native');
  await fs.writeFile(
    path.join(pkgRoot, 'package.json'),
    JSON.stringify({ name: '@anthropic-ai/claude-code', version: '2.1.316', bin: { claude: 'bin/claude.exe' } }),
  );
  // Real npm Windows shims (.cmd, .ps1, extensionless POSIX sh) pointing to bin/claude.exe.
  await fs.writeFile(
    path.join(f.bin, 'claude.cmd'),
    '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n',
  );
  await fs.writeFile(
    path.join(f.bin, 'claude.ps1'),
    '& "$basedir/node_modules/@anthropic-ai/claude-code/bin/claude.exe" $args\n',
  );
  await fs.writeFile(
    path.join(f.bin, 'claude'),
    '#!/bin/sh\nexec "$basedir/node_modules/@anthropic-ai/claude-code/bin/claude.exe" "$@"\n',
  );
  // Electron Claude Desktop GUI & its private Claude-3p sidecar must both be excluded.
  const guiDir = path.join(f.directory, 'WindowsApps', 'Claude_6.18355.0.0_x64__pzs8sxrjxfjjc', 'app');
  await fs.mkdir(guiDir, { recursive: true });
  await fs.writeFile(path.join(guiDir, 'claude.exe'), 'MZsynthetic-electron-gui');
  await fs.writeFile(path.join(guiDir, 'chrome_100_percent.pak'), 'pak');
  const sidecarDir = path.join(f.directory, 'AppData', 'Local', 'Claude-3p', 'claude-code', '2.1.327', '689a7f718b36');
  await fs.mkdir(sidecarDir, { recursive: true });
  await fs.writeFile(path.join(sidecarDir, 'claude.exe'), 'MZsynthetic-sidecar');
  // Microsoft Store Codex Desktop package must also be excluded.
  const storeCodexDir = path.join(f.directory, 'WindowsApps', 'OpenAI.Codex_26.1111.9664.0_x64__2p2nqsd0c76g0', 'app', 'resources');
  await fs.mkdir(storeCodexDir, { recursive: true });
  await fs.writeFile(path.join(storeCodexDir, 'codex.exe'), 'MZsynthetic-store-codex');
  // Project node_modules/.bin/codex.cmd shadowed by @openai/codex under the same node_modules.
  const projRoot = path.join(f.directory, 'proj');
  const codexScript = path.join(projRoot, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  await fs.mkdir(path.dirname(codexScript), { recursive: true });
  await fs.writeFile(codexScript, '// codex');
  await fs.writeFile(
    path.join(projRoot, 'node_modules', '@openai', 'codex', 'package.json'),
    JSON.stringify({ name: '@openai/codex', version: '0.153.4', bin: { codex: 'bin/codex.js' } }),
  );
  const dotBin = path.join(projRoot, 'node_modules', '.bin');
  await fs.mkdir(dotBin, { recursive: true });
  await fs.writeFile(path.join(dotBin, 'codex.cmd'), '@echo off\r\n"%dp0%\\..\\@openai\\codex\\bin\\codex.js" %*\r\n');

  const report = await discoverLocalAgents(
    { additional_directories: [guiDir, sidecarDir, storeCodexDir, projRoot, dotBin] },
    {
      ...f.context,
      known_locations: [{ provider: 'claude', executable: nativeExe, executable_args: [] }],
    },
  );
  const claude = report.candidates.filter((c) => c.provider === 'claude');
  assert.equal(claude.length, 1, 'only standalone CLI remains; Desktop GUI, Claude-3p sidecar and shims are excluded/merged');
  assert.equal(claude[0].version, '2.1.316');
  assert.equal(claude[0].supported, true);
  assert.equal(claude[0].executable, await fs.realpath(nativeExe));
  const codex = report.candidates.filter((c) => c.provider === 'codex');
  assert.equal(codex.length, 1, 'Store Desktop Codex is excluded and shadowed .bin/codex.cmd is absorbed');
  assert.equal(codex[0].supported, true);
  assert.equal(
    await resolveAgentLocation('claude', path.join(f.bin, 'claude.cmd')) !== null,
    process.platform === 'win32',
  );
  assert.equal(await resolveAgentLocation('claude', path.join(guiDir, 'claude.exe')), null);
  assert.equal(await resolveAgentLocation('claude', path.join(sidecarDir, 'claude.exe')), null);
  assert.equal(await resolveAgentLocation('codex', path.join(storeCodexDir, 'codex.exe')), null);
});

test('Linux discovery resolves extensionless pnpm/POSIX shims for codex and dsh and includes cargo/linuxbrew seeds', async (t) => {
  const f = await setup(t);
  const pnpm = path.join(f.directory, 'pnpm');
  const codexPkg = path.join(pnpm, 'global', '5', 'node_modules', '@openai', 'codex');
  const dshPkg = path.join(pnpm, 'global', '5', 'node_modules', '@deepseek-ai', 'dsh');
  await fs.mkdir(path.join(codexPkg, 'bin'), { recursive: true });
  await fs.mkdir(dshPkg, { recursive: true });
  await fs.writeFile(path.join(codexPkg, 'bin', 'codex.js'), '#!/usr/bin/env node\n');
  await fs.writeFile(
    path.join(codexPkg, 'package.json'),
    JSON.stringify({ name: '@openai/codex', version: '0.153.4', bin: { codex: 'bin/codex.js' } }),
  );
  await fs.writeFile(path.join(dshPkg, 'bin.js'), '#!/usr/bin/env node\n');
  await fs.writeFile(
    path.join(dshPkg, 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh', version: '1.2.3', bin: { dsh: 'bin.js' } }),
  );
  await fs.writeFile(
    path.join(pnpm, 'codex'),
    '#!/bin/sh\nbasedir=$(dirname "$0")\nexec node "$basedir/global/5/node_modules/@openai/codex/bin/codex.js" "$@"\n',
  );
  await fs.writeFile(
    path.join(pnpm, 'dsh'),
    '#!/bin/sh\nbasedir=$(dirname "$0")\nexec node "$basedir/global/5/node_modules/@deepseek-ai/dsh/bin.js" "$@"\n',
  );

  const report = await discoverLocalAgents(
    { providers: ['codex', 'dsh'], additional_directories: [pnpm] },
    {
      platform: 'linux',
      environment: {},
      home: f.directory,
      include_default_directories: false,
      node_executable: f.node,
    },
  );
  const codex = report.candidates.find((c) => c.provider === 'codex');
  const dsh = report.candidates.find((c) => c.provider === 'dsh');
  assert.ok(codex, 'Linux extensionless pnpm codex shim should be discovered');
  assert.notEqual(codex.reason, 'UNSUPPORTED_WRAPPER');
  assert.equal(codex.metadata?.package_name, '@openai/codex');
  assert.equal(codex.version, '0.153.4');
  assert.ok(dsh, 'Linux extensionless pnpm dsh shim should be discovered');
  assert.notEqual(dsh.reason, 'UNSUPPORTED_WRAPPER');
  assert.equal(dsh.metadata?.package_name, '@deepseek-ai/dsh');
  assert.equal(dsh.version, '1.2.3');

  const linuxSeeds = discoverySeeds({
    platform: 'linux',
    environment: { PATH: '/usr/bin' },
    home: '/home/crossnode',
    defaults: true,
    expanded: false,
    additional: [],
    projects: [],
  }).map((seed) => seed.directory.replace(/\\/g, '/'));
  assert.equal(linuxSeeds.includes('/home/crossnode/.cargo/bin'), true);
  assert.equal(linuxSeeds.includes('/home/linuxbrew/.linuxbrew/bin'), true);
});
