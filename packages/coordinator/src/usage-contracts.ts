import { z } from 'zod';
import { id } from '../../contracts/src/index.ts';

export const usageRangeSchema = z.enum(['24h', '7d', '30d', '90d', 'all']);
export type UsageRange = z.infer<typeof usageRangeSchema>;

export const usageSummaryInputSchema = z
  .object({
    range: usageRangeSchema.default('7d'),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    project_id: id.optional(),
    provider: z.enum(['codex', 'claude', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok', 'hermes']).optional(),
    model: z.string().min(1).max(200).optional(),
    node_id: id.optional(),
    /** Client Date.prototype.getTimezoneOffset() in minutes (e.g. -480 for UTC+8). */
    tz_offset_minutes: z.number().int().min(-840).max(840).default(0),
  })
  .strict();

export type UsageSummaryInput = z.infer<typeof usageSummaryInputSchema>;

export const usageProcedures = {
  'usage.summary': usageSummaryInputSchema,
} as const;
