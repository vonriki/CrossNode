import { readLocalModelCatalog, catalogProfileSchema, emptyModelCatalog } from './model-catalog.ts';
import { quotaExecutable } from './quota-executable.ts';
try {
  const input = process.argv.indexOf('--profile-base64');
  const configOnly = process.argv.includes('--config-only');
  const profile = catalogProfileSchema.parse(
    JSON.parse(Buffer.from(process.argv[input + 1], 'base64').toString('utf8')),
  );
  // This process is on the actual Agent node. Resolve an installer-managed
  // update here, as the quota reader and session launcher already do.
  const executable = await quotaExecutable(profile);
  console.log(
    JSON.stringify(
      await readLocalModelCatalog(
        { ...profile, executable },
        profile.provider === 'antigravity'
          ? 22000
          : profile.provider === 'minimax' || profile.provider === 'grok' || profile.provider === 'hermes'
            ? 25000
            : profile.provider === 'zcode'
              ? 20000
              : 15000,
        undefined,
        { configOnly },
      ),
    ),
  );
} catch {
  process.stdout.write(JSON.stringify({ error: 'MODEL_CATALOG_UNAVAILABLE' }) + '\n');
  process.exitCode = 1;
}
