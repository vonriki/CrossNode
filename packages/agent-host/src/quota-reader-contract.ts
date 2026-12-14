import { z } from 'zod';
import { dashboardQuotaSchema } from '../../contracts/src/dashboard.ts';

/** Only safe quota fields cross the execution-node boundary. */
export const quotaReaderResultSchema = z.object({
  update: z.object({
    version: z.literal(1),
    provider: z.enum(['codex', 'claude', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok', 'hermes']),
    observed_at: z.string().datetime({ offset: true }),
    quota: dashboardQuotaSchema,
  }).strict(),
  source: z.string().regex(/^[a-z0-9_]{1,80}$/),
  model_called: z.literal(false),
  retry_after_ms: z.number().int().nonnegative().max(86400000).optional(),
}).strict();
export type QuotaReaderResult = z.infer<typeof quotaReaderResultSchema>;
export const unavailableQuota = (
  provider: QuotaReaderResult['update']['provider'],
  reason: NonNullable<QuotaReaderResult['update']['quota']['reason']>,
): QuotaReaderResult => ({ update: { version: 1, provider, observed_at: new Date().toISOString(),
  quota: { status: ['read_failed', 'rate_limited', 'node_disconnected', 'reader_unavailable'].includes(reason) ? 'error' : 'unavailable', windows: [], reason } },
  source: 'unavailable', model_called: false });
