import { z } from 'zod';
import { id } from '../../contracts/src/index.ts';

import { animationSlots, type AnimationSlot } from './animation-slots.ts';

export { animationSlots, type AnimationSlot };
const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const animationClipSchema = z
  .object({
    media_ids: z.array(id).min(1).max(8),
    loop: z.boolean().default(true),
    fit: z.enum(['contain', 'cover']).default('contain'),
    position_x: z.number().min(0).max(100).default(50),
    position_y: z.number().min(0).max(100).default(50),
    start_ms: z.number().int().min(0).max(120000).default(0),
    end_ms: z.number().int().positive().max(120000).nullable().default(null),
    speed: z.number().min(0.25).max(2).default(1),
  })
  .strict()
  .refine(
    (clip) => clip.end_ms === null || clip.end_ms > clip.start_ms,
    'Clip end must follow its start.',
  );
export type AnimationClip = z.infer<typeof animationClipSchema>;
export const animationPackDefinitionSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    base: z.enum(['standalone', 'builtin']).default('standalone'),
    builtin_provider: z.enum(['codex', 'claude', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok', 'hermes', 'default']).nullable().default(null),
    poster_media_id: id.nullable().default(null),
    slots: z.partialRecord(z.enum(animationSlots), animationClipSchema).default({}),
  })
  .strict()
  .refine(
    (pack) => pack.base !== 'builtin' || pack.builtin_provider !== null,
    'Choose the built-in character to extend.',
  );
export type AnimationPackDefinition = z.infer<typeof animationPackDefinitionSchema>;
export interface AnimationPack extends AnimationPackDefinition {
  id: string;
  revision: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}
export interface AnimationMedia {
  id: string;
  label: string;
  hash: string;
  mime_type: string;
  source_mime_type: string;
  bytes: number;
  width: number;
  height: number;
  duration_ms: number | null;
  animated: boolean;
  url: string;
  poster_url: string;
  compact_url: string | null;
  created_at: string;
  archived_at: string | null;
}
export interface AnimationImport {
  id: string;
  status: 'queued' | 'processing' | 'succeeded' | 'failed' | 'cancelled';
  phase: string;
  media: AnimationMedia | null;
  error: { code: string; message: string } | null;
  created_at: string;
  updated_at: string;
}
export const animationBindingScopeSchema = z
  .object({ scope: z.enum(['global', 'provider', 'profile']), target: z.string().min(1).max(160) })
  .strict();
export type AnimationBindingScope = z.infer<typeof animationBindingScopeSchema>;
export interface AnimationBinding extends AnimationBindingScope {
  pack_id: string | null;
  pack_revision: number | null;
  revision: number;
  updated_at: string;
}
export interface AnimationCatalogue {
  packs: AnimationPack[];
  pack_versions: AnimationPack[];
  media: AnimationMedia[];
  bindings: AnimationBinding[];
}
export const animationProcedures = {
  'character_animations.catalogue': z.object({}).strict(),
  'character_media.import': z
    .object({
      id,
      label: z.string().trim().min(1).max(100),
      filename: z.string().min(1).max(255),
      mime_type: z.enum([
        'video/mp4',
        'video/webm',
        'image/gif',
        'image/webp',
        'image/png',
        'image/jpeg',
      ]),
      content_base64: z
        .string()
        .min(1)
        .max(Math.ceil((20 * 1024 * 1024) / 3) * 4),
    })
    .strict(),
  'character_media.import_status': z.object({ id }).strict(),
  'character_media.import_cancel': z.object({ id }).strict(),
  'character_media.archive': z
    .object({ id, expected_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/) })
    .strict(),
  'character_packs.save': z
    .object({ id, expected_revision: revision, definition: animationPackDefinitionSchema })
    .strict(),
  'character_packs.get': z.object({ id, revision: revision.optional() }).strict(),
  'character_packs.history': z
    .object({ id, limit: z.number().int().min(1).max(100).default(20) })
    .strict(),
  'character_packs.archive': z.object({ id, expected_revision: revision }).strict(),
  'character_bindings.set': animationBindingScopeSchema
    .extend({
      expected_revision: revision,
      pack_id: id.nullable(),
      pack_revision: z.number().int().positive().nullable(),
    })
    .strict(),
  'character_bindings.resolve': z
    .object({ agent_profile_id: id.optional(), provider: z.string().min(1).max(64).optional() })
    .strict(),
} as const;
