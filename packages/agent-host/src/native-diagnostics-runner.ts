import os from 'node:os';
import { compareNodeCodex } from './codex-network-probe.ts';
import { agentProfileSchema } from './profile.ts';
import { diagnoseLocalAgent, checkNativeExecutable } from './native-diagnostics.ts';
import { readClaudeAccount } from './claude-account.ts';
import { readCodexAccount } from './codex-account.ts';
import { readAntigravityAccount } from './antigravity-account.ts';
import { readMinimaxAccount } from './minimax-account.ts';
import { readZcodeAccount } from './zcode-account.ts';
import { readGrokAccount } from './grok-account.ts';
import { readHermesAccount } from './hermes-account.ts';

// Profile references only, never environment values or credentials. No disk input/output file.
try {
  let input = '';
  if (process.argv[2] === '--profile-base64') {
    if (!/^[A-Za-z0-9+/=]{1,90000}$/.test(process.argv[3] ?? ''))
      throw new Error('Invalid diagnostic input.');
    input = Buffer.from(process.argv[3], 'base64').toString('utf8');
  } else {
    for await (const chunk of process.stdin) {
      input += chunk.toString('utf8');
      if (Buffer.byteLength(input) > 65536) throw new Error('Diagnostic input exceeds limit.');
    }
  }
  if (Buffer.byteLength(input) > 65536) throw new Error('Diagnostic input exceeds limit.');
  const profile = agentProfileSchema.parse(JSON.parse(input));
  if (process.argv[4]==='--codex-network') {
    const user=os.userInfo().username, expected=process.argv[5];
    if (!expected || (process.platform==='win32'
      ? expected.split('\\').at(-1)?.toLowerCase()!==user.toLowerCase() : expected!==user))
      throw Error('Execution identity changed.');
    const result=await compareNodeCodex(profile,process.argv[6]==='manual');
    process.stdout.write(JSON.stringify({...result,user,platform:process.platform})+'\n');
  } else if (process.argv.includes('--account')) {
    const account = profile.provider === 'codex'
      ? await readCodexAccount(profile)
      : profile.provider === 'antigravity'
        ? await readAntigravityAccount(profile)
        : profile.provider === 'minimax'
          ? await readMinimaxAccount(profile)
          : profile.provider === 'zcode'
            ? await readZcodeAccount(profile)
            : profile.provider === 'grok'
              ? await readGrokAccount(profile)
              : profile.provider === 'hermes'
                ? await readHermesAccount(profile)
                : await readClaudeAccount(profile);
    process.stdout.write(JSON.stringify(account) + '\n');
  } else if (process.argv.includes('--executable-only')) {
    const result = await checkNativeExecutable(profile);
    if (result.available && result.version) process.stdout.write(result.version + '\n');
    else process.exitCode = 1;
  } else process.stdout.write(JSON.stringify(await diagnoseLocalAgent(profile)) + '\n');
} catch {
  // Do not print validation details: an invalid request could have included a secret.
  process.stderr.write('Native diagnostics failed.\n');
  process.exitCode = 1;
}
