import { z } from 'zod';
import { claudeNativeMetadataSchema } from './claude-metadata.ts';

const codexNativeMetadataSchema = z.object({
  source: z.literal('codex_thread_read'),
  native_session_id: z.string().min(1).max(200),
  title: z.object({ value: z.string().min(1).max(200), source: z.literal('provider') }).strict().optional(),
}).strict();

const minimaxNativeMetadataSchema = z.object({
  source: z.literal('minimax_session_store'),
  native_session_id: z.string().min(1).max(200),
  title: z.object({ value: z.string().min(1).max(200), source: z.literal('provider') }).strict().optional(),
}).strict();

const zcodeNativeMetadataSchema = z.object({
  source: z.literal('zcode_session_store'),
  native_session_id: z.string().min(1).max(200),
  title: z.object({ value: z.string().min(1).max(200), source: z.literal('provider') }).strict().optional(),
}).strict();

const grokNativeMetadataSchema = z.object({
  source: z.literal('grok_session_store'),
  native_session_id: z.string().min(1).max(200),
  title: z.object({ value: z.string().min(1).max(200), source: z.literal('provider') }).strict().optional(),
}).strict();

const hermesNativeMetadataSchema = z.object({
  source: z.literal('hermes_session_store'),
  native_session_id: z.string().min(1).max(200),
  title: z.object({ value: z.string().min(1).max(200), source: z.literal('provider') }).strict().optional(),
}).strict();

export const nativeMetadataSchema = z.discriminatedUnion('source', [
  claudeNativeMetadataSchema,
  codexNativeMetadataSchema,
  minimaxNativeMetadataSchema,
  zcodeNativeMetadataSchema,
  grokNativeMetadataSchema,
  hermesNativeMetadataSchema,
]);
export type NativeMetadata = z.infer<typeof nativeMetadataSchema>;
export type CodexNativeMetadata = z.infer<typeof codexNativeMetadataSchema>;
export type MinimaxNativeMetadata = z.infer<typeof minimaxNativeMetadataSchema>;
export type ZcodeNativeMetadata = z.infer<typeof zcodeNativeMetadataSchema>;
export type GrokNativeMetadata = z.infer<typeof grokNativeMetadataSchema>;
export type HermesNativeMetadata = z.infer<typeof hermesNativeMetadataSchema>;
