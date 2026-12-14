import { readQuotaProfile } from './quota-reader.ts';
import { catalogProfileSchema } from './model-catalog.ts';
import { unavailableQuota } from './quota-reader-contract.ts';

try {
  const index = process.argv.indexOf('--profile-base64');
  if (index < 0 || !process.argv[index+1] || process.argv[index+1].length > 32768) throw new Error('Invalid profile');
  const profile = catalogProfileSchema.parse(JSON.parse(Buffer.from(process.argv[index+1], 'base64').toString('utf8')));
  const result = await readQuotaProfile(
    profile,
    AbortSignal.timeout(profile.provider === 'antigravity' ? 42000 : profile.provider === 'grok' ? 40000 : profile.provider === 'minimax' || profile.provider === 'zcode' || profile.provider === 'hermes' ? 10000 : 26000),
    process.argv.includes('--refresh'),
  );
  process.stdout.write(JSON.stringify(result) + '\n');
} catch {
  process.stdout.write(JSON.stringify({ error: 'QUOTA_READER_UNAVAILABLE' }) + '\n');
  process.exitCode = 1;
}
