import type { ClientChannel, SFTPWrapper } from 'ssh2';
import { fail } from '../../contracts/src/index.ts';
import { Nodes, shellQuote } from './nodes.ts';

/** All remote commands use fixed scripts and quoted, validated arguments. */
export async function onboardingCommand(
  nodes: Nodes,
  nodeId: string,
  command: string,
  signal: AbortSignal,
  timeout = 15000,
  limit = 262144,
  stdin?: string | Buffer,
) {
  signal.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    let channel: ClientChannel | undefined,
      done = false;
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (error?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (error) {
        // Ask sshd to stop the active download/check before releasing its channel.
        // Closing a channel alone does not guarantee termination of a non-PTY process.
        try { channel?.signal?.('TERM'); } catch { /* The transport may already be gone. */ }
        channel?.close();
        channel?.destroy();
        reject(error);
      } else resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const abort = () =>
      finish(Object.assign(new Error('Onboarding cancelled'), { code: 'ONBOARDING_CANCELLED' }));
    const timer = setTimeout(
      () =>
        finish(
          Object.assign(new Error('Remote onboarding step timed out'), {
            code: 'ONBOARDING_TIMEOUT',
          }),
        ),
      timeout,
    );
    signal.addEventListener('abort', abort, { once: true });
    try {
      nodes.client(nodeId).exec(command, (error, stream) => {
        if (done) {
          stream?.close();
          stream?.destroy();
          return;
        }
        if (error) {
          finish(
            Object.assign(new Error('Remote onboarding channel failed'), {
              code: 'SSH_CHANNEL_FAILED',
            }),
          );
          return;
        }
        channel = stream;
        stream.on('data', (b: Buffer) => {
          size += b.length;
          if (size > limit)
            finish(
              Object.assign(new Error('Remote inspection output exceeded its bound'), {
                code: 'INVALID_REMOTE_INSPECTION',
              }),
            );
          else chunks.push(Buffer.from(b));
        });
        stream.stderr.on('data', (b: Buffer) => {
          size += b.length;
          if (size > limit)
            finish(
              Object.assign(new Error('Remote inspection output exceeded its bound'), {
                code: 'INVALID_REMOTE_INSPECTION',
              }),
            );
        });
        stream.on('error', () =>
          finish(
            Object.assign(new Error('Remote onboarding channel failed'), {
              code: 'SSH_CHANNEL_FAILED',
            }),
          ),
        );
        stream.once('close', (code: number | null) =>
          code === 0
            ? finish()
            : finish(
                Object.assign(new Error('Remote onboarding step failed'), {
                  code: 'REMOTE_STEP_FAILED',
                }),
              ),
        );
        if (stdin !== undefined) {
          try {
            stream.end?.(stdin);
          } catch {
            finish(
              Object.assign(new Error('Remote onboarding channel failed'), {
                code: 'SSH_CHANNEL_FAILED',
              }),
            );
          }
        }
      });
    } catch {
      finish(
        Object.assign(new Error('Remote onboarding channel failed'), {
          code: 'SSH_CHANNEL_FAILED',
        }),
      );
    }
  });
}
export function asUser(username: string, executionUser: string | undefined, script: string) {
  return (
    (executionUser && executionUser !== username
      ? 'runuser -u ' + shellQuote(executionUser) + ' -- '
      : '') +
    '/bin/sh -c ' +
    shellQuote(script)
  );
}
export const inspectionScript = String.raw`set -eu
# Resolve the selected account's home and normal executable paths rather than
# inheriting root's PATH through runuser. No shell startup files are executed.
account_home=$(getent passwd "$(id -un)" 2>/dev/null | cut -d: -f6 || true)
if [ -n "$account_home" ]; then HOME=$account_home; export HOME; fi
PATH="$HOME/.local/bin:$HOME/.hermes/hermes-agent/.venv/bin:$HOME/.hermes/bin:$HOME/.grok/bin:$HOME/.minimax-code/bin:$HOME/.minimax-code:$HOME/.zcode/runtime/bin:$HOME/.npm-global/bin:$HOME/.volta/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin"; export PATH
printf 'platform\t%s\n' "$(uname -s)"
printf 'architecture\t%s\n' "$(uname -m)"
printf 'user\t%s\n' "$(id -un)"
printf 'home\t%s\n' "$HOME"
for item in node claude codex dsh deepseek-harness mcode zcode grok hermes hermes-acp tar gzip; do
  found=$(command -v "$item" 2>/dev/null || true)
  if [ -z "$found" ]; then
    for candidate in "$HOME/.local/bin/$item" "$HOME/.hermes/hermes-agent/.venv/bin/$item" "$HOME/.hermes/bin/$item" "$HOME/.grok/bin/$item" "$HOME/.minimax-code/bin/$item" "$HOME/.minimax-code/$item" "$HOME/.local/share/minimax-code/bin/$item" "$HOME/.local/share/minimax-code/$item" "$HOME/.zcode/runtime/bin/$item" "$HOME/.npm-global/bin/$item" "$HOME/.volta/bin/$item" "/opt/homebrew/bin/$item" "/usr/local/bin/$item" "/usr/bin/$item"; do
      if [ -f "$candidate" ] && [ -x "$candidate" ]; then found=$candidate; break; fi
    done
  fi
  if [ -z "$found" ] && [ "$item" = "zcode" ] && [ -f "$HOME/.zcode/runtime/bin/zcode.mjs" ]; then
    found="$HOME/.zcode/runtime/bin/zcode.mjs"
  fi
  if [ -z "$found" ]; then
    checked=0
    for directory in "$HOME"/.nvm/versions/node/*/bin "$HOME"/.local/share/fnm/node-versions/*/installation/bin; do
      checked=$((checked+1)); [ "$checked" -gt 16 ] && break
      if [ -f "$directory/$item" ] && [ -x "$directory/$item" ]; then found=$directory/$item; break; fi
    done
  fi
  case "$found" in /*) printf 'executable:%s\t%s\n' "$item" "$found";; esac
done
if command -v getconf >/dev/null 2>&1; then printf 'libc\t%s\n' "$(getconf GNU_LIBC_VERSION 2>/dev/null || true)"; fi
`;
export function parseRemoteInspection(output: string) {
  const info: Record<string, string> = {};
  for (const line of output.split(/\r?\n/)) {
    const tab = line.indexOf('\t');
    if (tab < 1) continue;
    const key = line.slice(0, tab),
      value = line.slice(tab + 1);
    if (value.length > 4096 || /[\x00-\x1f]/.test(value))
      fail('INVALID_REMOTE_INSPECTION', 'Server inspection returned invalid data.');
    if (Object.hasOwn(info, key))
      fail('INVALID_REMOTE_INSPECTION', 'Server inspection returned duplicate fields.');
    info[key] = value;
  }
  if (
    !info.platform ||
    !info.user ||
    !/^\/[a-zA-Z0-9_./-]+$/.test(info.home ?? '') ||
    (info.home ?? '').split('/').includes('..')
  )
    fail('UNSUPPORTED_REMOTE_HOME', 'This server uses an unsupported home path.');
  const executables: Record<string, string> = {};
  for (const [key, value] of Object.entries(info))
    if (
      key.startsWith('executable:') &&
      /^\/[a-zA-Z0-9_./-]+$/.test(value) &&
      !value.split('/').includes('..')
    )
      executables[key.slice(11)] = value;
  return {
    platform: info.platform,
    architecture: info.architecture ?? 'unknown',
    execution_user: info.user,
    home: info.home,
    libc: info.libc ?? null,
    executables,
  };
}
export type RemoteInspection = ReturnType<typeof parseRemoteInspection>;
export async function sftpCall<T>(
  work: (callback: (error: Error | undefined | null, value: T) => void) => void,
  signal: AbortSignal,
  timeoutMs = 15000,
): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () =>
      finish(Object.assign(new Error('Onboarding cancelled'), { code: 'ONBOARDING_CANCELLED' }));
    let done = false;
    const timer = setTimeout(
      () => finish(Object.assign(new Error('SFTP step timed out'), { code: 'ONBOARDING_TIMEOUT' })),
      timeoutMs,
    );
    function finish(error: Error | null | undefined, value?: T) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      error ? reject(error) : resolve(value!);
    }
    signal.addEventListener('abort', abort, { once: true });
    try {
      work(finish);
    } catch (error) {
      finish(error as Error);
    }
  });
}
export async function remoteFile(
  sftp: SFTPWrapper,
  filename: string,
  signal: AbortSignal,
  max = 8 * 1024 * 1024,
  timeoutMs = 15000,
  onProgress?: (transferredBytes: number, totalBytes: number) => void,
): Promise<Buffer | null> {
  const attrs = (await sftpCall((cb) => sftp.lstat(filename, cb), signal).catch(
    (e: { code?: number }) => {
      if (Number(e.code) === 2) return null;
      throw e;
    },
  )) as { mode: number; size: number } | null;
  if (!attrs) return null;
  if ((attrs.mode & 0o170000) !== 0o100000 || attrs.size > max)
    fail('UNSAFE_REMOTE_PATH', 'Expected a bounded regular runtime file.');
  const bytes = onProgress
    ? await new Promise<Buffer>((resolve, reject) => {
        signal.throwIfAborted();
        const stream = sftp.createReadStream(filename);
        const chunks: Buffer[] = [];
        let size = 0,
          settled = false;
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          stream.destroy();
          if (error) reject(error);
          else resolve(Buffer.concat(chunks));
        };
        const abort = () =>
          finish(
            Object.assign(new Error('Onboarding cancelled'), { code: 'ONBOARDING_CANCELLED' }),
          );
        const timer = setTimeout(
          () =>
            finish(
              Object.assign(new Error('Runtime verification timed out'), {
                code: 'ONBOARDING_TIMEOUT',
              }),
            ),
          timeoutMs,
        );
        signal.addEventListener('abort', abort, { once: true });
        onProgress(0, attrs.size);
        stream.on('data', (chunk: Buffer) => {
          if (settled) return;
          size += chunk.length;
          if (size > max)
            return finish(
              Object.assign(new Error('Remote runtime file exceeded its size limit.'), {
                code: 'UNSAFE_REMOTE_PATH',
              }),
            );
          chunks.push(Buffer.from(chunk));
          // A slow but progressing link is not a stalled transfer.
          if (chunk.length) timer.refresh();
          onProgress(size, attrs.size);
        });
        // ssh2 can report both the read failure and a late pending-request error
        // during teardown. Keep the listener through close; finish is idempotent.
        stream.on('error', finish);
        stream.once('end', () => finish());
        stream.once('close', () => {
          if (!settled)
            finish(
              Object.assign(new Error('Runtime verification interrupted'), {
                code: 'REMOTE_READ_FAILED',
              }),
            );
        });
      })
    : await sftpCall<Buffer>((cb) => sftp.readFile(filename, cb), signal, timeoutMs);
  if (bytes.length > max)
    fail('UNSAFE_REMOTE_PATH', 'Remote runtime file exceeded its size limit.');
  return bytes;
}
export async function ensureRemoteDirectory(
  sftp: SFTPWrapper,
  directory: string,
  signal: AbortSignal,
  onCreated?: (directory: string) => Promise<void>,
) {
  if (!/^\/[a-zA-Z0-9_./-]+$/.test(directory) || directory.split('/').includes('..'))
    fail('UNSAFE_REMOTE_PATH', 'Invalid remote installation path.');
  let current = '';
  for (const segment of directory.split('/').filter(Boolean)) {
    current += '/' + segment;
    let attrs = (await sftpCall((cb) => sftp.lstat(current, cb), signal).catch(
      (e: { code?: number }) => {
        if (Number(e.code) === 2) return null;
        throw e;
      },
    )) as { mode: number } | null;
    if (!attrs) {
      let created = false;
      try {
        await sftpCall<void>((cb) => sftp.mkdir(current, { mode: 0o700 }, cb), signal);
        created = true;
      } catch (error) {
        signal.throwIfAborted();
        // A different bundle may have created the shared parent concurrently.
        // Accept only a fresh lstat observation; retain the original error otherwise.
        attrs = (await sftpCall((cb) => sftp.lstat(current, cb), signal).catch(() => null)) as { mode: number } | null;
        if (!attrs) throw error;
      }
      attrs ??= (await sftpCall((cb) => sftp.lstat(current, cb), signal)) as { mode: number };
      if ((attrs.mode & 0o170000) !== 0o040000)
        fail('UNSAFE_REMOTE_PATH', 'Runtime installation paths cannot traverse symbolic links.');
      if (created) await onCreated?.(current);
    }
    if ((attrs.mode & 0o170000) !== 0o040000)
      fail('UNSAFE_REMOTE_PATH', 'Runtime installation paths cannot traverse symbolic links.');
  }
}
