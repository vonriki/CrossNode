import * as fs from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { setImmediate as yieldImmediate } from 'node:timers/promises';
import { z } from 'zod';
import { agentProviderSchema } from '../../agent-host/src/profile.ts';
import type { AgentProvider } from '../../agent-host/src/profile.ts';
import { discoverySeeds } from './agent-discovery-sources.ts';
import type { DiscoverySource } from './agent-discovery-sources.ts';
import {
  minimaxLauncherNodeForScript,
  minimaxScriptForPosixShim,
} from '../../agent-host/src/minimax-launcher.ts';
import {
  DSH_DESKTOP_GUI,
  DSH_DESKTOP_LAUNCHER,
  resolveDshDesktopLauncher,
} from '../../agent-host/src/dsh-desktop.ts';
import {
  DISCOVERY_PROVIDERS,
  discoveryAdapter,
} from './agent-discovery-adapters.ts';

const providers = DISCOVERY_PROVIDERS;
const absolutePath = (value: string) =>
  (path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) && !/[\x00-\x1f\x7f]/.test(value);
export const agentDiscoverySchema = z
  .object({
    providers: z.array(agentProviderSchema).min(1).max(DISCOVERY_PROVIDERS.length).optional(),
    additional_directories: z
      .array(z.string().min(1).max(32768).refine(absolutePath, 'Use an absolute directory.'))
      .optional(),
    node_id: z.string().min(1).max(200).optional(),
    refresh: z.boolean().optional(),
    search: z.enum(['standard', 'expanded']).optional(),
  })
  .strict();
export type AgentDiscoveryOptions = z.input<typeof agentDiscoverySchema>;
export interface DiscoveryEnvironment {
  platform?: NodeJS.Platform;
  environment?: NodeJS.ProcessEnv;
  home?: string;
  node_executable?: string;
  include_default_directories?: boolean;
  signal?: AbortSignal;
  onProgress?: (snapshot: AgentDiscoveryReport) => void;
  project_directories?: string[];
  known_locations?: Array<{
    provider: AgentProvider;
    executable: string;
    executable_args?: string[];
  }>;
  node_id?: string;
  execution_user?: string;
}
type Reason =
  | 'NATIVE_FILENAME_ONLY'
  | 'KNOWN_NODE_PACKAGE'
  | 'UNSUPPORTED_WRAPPER'
  | 'NODE_RUNTIME_UNAVAILABLE'
  | 'UNRECOGNIZED_NODE_PACKAGE'
  | 'DSH_CONFIGURATION_REQUIRED'
  | 'BUILD_REQUIRED'
  | 'UNSUPPORTED_PLATFORM';
export interface AgentDiscoveryCandidate {
  candidate_id: string;
  installation_id: string;
  installation_root: string;
  provider: AgentProvider;
  name: string;
  node_id: string;
  executable: string | null;
  executable_args: string[];
  detected_paths: string[];
  sources: DiscoverySource[];
  confidence: 'filename' | 'package_metadata' | 'unsupported';
  supported: boolean;
  adoptable: boolean;
  reason: Reason;
  requires_configuration: string[];
  preparation_required: boolean;
  version: string | null;
  version_source: 'package_metadata' | null;
  metadata: { package_name: string; package_json: string } | null;
  previous_version?: string | null;
  update_detected?: boolean;
  version_checked: false;
  authentication_checked: false;
  model_verified: false;
  profile_draft: {
    name: string;
    node_id: string;
    provider: AgentProvider;
    executable: string;
    executable_args: string[];
    environment_keys: string[];
    web_search: 'disabled';
  } | null;
}
export interface AgentDiscoveryReport {
  node_id: string;
  execution_user: string | null;
  platform: NodeJS.Platform;
  checked_at: string;
  candidates: AgentDiscoveryCandidate[];
  providers: Array<{
    provider: AgentProvider;
    found: boolean;
    candidate_ids: string[];
    manual_input_required: boolean;
    manual_reason: string | null;
    configuration_required: boolean;
  }>;
  scan: {
    phase: 'searching' | 'complete' | 'cancelled';
    complete: boolean;
    directories_checked: number;
    directories_queued: number;
    directory_limit: null;
    candidate_limit: null;
    truncated: boolean;
    ignored_relative_directories: number;
    unreadable_directories: number;
    unreadable_files: number;
    metadata_errors: number;
  };
  execution_performed: false;
  model_called: false;
  authentication_checked: false;
  automatic_registration: false;
  configuration_imported: false;
}

const cancelled = Symbol('discovery cancelled');
type IO = {
  before: () => Promise<void>;
  wait: <T>(operation: Promise<T>) => Promise<T>;
  error: (kind: 'directory' | 'file' | 'metadata') => void;
};
const key = (value: string, platform: NodeJS.Platform) =>
  platform === 'win32' ? value.toLowerCase() : value;
async function read<T>(
  operation: () => Promise<T>,
  kind: 'directory' | 'file',
  io?: IO,
): Promise<T | null> {
  await io?.before();
  try {
    return io ? await io.wait(operation()) : await operation();
  } catch (error) {
    if (error === cancelled) throw error;
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException)?.code ?? ''))
      io?.error(kind);
    return null;
  }
}
async function regularFile(filename: string, io?: IO) {
  const real = await read(() => fs.realpath(filename), 'file', io);
  if (!real) return null;
  const stat = await read(() => fs.stat(real), 'file', io);
  return stat?.isFile() ? { filename: real, stat } : null;
}
async function boundedText(filename: string, limit: number, io?: IO) {
  return read(
    async () => {
      const handle = await fs.open(filename, 'r');
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) return null;
        if (stat.size > limit) {
          io?.error('metadata');
          return null;
        }
        const bytes = Buffer.alloc(limit + 1);
        const result = await handle.read(bytes, 0, bytes.length, 0);
        if (result.bytesRead > limit) {
          io?.error('metadata');
          return null;
        }
        return bytes.subarray(0, result.bytesRead).toString('utf8');
      } finally {
        await handle.close();
      }
    },
    'file',
    io,
  );
}
async function nativeFile(filename: string, platform: NodeJS.Platform, io?: IO) {
  const file = await regularFile(filename, io);
  if (!file) return null;
  return read(
    async () => {
      const handle = await fs.open(file.filename, 'r');
      try {
        const bytes = Buffer.alloc(4);
        const result = await handle.read(bytes, 0, 4, 0);
        if (result.bytesRead < 2) return null;
        if (platform === 'win32')
          return /\.exe$/i.test(filename) && bytes[0] === 0x4d && bytes[1] === 0x5a
            ? file.filename
            : null;
        return (file.stat.mode & 0o111) !== 0 &&
          ['7f454c46', 'feedface', 'cefaedfe', 'feedfacf', 'cffaedfe', 'cafebabe'].includes(
            bytes.toString('hex'),
          )
          ? file.filename
          : null;
      } finally {
        await handle.close();
      }
    },
    'file',
    io,
  );
}
async function shebangScriptFile(filename: string, platform: NodeJS.Platform, io?: IO) {
  if (platform === 'win32') return null;
  const file = await regularFile(filename, io);
  if (!file || (file.stat.mode & 0o111) === 0) return null;
  return read(
    async () => {
      const handle = await fs.open(file.filename, 'r');
      try {
        const bytes = Buffer.alloc(2);
        const result = await handle.read(bytes, 0, 2, 0);
        if (result.bytesRead < 2) return null;
        return bytes[0] === 0x23 && bytes[1] === 0x21 ? file.filename : null;
      } finally {
        await handle.close();
      }
    },
    'file',
    io,
  );
}
interface PackageMetadata {
  root: string;
  launch_root: string;
  filename: string;
  name: string;
  version: string | null;
  bins: unknown;
  workspaces: string[];
}
const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
async function packageMetadata(directory: string, io?: IO): Promise<PackageMetadata | null> {
  const filename = path.join(directory, 'package.json');
  const text = await boundedText(filename, 262144, io);
  if (!text) return null;
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      io?.error('metadata');
      return null;
    }
    const data = value as Record<string, unknown>;
    const workspace =
      data.workspaces && typeof data.workspaces === 'object' && !Array.isArray(data.workspaces)
        ? (data.workspaces as Record<string, unknown>).packages
        : data.workspaces;
    const real = await read(() => fs.realpath(filename), 'file', io);
    if (!real) return null;
    return {
      root: path.dirname(real),
      launch_root: path.resolve(directory),
      filename: real,
      name: typeof data.name === 'string' ? data.name : '',
      version: typeof data.version === 'string' && data.version.length <= 200 ? data.version : null,
      bins: data.bin,
      workspaces: stringList(workspace),
    };
  } catch (error) {
    if (error === cancelled) throw error;
    io?.error('metadata');
    return null;
  }
}
function packageEntries(metadata: PackageMetadata, provider: AgentProvider) {
  const bin = metadata.bins;
  const entries =
    typeof bin === 'string'
      ? [bin]
      : bin && typeof bin === 'object' && !Array.isArray(bin)
        ? discoveryAdapter(provider).binaries
            .map((name) => (bin as Record<string, unknown>)[name])
            .filter((entry): entry is string => typeof entry === 'string')
        : [];
  return entries
    .filter((entry) => {
      if (!entry || entry.length > 4096 || absolutePath(entry) || /[\x00-\x1f\x7f]/.test(entry))
        return false;
      const relative = path.relative(metadata.root, path.resolve(metadata.root, entry));
      return relative !== '..' && !relative.startsWith('..' + path.sep);
    })
    .map((entry) => path.resolve(metadata.root, entry));
}
async function packageForEntry(entryPath: string, provider: AgentProvider, io?: IO) {
  const real = await regularFile(entryPath, io);
  if (!real) return null;
  const adapter = discoveryAdapter(provider);
  let directory = path.dirname(real.filename);
  while (true) {
    const metadata = await packageMetadata(directory, io);
    if (metadata && adapter.packages.has(metadata.name)) {
      for (const entry of packageEntries(metadata, provider))
        if ((await regularFile(entry, io))?.filename === real.filename)
          return { script: real.filename, metadata };
      return null;
    }
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}
async function packageForScript(script: string, provider: AgentProvider, io?: IO) {
  const real = await regularFile(script, io);
  if (!real || !/\.(?:mjs|cjs|js)$/i.test(real.filename)) return null;
  return packageForEntry(real.filename, provider, io);
}
/** Validate declared metadata without importing the entry or Agent account settings. */
export async function knownNodeScript(script: string, provider: AgentProvider) {
  return (await packageForScript(script, provider))?.script ?? null;
}
async function wrapperTargetFromScript(
  filename: string,
  provider: AgentProvider,
  platform: NodeJS.Platform,
  io?: IO,
) {
  const text = await boundedText(filename, 65536, io);
  if (!text) return null;
  const expression =
    /["'](?:%dp0%|%~dp0|\$basedir)[\\/]?(?:global[\\/]\d+[\\/])?([^"'\r\n]+?\.(?:mjs|cjs|js|exe))["']/gi;
  const candidates = new Set<string>();
  for (const match of text.matchAll(expression)) {
    const raw = match[0].slice(1, -1).replace(/^(?:%dp0%|%~dp0|\$basedir)[\\/]?/i, '');
    candidates.add(raw);
  }
  const psJoinExpression =
    /Join-Path\s+\$PSScriptRoot\s+['"]([^'"\r\n]+?\.(?:mjs|cjs|js|exe))['"]/gi;
  for (const match of text.matchAll(psJoinExpression)) {
    if (match[1]) candidates.add(match[1]);
  }
  for (const raw of candidates) {
    const relative = raw.replace(/[\\/]/g, path.sep);
    if (relative.split(path.sep).some((part) => part === '..' || /[$%\x00-\x1f]/.test(part)))
      continue;
    const found = await packageForEntry(path.join(path.dirname(filename), relative), provider, io);
    if (found) return found;
  }
  return null;
}
async function minimaxBundledNodeForScript(
  scriptPath: string,
  platform: NodeJS.Platform,
  io?: IO,
): Promise<string | null> {
  // Windows `.mcode-launcher.cmd` or POSIX `.mcode-launcher` (`node=...`), read without executing.
  const node = await minimaxLauncherNodeForScript(scriptPath, platform, (candidate, limit) =>
    boundedText(candidate, limit, io),
  );
  return node && (await nativeFile(node, platform, io)) ? node : null;
}

/** Resolve an explicitly selected installation directory, executable or npm launcher. */
export async function resolveAgentLocation(provider: AgentProvider, location: string) {
  if (!absolutePath(location)) return null;
  const stat = await fs.stat(location).catch(() => null);
  if (!stat) return null;
  if (stat.isDirectory()) {
    const report = await discoverLocalAgents(
      { providers: [provider], additional_directories: [location] },
      { environment: {}, include_default_directories: false },
    );
    const supported = [
      ...new Map(
        report.candidates
          .filter((candidate) => candidate.supported && candidate.profile_draft)
          .map((candidate) => [candidate.installation_id, candidate]),
      ).values(),
    ];
    const selectedRoot = await fs.realpath(location).catch(() => null);
    const declared = selectedRoot
      ? supported.filter(
          (candidate) =>
            candidate.metadata &&
            key(candidate.installation_root, process.platform) ===
              key(selectedRoot, process.platform),
        )
      : [];
    // A declared package/workspace owns this directory; recursive matches must otherwise be unique.
    // Incomplete coverage cannot establish uniqueness among child installations.
    const selected =
      declared.length === 1
        ? declared[0]
        : declared.length === 0 && report.scan.complete && supported.length === 1
          ? supported[0]
          : null;
    const draft = selected?.profile_draft;
    return draft ? { executable: draft.executable, executable_args: draft.executable_args } : null;
  }
  if (provider === 'dsh' && process.platform === 'darwin') {
    const gui = location.endsWith(path.sep + DSH_DESKTOP_GUI);
    const launcher = gui ? path.join(location, '..', '..', '..', DSH_DESKTOP_LAUNCHER) : location;
    const desktop = await resolveDshDesktopLauncher(launcher);
    if (desktop || gui) return desktop ? { executable: desktop.executable, executable_args: [] as string[] } : null;
  }
  const native = await nativeFile(location, process.platform);
  // Validate the real target, but retain the selected launcher. Managed native
  // installers move this alias when updating and may remove its old target.
  // realpath is an installation/deduplication identity, not a launch binding.
  if (native) {
    const siblings = await fs.readdir(path.dirname(native)).then(
      (list) => new Set(list.map((name) => name.toLowerCase())),
      () => undefined,
    );
    if (discoveryAdapter(provider).isExcludedBinary(native, siblings)) return null;
    return { executable: path.resolve(location), executable_args: [] as string[] };
  }
  if (provider === 'hermes' && process.platform !== 'win32') {
    const script = await shebangScriptFile(location, process.platform);
    if (script && /^hermes(?:-acp)?$/i.test(path.basename(location)) && !discoveryAdapter(provider).isExcludedBinary(script)) {
      return { executable: path.resolve(location), executable_args: [] as string[] };
    }
  }
  if (provider === 'minimax' && process.platform !== 'win32') {
    const file = await regularFile(location);
    if (file && path.basename(file.filename) === 'mcode') {
      const script = await minimaxScriptForPosixShim(file.filename, (candidate, limit) =>
        boundedText(candidate, limit),
      );
      if (script && (await packageForScript(script, provider))) {
        return { executable: path.resolve(location), executable_args: [] as string[] };
      }
    }
  }
  const extensionless = !/\.[^\\/]+$/.test(location);
  const wrapperLike =
    /\.(?:cmd|ps1|bat)$/i.test(location) ||
    (process.platform === 'win32' && extensionless);
  const found = wrapperLike
    ? await wrapperTargetFromScript(location, provider, process.platform)
    : (await packageForScript(location, provider)) ??
      (extensionless ? await wrapperTargetFromScript(location, provider, process.platform) : null);
  if (!found) return null;
  if (/\.(?:mjs|cjs|js)$/i.test(found.script)) {
    const runtimeNode =
      provider === 'minimax'
        ? (await minimaxBundledNodeForScript(found.script, process.platform)) ?? process.execPath
        : process.execPath;
    return { executable: runtimeNode, executable_args: [found.script] };
  }
  const targetNative = await nativeFile(found.script, process.platform);
  return targetNative ? { executable: targetNative, executable_args: [] as string[] } : null;
}

const skipChildren = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '.crossnode',
  '.venv',
  'venv',
  'dist',
  'build',
  'coverage',
  '$Recycle.Bin',
  'System Volume Information',
]);
function segmentPattern(value: string) {
  return new RegExp(
    '^' +
      value
        .split('*')
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*') +
      '$',
  );
}
function relativePattern(value: string) {
  if (!value || absolutePath(value) || /[\x00-\x1f\x7f]/.test(value)) return null;
  const parts = value
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part && part !== '.');
  return parts.some((part) => part === '..' || /[?{}[\]]/.test(part)) ? null : parts;
}
function matchesPattern(parts: string[], target: string[]): boolean {
  if (!parts.length) return !target.length;
  if (parts[0] === '**')
    return (
      matchesPattern(parts.slice(1), target) ||
      (target.length > 0 && matchesPattern(parts, target.slice(1)))
    );
  return (
    target.length > 0 &&
    segmentPattern(parts[0]).test(target[0]) &&
    matchesPattern(parts.slice(1), target.slice(1))
  );
}
function managedNativeRoot(provider: AgentProvider, filename: string) {
  return discoveryAdapter(provider).managedNativeRoot(filename) ?? path.dirname(filename);
}
function managedPackageRoot(root: string) {
  const normalized = root.replace(/\\/g, '/');
  const pnpm = /^(.*)\/node_modules\/\.pnpm\/[^/]+\/node_modules\/(.+)$/.exec(normalized);
  if (pnpm) return path.normalize(pnpm[1] + '/node_modules/' + pnpm[2]);
  const volta =
    /^(.*\/tools\/image\/packages\/(?:@[^/]+\/)?[^/]+)\/[^/]+(?:\/node_modules\/(?:@[^/]+\/)?[^/]+)?$/.exec(
      normalized,
    );
  return volta ? path.normalize(volta[1]) : root;
}
function candidateRichness(candidate: AgentDiscoveryCandidate) {
  return (
    (candidate.supported ? 1000 : 0) +
    (candidate.metadata ? 100 : 0) +
    (candidate.version ? 50 : 0) +
    (candidate.sources.includes('path') ? 30 : 0) +
    (candidate.sources.includes('package_manager') ? 20 : 0) +
    (candidate.sources.includes('registered_location') ? 10 : 0)
  );
}
function underPrefix(target: string | null | undefined, prefix: string, platform: NodeJS.Platform) {
  if (!target) return false;
  // Both sides are resolved with the host `path`, so the separator must be the host's too
  // (the `platform` argument may be simulated in cross-platform discovery tests).
  const a = key(path.resolve(target), platform);
  const b = key(path.resolve(prefix), platform);
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}
function consolidateCandidates(
  raw: AgentDiscoveryCandidate[],
  platform: NodeJS.Platform,
): AgentDiscoveryCandidate[] {
  // 1. Merge duplicate supported entries that launch the exact same executable + arguments.
  const byLaunch = new Map<string, AgentDiscoveryCandidate>();
  const unsupported: AgentDiscoveryCandidate[] = [];
  for (const candidate of raw) {
    if (!candidate.supported || !candidate.executable) {
      unsupported.push(candidate);
      continue;
    }
    const launchKey = key(
      JSON.stringify([
        candidate.provider,
        path.resolve(candidate.executable),
        candidate.executable_args.map((arg) => (absolutePath(arg) ? path.resolve(arg) : arg)),
      ]),
      platform,
    );
    const prior = byLaunch.get(launchKey);
    if (!prior) {
      byLaunch.set(launchKey, candidate);
      continue;
    }
    const preferred = candidateRichness(candidate) > candidateRichness(prior) ? candidate : prior;
    const secondary = preferred === candidate ? prior : candidate;
    byLaunch.set(launchKey, {
      ...preferred,
      version: preferred.version ?? secondary.version,
      version_source: preferred.version_source ?? secondary.version_source,
      metadata: preferred.metadata ?? secondary.metadata,
      detected_paths: [...new Set([...preferred.detected_paths, ...secondary.detected_paths])],
      sources: [...new Set([...preferred.sources, ...secondary.sources])],
    });
  }
  const supported = [...byLaunch.values()];
  // 2. Absorb shadowed UNSUPPORTED_WRAPPER shims (e.g. npm/claude.cmd or node_modules/.bin/codex.cmd)
  // when a supported installation for the same provider already exists under the same prefix.
  const keptUnsupported: AgentDiscoveryCandidate[] = [];
  for (const candidate of unsupported) {
    if (candidate.reason === 'UNSUPPORTED_WRAPPER') {
      const wrapperDir = candidate.installation_root;
      const basePrefix =
        key(path.basename(wrapperDir), platform) === '.bin'
          ? path.dirname(wrapperDir)
          : wrapperDir;
      const owner = supported.find(
        (item) =>
          item.provider === candidate.provider &&
          (underPrefix(item.installation_root, basePrefix, platform) ||
            underPrefix(item.executable, basePrefix, platform) ||
            underPrefix(item.executable_args[0], basePrefix, platform)),
      );
      if (owner) {
        owner.detected_paths = [...new Set([...owner.detected_paths, ...candidate.detected_paths])];
        owner.sources = [...new Set([...owner.sources, ...candidate.sources])];
        continue;
      }
    }
    keptUnsupported.push(candidate);
  }
  return [...supported, ...keptUnsupported];
}

/** Filesystem-only discovery, with cancellable I/O and cooperative yielding instead of count caps. */
export async function discoverLocalAgents(
  input: AgentDiscoveryOptions = {},
  context: DiscoveryEnvironment = {},
): Promise<AgentDiscoveryReport> {
  const options = agentDiscoverySchema.parse(input);
  const selected = new Set(options.providers ?? providers);
  const platform = context.platform ?? process.platform;
  const nodeId = context.node_id ?? options.node_id ?? 'local';
  const environment = context.environment ?? process.env;
  const home = context.home ?? os.homedir();
  const candidates = new Map<string, AgentDiscoveryCandidate>();
  const priorities = new Map<string, number>();
  type Directory = { directory: string; sources: Set<DiscoverySource>; children: number };
  const directories = new Map<string, Directory>();
  const queue: Directory[] = [];
  let scanIndex = -1;
  let observationSources: Set<DiscoverySource> | null = null;
  const scan: AgentDiscoveryReport['scan'] = {
    phase: 'searching',
    complete: false,
    directories_checked: 0,
    directories_queued: 0,
    directory_limit: null,
    candidate_limit: null,
    truncated: false,
    ignored_relative_directories: 0,
    unreadable_directories: 0,
    unreadable_files: 0,
    metadata_errors: 0,
  };
  const snapshot = (): AgentDiscoveryReport => {
    const raw = [...candidates.values()].map((candidate) => ({
      ...candidate,
      sources: [...candidate.sources],
      detected_paths: [...candidate.detected_paths],
      executable_args: [...candidate.executable_args],
      requires_configuration: [...candidate.requires_configuration],
    }));
    const list = consolidateCandidates(raw, platform);
    return {
      node_id: nodeId,
      execution_user: context.execution_user ?? null,
      platform,
      checked_at: new Date().toISOString(),
      candidates: list,
      providers: providers
        .filter((provider) => selected.has(provider))
        .map((provider) => {
          const matches = list.filter((candidate) => candidate.provider === provider);
          const supported = matches.filter((candidate) => candidate.supported);
          return {
            provider,
            found: supported.length > 0,
            candidate_ids: matches.map((candidate) => candidate.candidate_id),
            manual_input_required: supported.length === 0 && scan.phase !== 'searching',
            manual_reason: supported.length
              ? null
              : !scan.complete
                ? 'SCAN_INCOMPLETE'
                : matches.some((candidate) => candidate.preparation_required)
                  ? 'INSTALLATION_REQUIRES_PREPARATION'
                  : matches.length
                    ? 'UNSUPPORTED_DISCOVERED_WRAPPER'
                    : 'NOT_FOUND_IN_SEARCH_LOCATIONS',
            configuration_required: matches.some(
              (candidate) => candidate.requires_configuration.length > 0,
            ),
          };
        }),
      scan: { ...scan, directories_queued: queue.length },
      execution_performed: false,
      model_called: false,
      authentication_checked: false,
      automatic_registration: false,
      configuration_imported: false,
    };
  };
  let lastProgress = 0;
  const publish = (force = false) => {
    if (context.onProgress && (force || Date.now() - lastProgress >= 250)) {
      lastProgress = Date.now();
      try {
        context.onProgress(snapshot());
      } catch {
        /* Observer errors do not invalidate filesystem results. */
      }
    }
  };
  let operations = 0;
  const io: IO = {
    async before() {
      if (context.signal?.aborted) throw cancelled;
      if (++operations % 32 === 0) {
        publish();
        await yieldImmediate();
      }
      if (context.signal?.aborted) throw cancelled;
    },
    async wait(operation) {
      const signal = context.signal;
      if (!signal) return operation;
      if (signal.aborted) {
        void operation.catch(() => {});
        throw cancelled;
      }
      let abort: () => void = () => {};
      const interruption = new Promise<never>((_, reject) => {
        abort = () => reject(cancelled);
        signal.addEventListener('abort', abort, { once: true });
      });
      try {
        return await Promise.race([operation, interruption]);
      } finally {
        signal.removeEventListener('abort', abort);
      }
    },
    error(kind) {
      if (kind === 'directory') scan.unreadable_directories++;
      else if (kind === 'file') scan.unreadable_files++;
      else scan.metadata_errors++;
    },
  };
  const add = (value: string, source: DiscoverySource, children = 0, immediate = false) => {
    const directory = value.trim().replace(/^"(.*)"$/, '$1');
    if (!directory) return;
    if (!absolutePath(directory)) {
      scan.ignored_relative_directories++;
      return;
    }
    const normalized = path.normalize(directory);
    const identity = key(normalized, platform);
    const prior = directories.get(identity);
    if (prior) {
      prior.sources.add(source);
      prior.children = Math.max(prior.children, children);
      return;
    }
    const entry = { directory: normalized, sources: new Set([source]), children };
    directories.set(identity, entry);
    if (immediate && scanIndex >= 0) queue.splice(scanIndex + 1, 0, entry);
    else queue.push(entry);
  };
  const directoryCache = new Map<string, Promise<Map<string, Dirent> | null>>();
  const entriesAt = (directory: string) => {
    const identity = key(path.normalize(directory), platform);
    let result = directoryCache.get(identity);
    if (!result) {
      result = read(() => fs.readdir(directory, { withFileTypes: true }), 'directory', io).then(
        (entries) =>
          entries ? new Map(entries.map((entry) => [key(entry.name, platform), entry])) : null,
      );
      directoryCache.set(identity, result);
    }
    return result;
  };
  const hasPath = async (directory: string, relative: string) => {
    let current = directory;
    for (const segment of relative.split(/[\\/]/).filter(Boolean)) {
      if (segment === '..') {
        current = path.dirname(current);
        continue;
      }
      const entries = await entriesAt(current);
      if (!entries?.has(key(segment, platform))) return false;
      current = path.join(current, segment);
    }
    return true;
  };
  const metadataCache = new Map<string, Promise<PackageMetadata | null>>();
  const metadataAt = (directory: string) => {
    const identity = key(path.normalize(directory), platform);
    let result = metadataCache.get(identity);
    if (!result) {
      result = entriesAt(directory).then((entries) =>
        entries?.has('package.json') ? packageMetadata(directory, io) : null,
      );
      metadataCache.set(identity, result);
    }
    return result;
  };
  const workspaceCache = new Map<string, Promise<string[]>>();
  const workspacesAt = (directory: string) => {
    const identity = key(path.normalize(directory), platform);
    let result = workspaceCache.get(identity);
    if (!result) {
      result = (async () => {
        const metadata = await metadataAt(directory);
        if (metadata?.workspaces.length) return metadata.workspaces;
        if (!(await entriesAt(directory))?.has('pnpm-workspace.yaml')) return [];
        const text = await boundedText(path.join(directory, 'pnpm-workspace.yaml'), 262144, io);
        if (!text) return [];
        try {
          const { parseDocument } = await import('yaml');
          const document = parseDocument(text);
          if (document.errors.length) {
            io.error('metadata');
            return [];
          }
          return stringList(document.toJS({ maxAliasCount: 20 })?.packages);
        } catch {
          io.error('metadata');
          return [];
        }
      })();
      workspaceCache.set(identity, result);
    }
    return result;
  };
  const expand = async (root: string, pattern: string, source: DiscoverySource) => {
    if (pattern.startsWith('!')) return;
    const parts = relativePattern(pattern);
    if (!parts) {
      io.error('metadata');
      return;
    }
    const walk = async (directory: string, index: number, depth: number): Promise<void> => {
      await io.before();
      if (index === parts.length) {
        add(directory, source);
        return;
      }
      const part = parts[index];
      if (!part.includes('*')) {
        await walk(path.join(directory, part), index + 1, depth);
        return;
      }
      if (part === '**') await walk(directory, index + 1, depth);
      const entries = await entriesAt(directory);
      for (const entry of entries?.values() ?? []) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || skipChildren.has(entry.name))
          continue;
        if (part === '**') {
          if (depth >= (options.search === 'expanded' ? 8 : 4)) {
            scan.truncated = true;
            continue;
          }
          await walk(path.join(directory, entry.name), index, depth + 1);
        } else if (segmentPattern(part).test(entry.name))
          await walk(path.join(directory, entry.name), index + 1, depth);
      }
    };
    await walk(root, 0, 0);
  };
  const workspaceRoot = async (metadata: PackageMetadata) => {
    if (metadata.root.split(path.sep).includes('node_modules'))
      return managedPackageRoot(metadata.root);
    let directory = path.dirname(metadata.root);
    while (directory !== path.dirname(directory)) {
      const relative = path.relative(directory, metadata.root).split(path.sep);
      for (const pattern of await workspacesAt(directory)) {
        const parts = relativePattern(pattern);
        if (parts && !pattern.startsWith('!') && matchesPattern(parts, relative)) return directory;
      }
      directory = path.dirname(directory);
    }
    return managedPackageRoot(metadata.root);
  };
  let node: string | null = null;
  const put = (
    provider: AgentProvider,
    root: string,
    detected: string,
    source: DiscoverySource,
    details: {
      executable: string | null;
      args: string[];
      reason: Reason;
      metadata?: PackageMetadata;
      preparation?: boolean;
      stable?: boolean;
      pathVersion?: string | null;
    },
  ) => {
    const adapter = discoveryAdapter(provider);
    const identity = key(JSON.stringify({ node_id: nodeId, provider, root }), platform);
    const installationId =
      'installation-' + createHash('sha256').update(identity).digest('hex').slice(0, 20);
    const platformSupported = adapter.supportsPlatform(platform, nodeId);
    const supported = details.executable !== null && platformSupported;
    const required =
      adapter.requiresConfiguration.length && (supported || !!details.metadata)
        ? [...adapter.requiresConfiguration]
        : [];
    const candidate: AgentDiscoveryCandidate = {
      candidate_id:
        nodeId +
        '-' +
        provider +
        '-' +
        createHash('sha256').update(identity).digest('hex').slice(0, 16),
      installation_id: installationId,
      installation_root: root,
      provider,
      name: adapter.label,
      node_id: nodeId,
      executable: details.executable,
      executable_args: details.args,
      detected_paths: [detected],
      sources: [...(observationSources ?? [source])],
      confidence: details.metadata ? 'package_metadata' : supported ? 'filename' : 'unsupported',
      supported,
      adoptable: supported && required.length === 0,
      reason: !platformSupported ? 'UNSUPPORTED_PLATFORM' : supported && provider === 'dsh' ? 'DSH_CONFIGURATION_REQUIRED' : details.reason,
      requires_configuration: required,
      preparation_required: details.preparation ?? false,
      version: details.metadata?.version ?? details.pathVersion ?? null,
      version_source: details.metadata?.version ? 'package_metadata' : null,
      metadata: details.metadata
        ? { package_name: details.metadata.name, package_json: details.metadata.filename }
        : null,
      version_checked: false,
      authentication_checked: false,
      model_verified: false,
      profile_draft: supported && details.executable
        ? {
            name: adapter.label,
            node_id: nodeId,
            provider,
            executable: details.executable,
            executable_args: details.args,
            environment_keys: [],
            web_search: 'disabled',
          }
        : null,
    };
    const stableAlias = !details.metadata && !!details.stable;
    const stableRoot =
      !details.metadata &&
      !stableAlias &&
      key(path.dirname(detected), platform) === key(root, platform);
    const priority =
      (supported ? 100 : 0) +
      (stableAlias ? 80 : stableRoot ? 40 : 0) +
      (source === 'path' ? 30 : source === 'registered_location' ? 20 : 0) +
      (details.metadata ? 5 : 0);
    const prior = candidates.get(installationId);
    if (prior) {
      const replace = priority > (priorities.get(installationId) ?? 0);
      candidates.set(installationId, {
        ...(replace ? candidate : prior),
        version: (replace ? candidate.version : prior.version) ?? (replace ? prior.version : candidate.version),
        detected_paths: [...new Set([...prior.detected_paths, detected])],
        sources: [...new Set([...prior.sources, ...candidate.sources])],
      });
      if (replace) priorities.set(installationId, priority);
    } else {
      candidates.set(installationId, candidate);
      priorities.set(installationId, priority);
    }
  };
  const inspectPackage = async (
    metadata: PackageMetadata,
    source: DiscoverySource,
    detected?: string,
  ) => {
    const provider = providers.find(
      (provider) => selected.has(provider) && discoveryAdapter(provider).packages.has(metadata.name),
    );
    if (!provider) return;
    const root = await workspaceRoot(metadata);
    const entries = packageEntries(metadata, provider);
    if (!entries.length) {
      put(provider, root, detected ?? metadata.filename, source, {
        executable: null,
        args: [],
        reason: 'UNRECOGNIZED_NODE_PACKAGE',
        metadata,
      });
      return;
    }
    for (const entry of entries) {
      const file = await regularFile(entry, io);
      const javascript = file && /\.(?:mjs|cjs|js)$/i.test(file.filename);
      const sourceOnly = file && /\.(?:mts|cts|ts)$/i.test(file.filename);
      const native = file && !javascript ? await nativeFile(file.filename, platform, io) : null;
      const workspace =
        root !== managedPackageRoot(metadata.root) &&
        !metadata.root.split(path.sep).includes('node_modules');
      const launchEntry = workspace
        ? entry
        : path.join(metadata.launch_root, path.relative(metadata.root, entry));
      const runtimeNode =
        javascript && provider === 'minimax'
          ? (await minimaxBundledNodeForScript(launchEntry, platform, io)) ?? node
          : node;
      const executable = javascript ? runtimeNode : native;
      put(provider, root, detected ?? file?.filename ?? metadata.filename, source, {
        executable: executable || null,
        args: javascript && runtimeNode ? [launchEntry] : [],
        metadata,
        reason:
          !file || sourceOnly
            ? 'BUILD_REQUIRED'
            : javascript
              ? runtimeNode
                ? 'KNOWN_NODE_PACKAGE'
                : 'NODE_RUNTIME_UNAVAILABLE'
              : native
                ? 'NATIVE_FILENAME_ONLY'
                : 'UNRECOGNIZED_NODE_PACKAGE',
        preparation: !file || !!sourceOnly,
      });
    }
  };
  const inspectFile = async (
    filename: string,
    provider: AgentProvider,
    source: DiscoverySource,
  ) => {
    const file = await regularFile(filename, io);
    if (!file) return;
    const adapter = discoveryAdapter(provider);
    if (provider === 'dsh' && platform === 'darwin') {
      const desktop = await read(() => resolveDshDesktopLauncher(file.filename, platform), 'file', io);
      if (desktop) {
        put(provider, desktop.root, filename, source, {
          executable: desktop.executable, args: [], reason: 'NATIVE_FILENAME_ONLY', pathVersion: desktop.version,
        });
        return;
      }
    }
    const native = await nativeFile(filename, platform, io);
    if (native) {
      const siblingEntries = await entriesAt(path.dirname(native));
      const siblingNames = siblingEntries ? new Set(siblingEntries.keys()) : undefined;
      if (adapter.isExcludedBinary(native, siblingNames)) return;
      const packaged = await packageForEntry(native, provider, io);
      if (packaged) {
        await inspectPackage(packaged.metadata, source, filename);
        return;
      }
      put(provider, managedNativeRoot(provider, native), filename, source, {
        executable: path.resolve(filename),
        args: [],
        reason: 'NATIVE_FILENAME_ONLY',
        stable: key(path.resolve(filename), platform) !== key(native, platform),
        pathVersion: adapter.versionFromPath(native) ?? adapter.versionFromPath(filename),
      });
      return;
    }
    if (provider === 'hermes' && platform !== 'win32') {
      const script = await shebangScriptFile(filename, platform, io);
      if (script && /^hermes(?:-acp)?$/i.test(path.basename(filename))) {
        const siblingEntries = await entriesAt(path.dirname(script));
        const siblingNames = siblingEntries ? new Set(siblingEntries.keys()) : undefined;
        if (adapter.isExcludedBinary(script, siblingNames)) return;
        put(provider, managedNativeRoot(provider, script), filename, source, {
          executable: path.resolve(filename),
          args: [],
          reason: 'NATIVE_FILENAME_ONLY',
          stable: key(path.resolve(filename), platform) !== key(script, platform),
          pathVersion: adapter.versionFromPath(script) ?? adapter.versionFromPath(filename),
        });
        return;
      }
    }
    if (provider === 'minimax' && platform !== 'win32' && path.basename(file.filename) === 'mcode') {
      const script = await minimaxScriptForPosixShim(file.filename, (candidate, limit) =>
        boundedText(candidate, limit, io),
      );
      const match = script ? await packageForScript(script, provider, io) : null;
      if (match) {
        const runtimeNode = (await minimaxBundledNodeForScript(script!, platform, io)) ?? node;
        put(provider, path.dirname(path.dirname(file.filename)), filename, source, {
          executable: runtimeNode ? path.resolve(filename) : null,
          args: [],
          metadata: match.metadata,
          reason: runtimeNode ? 'KNOWN_NODE_PACKAGE' : 'NODE_RUNTIME_UNAVAILABLE',
          stable: true,
        });
        return;
      }
    }
    const extensionless = !/\.[^\\/]+$/.test(filename);
    const wrapperLike =
      /\.(?:cmd|ps1|bat)$/i.test(filename) ||
      (platform === 'win32' && extensionless);
    const match = wrapperLike
      ? await wrapperTargetFromScript(file.filename, provider, platform, io)
      : (await packageForScript(file.filename, provider, io)) ??
        (extensionless
          ? await wrapperTargetFromScript(file.filename, provider, platform, io)
          : null);
    if (match) await inspectPackage(match.metadata, source, filename);
    else
      put(provider, path.dirname(file.filename), filename, source, {
        executable: null,
        args: [],
        reason: 'UNSUPPORTED_WRAPPER',
      });
  };
  publish(true);
  try {
    node = await nativeFile(context.node_executable ?? process.execPath, platform, io);
    for (const seed of discoverySeeds({
      platform,
      environment,
      home,
      defaults: context.include_default_directories !== false,
      expanded: options.search === 'expanded',
      additional: options.additional_directories ?? [],
      projects: context.project_directories ?? [],
      providers: selected,
    })) {
      await io.before();
      if (seed.pattern && absolutePath(seed.directory))
        await expand(seed.directory, seed.pattern, seed.source);
      else add(seed.directory, seed.source, seed.children);
    }
    for (const known of context.known_locations ?? []) {
      if (!selected.has(known.provider)) continue;
      const script = known.executable_args?.find(
        (argument) => absolutePath(argument) && /\.(?:mjs|cjs|js)$/i.test(argument),
      );
      if (!script && !absolutePath(known.executable)) continue;
      if (script) await inspectFile(script, known.provider, 'registered_location');
      else if (!/^(?:node|electron)(?:\.exe)?$/i.test(path.basename(known.executable)))
        await inspectFile(known.executable, known.provider, 'registered_location');
      if (absolutePath(known.executable))
        add(path.dirname(known.executable), 'registered_location');
    }
    for (let index = 0; index < queue.length; index++) {
      scanIndex = index;
      await io.before();
      const { directory, sources, children } = queue[index];
      const entries = await entriesAt(directory);
      if (!entries) continue;
      scan.directories_checked++;
      const metadata = await metadataAt(directory);
      observationSources = sources;
      const source = sources.has('path')
        ? 'path'
        : sources.has('registered_location')
          ? 'registered_location'
          : [...sources][0];
      {
        if (metadata) await inspectPackage(metadata, source);
        if (platform === 'darwin' && selected.has('dsh') && /\.app$/i.test(directory))
          await inspectFile(path.join(directory, DSH_DESKTOP_LAUNCHER), 'dsh', source);
        for (const provider of providers.filter((provider) => selected.has(provider))) {
          const adapter = discoveryAdapter(provider);
          for (const name of adapter.binaries)
            for (const suffix of platform === 'win32'
              ? ['.exe', '.cmd', '.ps1', '.bat', '']
              : ['']) {
              if (entries.has(key(name + suffix, platform)))
                await inspectFile(path.join(directory, name + suffix), provider, source);
            }
          const prefixes = [
            'node_modules',
            'lib/node_modules',
            ...(path.basename(directory) === 'bin' ? ['../lib/node_modules'] : []),
          ];
          for (const packageName of adapter.packages)
            for (const prefix of prefixes) {
              if (!(await hasPath(directory, prefix + '/' + packageName))) continue;
              const nested = await metadataAt(
                path.join(directory, prefix, ...packageName.split('/')),
              );
              if (nested) await inspectPackage(nested, source);
            }
        }
        for (const pattern of [...(await workspacesAt(directory))].sort())
          await expand(directory, pattern, source);
      }
      if (
        sources.has('additional_directory') ||
        sources.has('project_directory') ||
        sources.has('project_parent')
      )
        for (const provider of providers.filter((provider) => selected.has(provider))) {
          for (const relative of discoveryAdapter(provider).directScriptEntries) {
            if (!(await hasPath(directory, relative))) continue;
            const found = await packageForScript(path.join(directory, relative), provider, io);
            if (found) await inspectPackage(found.metadata, source, path.join(directory, relative));
          }
        }
      if (children > 0) {
        for (const entry of [...entries.values()].reverse())
          if (entry.isDirectory() && !entry.isSymbolicLink() && !skipChildren.has(entry.name))
            for (const source of sources)
              add(
                path.join(directory, entry.name),
                source,
                children - 1,
                source === 'project_parent',
              );
      }
      if (selected.has('claude') && /[\\/]claude[\\/]versions$/i.test(directory)) {
        const claude = discoveryAdapter('claude');
        for (const entry of entries.values())
          if (entry.isFile()) {
            const filename = path.join(directory, entry.name);
            const native = await nativeFile(filename, platform, io);
            if (native && !claude.isExcludedBinary(native))
              for (const source of sources)
                put('claude', managedNativeRoot('claude', native), filename, source, {
                  executable: filename,
                  args: [],
                  reason: 'NATIVE_FILENAME_ONLY',
                  pathVersion: claude.versionFromPath(native) ?? claude.versionFromPath(filename),
                });
          }
      }
      observationSources = null;
      publish();
    }
    scan.phase = 'complete';
    scan.complete =
      !scan.truncated &&
      !scan.unreadable_directories &&
      !scan.unreadable_files &&
      !scan.metadata_errors;
  } catch (error) {
    if (error !== cancelled) throw error;
    scan.phase = 'cancelled';
    scan.complete = false;
  }
  publish(true);
  return snapshot();
}
