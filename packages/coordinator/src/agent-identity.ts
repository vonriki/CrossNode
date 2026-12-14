import path from 'node:path';
import os from 'node:os';
import { realpathSync } from 'node:fs';
import { canonical } from '../../p0-host/src/hash.ts';
import type { AgentProfile } from '../../agent-host/src/profile.ts';
import { resolveAgentExecutable } from '../../agent-host/src/quota-executable.ts';
import { managedAgentInstallation } from '../../agent-host/src/agent-executable-update.ts';
import { minimaxDataDirectory } from '../../agent-host/src/minimax-account.ts';
import { zcodeDataDirectory } from '../../agent-host/src/zcode-account.ts';
import { grokHomeDirectory } from '../../agent-host/src/grok-account.ts';
import { hermesHomeDirectory } from '../../agent-host/src/hermes-account.ts';

export type AgentIdentityContext = {
  executable?: (profile: AgentProfile) => string | undefined;
};

/** Connection identity excludes display names, model defaults and mutable config hashes. */
export function agentConnectionIdentity(profile: AgentProfile, context: AgentIdentityContext = {}) {
  const local = profile.node_id === 'local';
  // Compare the same effective executable used by launches after a managed update.
  // The resolver preserves existing, ambiguous, remote and custom paths; stored profiles stay unchanged.
  const executable = resolveAgentExecutable(profile) ?? context.executable?.(profile);
  // A draft with an unresolved command is not enough evidence to merge two Agents.
  if (!executable || !(path.isAbsolute(executable) || /^[A-Za-z]:[\\/]/.test(executable)))
    return null;
  const windows = /^[A-Za-z]:[\\/]/.test(executable) || (local && process.platform === 'win32');
  const flavor = windows ? path.win32 : path.posix;
  const location = (value: string) => {
    let resolved = value;
    if (local) {
      try {
        resolved = realpathSync.native(value);
      } catch {}
    }
    let normalized = flavor.normalize(resolved);
    const root = flavor.parse(normalized).root;
    while (normalized.length > root.length && /[\\/]$/.test(normalized))
      normalized = normalized.slice(0, -1);
    return windows ? normalized.toLowerCase() : normalized;
  };
  const native = profile.native_config;
  const home =
    (process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME) ?? os.homedir();
  let auth: unknown;
  if (profile.provider === 'codex') {
    const selected = native?.kind === 'codex' ? native : undefined;
    auth = {
      kind: 'codex',
      home: selected?.home
        ? location(selected.home)
        : local
          ? location(process.env.CODEX_HOME ?? path.join(home, '.codex'))
          : null,
      profile: selected?.profile ?? null,
    };
  } else if (profile.provider === 'claude') {
    auth = {
      kind: 'claude',
      home:
        native?.kind === 'claude'
          ? location(native.config_dir)
          : local
            ? location(process.env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude'))
            : null,
    };
  } else if (profile.provider === 'antigravity') {
    const selected = native?.kind === 'antigravity' ? native : undefined;
    auth = {
      kind: 'antigravity',
      gemini_dir: selected?.gemini_dir
        ? location(selected.gemini_dir)
        : local
          ? location(path.join(home, '.gemini'))
          : null,
      app_data_dir: selected?.app_data_dir ?? 'crossnode',
    };
  } else if (profile.provider === 'minimax') {
    const selected = native?.kind === 'minimax' ? native : undefined;
    auth = {
      kind: 'minimax',
      data_dir: selected?.data_dir
        ? location(selected.data_dir)
        : local
          ? location(minimaxDataDirectory(selected ?? { kind: 'minimax' }, process.env))
          : null,
      profile: selected?.profile ?? null,
    };
  } else if (profile.provider === 'zcode') {
    const selected = native?.kind === 'zcode' ? native : undefined;
    auth = {
      kind: 'zcode',
      data_dir: selected?.data_dir
        ? location(selected.data_dir)
        : local
          ? location(zcodeDataDirectory(selected ?? { kind: 'zcode' }, process.env))
          : null,
      profile: selected?.profile ?? null,
    };
  } else if (profile.provider === 'grok') {
    const selected = native?.kind === 'grok' ? native : undefined;
    auth = {
      kind: 'grok',
      grok_home: selected?.grok_home
        ? location(selected.grok_home)
        : local
          ? location(grokHomeDirectory(selected ?? { kind: 'grok' }, process.env))
          : null,
    };
  } else if (profile.provider === 'hermes') {
    const selected = native?.kind === 'hermes' ? native : undefined;
    auth = {
      kind: 'hermes',
      hermes_home: selected?.hermes_home
        ? location(selected.hermes_home)
        : local
          ? location(hermesHomeDirectory(selected ?? { kind: 'hermes' }, process.env))
          : null,
    };
  } else {
    auth =
      native?.kind === 'dsh'
        ? {
            kind: 'dsh',
            source: native.home ? 'home' : 'file',
            location: location((native.home ?? native.provider_file)!),
            profile: native.home ? (native.profile ?? 'web') : null,
            provider: native.provider,
          }
        : { kind: 'dsh', provider: profile.dsh?.provider ?? 'deepseek-official' };
  }
  const normalizedExecutable = location(executable);
  // Managed Claude Code version paths and their stable launcher identify the
  // same installation, matching runtime-compatibility and agent-account.
  const managedClaude =
    profile.provider === 'claude' && !profile.executable_args.length
      ? managedAgentInstallation('claude', normalizedExecutable)
      : undefined;
  const canonicalExecutable = managedClaude
    ? windows
      ? managedClaude.stableExecutable.toLowerCase()
      : managedClaude.stableExecutable
    : normalizedExecutable;
  return canonical({
    node_id: profile.node_id,
    provider: profile.provider,
    executable: canonicalExecutable,
    executable_args: profile.executable_args.map(location),
    authentication: auth,
    environment_keys: profile.environment_keys
      .map((key) => (windows ? key.toUpperCase() : key))
      .sort(),
  });
}
