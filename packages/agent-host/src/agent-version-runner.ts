import * as fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { resolveAgentExecutableUpdate } from './agent-executable-update.ts';
import { resolveZcodeLaunchExecutable } from './zcode-credentials.ts';

async function isRegularFile(target: string): Promise<boolean> {
  try {
    const stat = await fs.stat(target);
    return stat.isFile();
  } catch {
    return false;
  }
}

/** Lightweight Windows `.cmd` wrapper unwrapper for `mcode.cmd` / `.mcode-launcher.cmd`
 * without pulling heavy runtime/schema modules into the SSH version-probe bundle. */
async function resolveMinimaxCmdLaunch(
  executable: string,
  executableArgs: string[],
  depth = 0,
): Promise<{ executable: string; executableArgs: string[] }> {
  if (depth > 3 || !/\.cmd$/i.test(executable)) return { executable, executableArgs };
  const dir = path.dirname(executable);
  let text = '';
  try {
    const stat = await fs.lstat(executable);
    if (!stat.isFile() || stat.size > 65536) return { executable, executableArgs };
    text = await fs.readFile(executable, 'utf8');
  } catch {
    return { executable, executableArgs };
  }
  const expand = (raw: string) => {
    const cleaned = raw.replace(/^["']|["']$/g, '').trim();
    if (!cleaned) return null;
    const expanded = cleaned.replace(/^(?:%~dp0|%dp0%)[\\/]?/i, dir + path.sep);
    if (/[%$*\x00-\x1f]/.test(expanded)) return null;
    return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(dir, expanded);
  };
  const jsMatch = text.match(/["']((?:%~dp0|%dp0%|[A-Za-z]:[\\/])[^"'\r\n]+?\.(?:mjs|cjs|js))["']/i);
  if (jsMatch) {
    const script = expand(jsMatch[1]!);
    if (script && (await isRegularFile(script))) {
      return { executable: process.execPath, executableArgs: [script] };
    }
  }
  const exeMatches = text.matchAll(/["']((?:%~dp0|%dp0%|[A-Za-z]:[\\/])[^"'\r\n]+?\.exe)["']/gi);
  for (const match of exeMatches) {
    const target = expand(match[1]!);
    if (
      target &&
      !/^(?:cmd|node|nodejs|powershell|pwsh)\.exe$/i.test(path.basename(target)) &&
      (await isRegularFile(target))
    ) {
      return { executable: target, executableArgs };
    }
  }
  const cmdMatches = text.matchAll(/["']((?:%~dp0|%dp0%|[A-Za-z]:[\\/])[^"'\r\n]+?\.cmd)["']/gi);
  for (const match of cmdMatches) {
    const nextCmd = expand(match[1]!);
    if (nextCmd && nextCmd.toLowerCase() !== executable.toLowerCase() && (await isRegularFile(nextCmd))) {
      const nested = await resolveMinimaxCmdLaunch(nextCmd, executableArgs, depth + 1);
      if (nested.executable !== nextCmd) return nested;
    }
  }
  for (const candidate of [
    path.join(dir, 'mcode.exe'),
    path.join(dir, 'current', 'mcode.exe'),
    path.join(dir, '..', 'current', 'mcode.exe'),
    path.join(dir, '..', 'mcode.exe'),
  ]) {
    if (await isRegularFile(candidate)) return { executable: path.resolve(candidate), executableArgs };
  }
  return { executable, executableArgs };
}

// Keep this entry dependency-light: a settings version check must not transfer account/config code.
try {
  const encoded = process.argv[3] ?? '';
  if (process.argv[2] !== '--executable-base64' || !/^[A-Za-z0-9+/=]{1,24000}$/.test(encoded))
    throw new Error('Invalid version input.');
  const input = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  const absolute = (value: unknown): value is string =>
    typeof value === 'string' &&
    value.length <= 4096 &&
    !/[\x00-\x1f\x7f]/.test(value) &&
    path.isAbsolute(value);
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some(
      (key) => !['provider', 'executable', 'executable_args'].includes(key),
    ) ||
    !['claude', 'codex', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok', 'hermes'].includes(input.provider) ||
    !absolute(input.executable) ||
    !Array.isArray(input.executable_args) ||
    input.executable_args.length > 1 ||
    input.executable_args.some((value: unknown) => !absolute(value) || !/\.[cm]?js$/i.test(value))
  )
    throw new Error('Invalid version input.');
  const selected = await resolveAgentExecutableUpdate(input);
  const launch =
    input.provider === 'minimax' && /\.cmd$/i.test(selected.executable)
      ? await resolveMinimaxCmdLaunch(selected.executable, input.executable_args)
      : input.provider === 'zcode' && /\.(?:cmd|bat|cjs|js|mjs)$/i.test(selected.executable)
        ? await resolveZcodeLaunchExecutable(selected.executable, input.executable_args)
        : { executable: selected.executable, executableArgs: input.executable_args };
  await new Promise<void>((resolve) => {
    execFile(
      launch.executable,
      [...launch.executableArgs, '--version'],
      {
        timeout: 10000,
        maxBuffer: 16384,
        windowsHide: true,
        encoding: 'utf8',
        ...(input.provider === 'antigravity'
          ? { env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } }
          : input.provider === 'minimax'
            ? { env: { ...process.env, MCODE_DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1' } }
            : {}),
      },
      (error, stdout) => {
        const version = stdout?.match(
          /\bv?(\d{1,4}\.\d{1,4}\.\d{1,4}(?:[-+][A-Za-z0-9.-]{1,60})?)\b/,
        )?.[1];
        if (!error && version) process.stdout.write(version + '\n');
        else process.exitCode = 1;
        resolve();
      },
    );
  });
} catch {
  // Do not echo arbitrary CLI output or invalid input, which could contain credentials.
  process.stderr.write('Agent version check failed.\n');
  process.exitCode = 1;
}
