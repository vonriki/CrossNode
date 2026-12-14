import { z } from 'zod';
import type { AgentDiscoveryCandidate, AgentDiscoveryReport } from './agent-discovery.ts';

// This bounds a single damaged protocol frame, never the number of installations or results.
export const discoveryFrameBytes = 8 * 1024 * 1024;
const provider = z.enum(['claude', 'codex', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok', 'hermes']);
const draft = z.object({
  node_id: z.string(), provider, name: z.string(), executable: z.string(),
  executable_args: z.array(z.string()), environment_keys: z.array(z.string()),
  web_search: z.literal('disabled'),
}).passthrough();
const candidate = z.object({
  candidate_id: z.string().min(1), node_id: z.string(), provider, name: z.string(),
  installation_id: z.string().min(1), installation_root: z.string(),
  executable: z.string().nullable(), executable_args: z.array(z.string()),
  detected_paths: z.array(z.string()),
  sources: z.array(z.enum(['path', 'known_location', 'additional_directory', 'project_directory', 'project_parent', 'registered_location', 'package_manager'])),
  confidence: z.enum(['filename', 'package_metadata', 'unsupported']),
  supported: z.boolean(), adoptable: z.boolean(),
  reason: z.enum(['NATIVE_FILENAME_ONLY', 'KNOWN_NODE_PACKAGE', 'UNSUPPORTED_WRAPPER', 'NODE_RUNTIME_UNAVAILABLE',
    'UNRECOGNIZED_NODE_PACKAGE', 'DSH_CONFIGURATION_REQUIRED', 'BUILD_REQUIRED', 'UNSUPPORTED_PLATFORM']),
  requires_configuration: z.array(z.string()),
  preparation_required: z.boolean(),
  version: z.string().nullable(), version_checked: z.literal(false), version_source: z.literal('package_metadata').nullable(),
  metadata: z.object({ package_name: z.string(), package_json: z.string() }).nullable(),
  previous_version: z.string().nullable().optional(), update_detected: z.boolean().optional(),
  authentication_checked: z.literal(false), model_verified: z.literal(false),
  profile_draft: draft.nullable(),
}).passthrough();
const metadata = z.object({
  node_id: z.string(), platform: z.enum(['aix', 'android', 'darwin', 'freebsd', 'haiku', 'linux', 'openbsd', 'sunos', 'win32', 'cygwin', 'netbsd']),
  checked_at: z.string(), execution_user: z.string(),
  providers: z.array(z.object({ provider, found: z.boolean(), manual_input_required: z.boolean(),
    manual_reason: z.string().nullable(), configuration_required: z.boolean() }).passthrough()),
  scan: z.object({ phase: z.enum(['searching', 'complete', 'cancelled']), complete: z.boolean(),
    directories_checked: z.number().int().nonnegative(), directories_queued: z.number().int().nonnegative(),
    directory_limit: z.null(), candidate_limit: z.null(), truncated: z.boolean(),
    ignored_relative_directories: z.number().int().nonnegative(), unreadable_directories: z.number().int().nonnegative(),
    unreadable_files: z.number().int().nonnegative(), metadata_errors: z.number().int().nonnegative(),
  }).passthrough(),
  execution_performed: z.literal(false), model_called: z.literal(false),
  authentication_checked: z.literal(false), automatic_registration: z.literal(false),
  configuration_imported: z.literal(false),
}).passthrough();

export const discoveryWireFrame = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), protocol: z.literal(1), node_id: z.string(),
    execution_user: z.string(), home: z.string(), platform: z.string() }),
  z.object({ type: z.literal('candidate'), candidate }),
  z.object({ type: z.literal('snapshot'), metadata }),
  z.object({ type: z.literal('done') }),
  z.object({ type: z.literal('error'), code: z.string().regex(/^[A-Z0-9_]{1,100}$/) }),
]);

export type DiscoveryWireFrame = z.infer<typeof discoveryWireFrame>;
export type DiscoveryReportMetadata = Omit<AgentDiscoveryReport, 'candidates'>;

export function discoverySnapshot(
  metadata: DiscoveryReportMetadata,
  candidates: Map<string, AgentDiscoveryCandidate>,
): AgentDiscoveryReport {
  return { ...metadata, candidates: [...candidates.values()] };
}
