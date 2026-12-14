import path from 'node:path';
import type { AgentProvider } from '../../agent-host/src/profile.ts';
import type { DiscoverySeed } from './agent-discovery-sources.ts';

export interface ProviderSeedContext {
  platform: NodeJS.Platform;
  environment: NodeJS.ProcessEnv;
  home: string;
}

/**
 * Declarative per-provider discovery rules (inspired by Magpie's per-agent handlers).
 * Adding a new Agent CLI only requires registering one adapter entry here.
 */
export interface AgentDiscoveryAdapter {
  readonly provider: AgentProvider;
  readonly label: string;
  readonly binaries: readonly string[];
  readonly packages: ReadonlySet<string>;
  readonly directScriptEntries: readonly string[];
  readonly requiresConfiguration: readonly string[];
  supportsPlatform(platform: NodeJS.Platform, nodeId: string): boolean;
  knownSeeds(context: ProviderSeedContext): DiscoverySeed[];
  managedNativeRoot(realPath: string): string | null;
  versionFromPath(filePath: string): string | null;
  isExcludedBinary(realPath: string, siblingEntries?: ReadonlySet<string>): boolean;
}

const semverSegment = /^v?(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)$/;

const claudeAdapter: AgentDiscoveryAdapter = {
  provider: 'claude',
  label: 'Claude Code',
  binaries: ['claude'],
  packages: new Set(['@anthropic-ai/claude-code']),
  directScriptEntries: ['cli.js'],
  requiresConfiguration: [],
  supportsPlatform: () => true,
  knownSeeds({ home }) {
    // Only scan standalone Claude Code CLI locations; never scan Claude Desktop app directories.
    return [
      { directory: path.join(home, '.claude', 'local'), source: 'known_location' },
      { directory: path.join(home, '.local', 'share', 'claude', 'versions'), source: 'known_location' },
      { directory: path.join(home, '.local', 'share', 'claude', 'versions'), source: 'known_location', pattern: '*' },
    ];
  },
  managedNativeRoot(realPath) {
    const normalized = realPath.replace(/\\/g, '/');
    const local =
      /^(.*\/(?:\.local\/share\/claude|\.claude))\/versions\/[^/]+(?:\/claude(?:\.exe)?)?$/i.exec(normalized);
    return local ? path.normalize(local[1]) : null;
  },
  versionFromPath(filePath) {
    const normalized = filePath.replace(/\\/g, '/');
    const managed = /\/(?:\.local\/share\/claude|\.claude)\/versions\/([^/]+)(?:\/|$)/i.exec(normalized);
    if (managed && semverSegment.test(managed[1])) return semverSegment.exec(managed[1])![1];
    return null;
  },
  isExcludedBinary(realPath, siblingEntries) {
    const normalized = realPath.replace(/\\/g, '/');
    // Exclude Claude Desktop (Electron GUI) and its private internal Claude-3p sidecar cache.
    if (/\/WindowsApps\/Claude_[^/]+\//i.test(normalized)) return true;
    if (/\/AnthropicClaude\/app-[^/]+\//i.test(normalized)) return true;
    if (/\/Programs\/Claude\/claude\.exe$/i.test(normalized)) return true;
    if (/\/Claude-3p\/claude-code\//i.test(normalized)) return true;
    if (/\/Claude\.app\/Contents\//i.test(normalized)) return true;
    // Generic Electron GUI bundle guard: an Electron main binary sits beside *.pak / snapshot files.
    if (
      siblingEntries &&
      /\/claude(?:\.exe)?$/i.test(normalized) &&
      (siblingEntries.has('chrome_100_percent.pak') ||
        siblingEntries.has('icudtl.dat') ||
        siblingEntries.has('v8_context_snapshot.bin'))
    ) {
      return true;
    }
    return false;
  },
};

const codexAdapter: AgentDiscoveryAdapter = {
  provider: 'codex',
  label: 'Codex',
  binaries: ['codex'],
  packages: new Set(['@openai/codex']),
  directScriptEntries: ['bin/codex.js'],
  requiresConfiguration: [],
  supportsPlatform: () => true,
  knownSeeds({ platform, environment }) {
    if (platform === 'win32' && environment.LOCALAPPDATA) {
      const codex = path.join(environment.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
      return [
        { directory: codex, source: 'known_location' },
        { directory: codex, source: 'known_location', pattern: '*' },
      ];
    }
    return [];
  },
  // Keep independent binaries under OpenAI/Codex/bin (e.g. a stale top-level codex.exe
  // alongside a version subdirectory codex.exe) as separate candidates. True symlink/junction
  // launchers still resolve to the same target via realpath and merge automatically.
  managedNativeRoot: () => null,
  versionFromPath(filePath) {
    const normalized = filePath.replace(/\\/g, '/');
    const managed = /\/OpenAI\/Codex\/bin\/([^/]+)\/codex(?:\.exe)?$/i.exec(normalized);
    if (managed && semverSegment.test(managed[1])) return semverSegment.exec(managed[1])![1];
    return null;
  },
  isExcludedBinary(realPath, siblingEntries) {
    const normalized = realPath.replace(/\\/g, '/');
    // Exclude Microsoft Store / Desktop app package internals; Crossnode targets CLI binaries.
    if (/\/WindowsApps\/OpenAI\.Codex_[^/]+\//i.test(normalized)) return true;
    if (/\/Codex\.app\/Contents\//i.test(normalized)) return true;
    if (
      siblingEntries &&
      /\/codex\.exe$/i.test(normalized) &&
      (siblingEntries.has('chrome_100_percent.pak') || siblingEntries.has('v8_context_snapshot.bin'))
    ) {
      return true;
    }
    return false;
  },
};

const dshAdapter: AgentDiscoveryAdapter = {
  provider: 'dsh',
  label: 'DeepseekHarness',
  binaries: ['dsh', 'deepseek-harness', 'deepseekharness'],
  packages: new Set([
    'deepseek-harness',
    'deepseekharness',
    '@deepseek-ai/deepseek-harness',
    '@deepseek-ai/dsh',
  ]),
  directScriptEntries: ['bin.js', 'lib/bin.js', 'apps/cli/lib/bin.js'],
  requiresConfiguration: ['model', 'dsh.home', 'dsh.profile', 'dsh.provider'],
  supportsPlatform: () => true,
  knownSeeds: ({ platform, home }) => platform === 'darwin'
    ? ['/Applications', path.join(home, 'Applications')].map(directory => ({
        directory: path.join(directory, 'DeepSeek Harness.app'), source: 'known_location' as const,
      }))
    : [],
  managedNativeRoot: () => null,
  versionFromPath: () => null,
  isExcludedBinary: () => false,
};

const antigravityAdapter: AgentDiscoveryAdapter = {
  provider: 'antigravity',
  label: 'Antigravity',
  binaries: ['agy'],
  packages: new Set(),
  directScriptEntries: [],
  requiresConfiguration: [],
  supportsPlatform: () => true,
  knownSeeds({ platform, environment, home }) {
    if (platform === 'win32') {
      return environment.LOCALAPPDATA
        ? [{ directory: path.join(environment.LOCALAPPDATA, 'agy', 'bin'), source: 'known_location' }]
        : [];
    }
    return [
      path.join(home, '.local', 'bin'),
      path.join(home, '.local', 'share', 'agy', 'bin'),
      path.join(home, '.agy', 'bin'),
    ].map((directory) => ({ directory, source: 'known_location' as const }));
  },
  managedNativeRoot: () => null,
  versionFromPath: () => null,
  isExcludedBinary: () => false,
};

const minimaxAdapter: AgentDiscoveryAdapter = {
  provider: 'minimax',
  label: 'MiniMax Code',
  binaries: ['mcode'],
  packages: new Set(['@minimax-ai/code']),
  directScriptEntries: ['cli.js'],
  requiresConfiguration: [],
  supportsPlatform: () => true,
  knownSeeds({ platform, environment, home }) {
    const roots = new Set<string>();
    const envRoot = environment.MCODE_INSTALL_ROOT?.trim();
    if (envRoot) roots.add(envRoot);
    if (platform === 'win32') {
      roots.add('D:\\MiniMaxCLI');
      if (environment.LOCALAPPDATA) {
        roots.add(path.join(environment.LOCALAPPDATA, 'MinimaxCode'));
      }
    }
    roots.add(path.join(home, '.minimax-code'));
    roots.add(path.join(home, '.local', 'share', 'minimax-code'));
    const seeds: DiscoverySeed[] = [];
    for (const root of roots) {
      seeds.push({ directory: root, source: 'known_location' });
      seeds.push({ directory: path.join(root, 'bin'), source: 'known_location' });
      seeds.push({ directory: path.join(root, 'current'), source: 'known_location' });
      seeds.push({ directory: path.join(root, 'releases'), source: 'known_location', pattern: '*' });
    }
    return seeds;
  },
  managedNativeRoot: () => null,
  versionFromPath(filePath) {
    const normalized = filePath.replace(/\\/g, '/');
    const release = /\/releases\/([^/]+)(?:\/|$)/i.exec(normalized);
    if (release && semverSegment.test(release[1])) return semverSegment.exec(release[1])![1];
    return null;
  },
  isExcludedBinary: () => false,
};

const zcodeAdapter: AgentDiscoveryAdapter = {
  provider: 'zcode',
  label: 'ZCode',
  binaries: ['zcode'],
  packages: new Set(['zcode-app-cli', '@zcode/cli']),
  directScriptEntries: ['zcode.cjs', 'zcode.mjs', 'bin/zcode.mjs', 'dist/zcode.cjs'],
  requiresConfiguration: [],
  supportsPlatform: () => true,
  knownSeeds({ platform, environment, home }) {
    const directories = new Set<string>();
    const envRoot = environment.ZCODE_INSTALL_ROOT?.trim();
    if (envRoot) {
      directories.add(envRoot);
      directories.add(path.join(envRoot, 'bin'));
    }
    if (platform === 'win32') {
      directories.add('D:\\zcode');
      if (environment.LOCALAPPDATA) {
        directories.add(path.join(environment.LOCALAPPDATA, 'Programs', 'ZCode', 'resources', 'glm'));
      }
      const userProfile = environment.USERPROFILE?.trim() || home;
      directories.add(path.join(userProfile, '.zcode', 'runtime', 'bin'));
    } else {
      directories.add(path.join(home, '.local', 'bin'));
      directories.add(path.join(home, '.zcode', 'runtime', 'bin'));
      directories.add('/usr/local/bin');
      directories.add('/opt/homebrew/bin');
    }
    return [...directories].map((directory) => ({ directory, source: 'known_location' as const }));
  },
  managedNativeRoot: () => null,
  versionFromPath: () => null,
  isExcludedBinary(realPath, siblingEntries) {
    const normalized = realPath.replace(/\\/g, '/');
    if (
      siblingEntries &&
      /\/zcode\.exe$/i.test(normalized) &&
      (siblingEntries.has('chrome_100_percent.pak') ||
        siblingEntries.has('icudtl.dat') ||
        siblingEntries.has('v8_context_snapshot.bin'))
    ) {
      return true;
    }
    return false;
  },
};

const grokAdapter: AgentDiscoveryAdapter = {
  provider: 'grok',
  label: 'Grok',
  binaries: ['grok'],
  packages: new Set(['@xai-org/grok', '@xai/grok']),
  directScriptEntries: [],
  requiresConfiguration: [],
  supportsPlatform: () => true,
  knownSeeds({ platform, environment, home }) {
    const directories = new Set<string>();
    const grokHome = environment.GROK_HOME?.trim();
    if (grokHome) {
      directories.add(path.join(grokHome, 'bin'));
      directories.add(grokHome);
    }
    if (platform === 'win32') {
      directories.add('D:\\GrokCLI\\bin');
      const userProfile = environment.USERPROFILE?.trim() || home;
      directories.add(path.join(userProfile, '.grok', 'bin'));
      directories.add(path.join(userProfile, '.local', 'bin'));
      if (environment.LOCALAPPDATA) {
        directories.add(path.join(environment.LOCALAPPDATA, 'Grok', 'bin'));
      }
    } else {
      directories.add(path.join(home, '.grok', 'bin'));
      directories.add(path.join(home, '.local', 'bin'));
      directories.add('/usr/local/bin');
      directories.add('/opt/homebrew/bin');
    }
    return [...directories].map((directory) => ({ directory, source: 'known_location' as const }));
  },
  managedNativeRoot: () => null,
  versionFromPath: () => null,
  isExcludedBinary(realPath, siblingEntries) {
    const normalized = realPath.replace(/\\/g, '/');
    if (
      siblingEntries &&
      /\/grok(?:\.exe)?$/i.test(normalized) &&
      (siblingEntries.has('chrome_100_percent.pak') ||
        siblingEntries.has('icudtl.dat') ||
        siblingEntries.has('v8_context_snapshot.bin'))
    ) {
      return true;
    }
    return false;
  },
};

const hermesAdapter: AgentDiscoveryAdapter = {
  provider: 'hermes',
  label: 'Hermes Agent',
  binaries: ['hermes', 'hermes-acp'],
  packages: new Set(),
  directScriptEntries: [],
  requiresConfiguration: [],
  supportsPlatform: () => true,
  knownSeeds({ platform, environment, home }) {
    const directories = new Set<string>();
    const hermesHome = environment.HERMES_HOME?.trim();
    const userProfile = platform === 'win32' ? (environment.USERPROFILE?.trim() || home) : home;
    if (hermesHome) {
      directories.add(path.join(hermesHome, 'bin'));
      directories.add(
        platform === 'win32'
          ? path.join(hermesHome, 'hermes-agent', '.venv', 'Scripts')
          : path.join(hermesHome, 'hermes-agent', '.venv', 'bin'),
      );
    }
    if (platform === 'win32') {
      directories.add(path.join(userProfile, '.local', 'bin'));
      directories.add(path.join(userProfile, '.hermes', 'bin'));
      directories.add(path.join(userProfile, '.hermes', 'hermes-agent', '.venv', 'Scripts'));
      if (environment.LOCALAPPDATA) {
        directories.add(path.join(environment.LOCALAPPDATA, 'Programs', 'Hermes', 'bin'));
      }
    } else {
      directories.add(path.join(home, '.local', 'bin'));
      directories.add(path.join(home, '.hermes', 'bin'));
      directories.add(path.join(home, '.hermes', 'hermes-agent', '.venv', 'bin'));
      directories.add('/usr/local/bin');
      directories.add('/opt/homebrew/bin');
    }
    return [...directories].map((directory) => ({ directory, source: 'known_location' as const }));
  },
  managedNativeRoot: () => null,
  versionFromPath: () => null,
  isExcludedBinary(realPath, siblingEntries) {
    const normalized = realPath.replace(/\\/g, '/');
    const base = path.basename(normalized);
    if (!/^hermes(?:-acp)?(?:\.(?:exe|cmd|bat))?$/i.test(base)) return true;
    if (
      siblingEntries &&
      /\/hermes(?:-acp)?(?:\.exe)?$/i.test(normalized) &&
      (siblingEntries.has('chrome_100_percent.pak') ||
        siblingEntries.has('icudtl.dat') ||
        siblingEntries.has('v8_context_snapshot.bin'))
    ) {
      return true;
    }
    return false;
  },
};

export const DISCOVERY_ADAPTERS: readonly AgentDiscoveryAdapter[] = [
  claudeAdapter,
  codexAdapter,
  dshAdapter,
  antigravityAdapter,
  minimaxAdapter,
  zcodeAdapter,
  grokAdapter,
  hermesAdapter,
];

export const DISCOVERY_PROVIDERS: readonly AgentProvider[] = DISCOVERY_ADAPTERS.map(
  (adapter) => adapter.provider,
);

const ADAPTER_BY_PROVIDER = new Map<AgentProvider, AgentDiscoveryAdapter>(
  DISCOVERY_ADAPTERS.map((adapter) => [adapter.provider, adapter]),
);

export function discoveryAdapter(provider: AgentProvider): AgentDiscoveryAdapter {
  const adapter = ADAPTER_BY_PROVIDER.get(provider);
  if (!adapter) throw new Error(`Unknown discovery provider: ${provider}`);
  return adapter;
}

export function isExcludedDiscoveryBinary(
  provider: AgentProvider,
  realPath: string,
  siblingEntries?: ReadonlySet<string>,
): boolean {
  return discoveryAdapter(provider).isExcludedBinary(realPath, siblingEntries);
}
