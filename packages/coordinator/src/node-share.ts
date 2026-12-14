import path from 'node:path';
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
  scrypt,
} from 'node:crypto';
import { z } from 'zod';
import { CrossnodeError, id, publicError } from '../../contracts/src/index.ts';
import { markRequestRejected } from '../../contracts/src/request-outcome.ts';
import { canonical } from '../../p0-host/src/hash.ts';
import { agentProfileSchema } from '../../agent-host/src/profile.ts';
import type { AgentProfile, AgentProfileRecord } from '../../agent-host/src/profile.ts';
import { nodeIdentityFields, nodeRuntimeHash, nodeSchema } from './nodes.ts';
import type { NodeConfig, Nodes } from './nodes.ts';
import type { Backend } from './backend.ts';

export const NODE_SHARE_VERSION = 1 as const;
export const NODE_SHARE_MIN_APP_VERSION = '0.1.0';
export const CURRENT_APP_VERSION = '0.1.0';

export const NODE_SHARE_PREFIX = 'crossnode-node:v1:';
export const NODE_SHARE_ENC_PREFIX = 'crossnode-node-enc:v1:';
export const MAX_SHARE_INPUT_BYTES = 512 * 1024;

export const SHARE_PASSPHRASE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SHARE_PASSPHRASE_LENGTH = 20;
const SHARE_KDF = {
  algorithm: 'scrypt',
  N: 131072,
  r: 8,
  p: 1,
} as const;
const SCRYPT_MAXMEM = 256 * 1024 * 1024;

const SEMVER_PATTERN =
  /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export const semverSchema = z.string().max(64).regex(SEMVER_PATTERN, 'Expected a semantic version.');

function rejectError(
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): CrossnodeError {
  const err = new CrossnodeError(code, message);
  if (extra) Object.assign(err, extra);
  markRequestRejected(err);
  return err;
}

export function compareSemver(left: string, right: string): number {
  const lm = SEMVER_PATTERN.exec(left);
  const rm = SEMVER_PATTERN.exec(right);
  if (!lm || !rm) {
    throw rejectError('INVALID_SHARE_PACKAGE', 'Invalid semantic version in share package.');
  }
  for (let i = 1; i <= 3; i++) {
    const diff = Number(lm[i]) - Number(rm[i]);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  const lPre = lm[4];
  const rPre = rm[4];
  if (!lPre && !rPre) return 0;
  if (!lPre) return 1;
  if (!rPre) return -1;
  const lParts = lPre.split('.');
  const rParts = rPre.split('.');
  const len = Math.max(lParts.length, rParts.length);
  for (let i = 0; i < len; i++) {
    const a = lParts[i];
    const b = rParts[i];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    if (a === b) continue;
    const aNum = /^\d+$/.test(a);
    const bNum = /^\d+$/.test(b);
    if (aNum && bNum) return Number(a) > Number(b) ? 1 : -1;
    if (aNum) return -1;
    if (bNum) return 1;
    return a > b ? 1 : -1;
  }
  return 0;
}

export function decodeStrictBase64(value: string, expectedBytes?: number): Buffer {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  ) {
    throw rejectError('INVALID_SHARE_PACKAGE', 'Invalid base64 field in share package.');
  }
  const buf = Buffer.from(value, 'base64');
  if (buf.toString('base64') !== value) {
    throw rejectError('INVALID_SHARE_PACKAGE', 'Non-canonical base64 field in share package.');
  }
  if (expectedBytes !== undefined && buf.length !== expectedBytes) {
    throw rejectError('INVALID_SHARE_PACKAGE', 'Unexpected binary field length in share package.');
  }
  if (buf.length === 0) {
    throw rejectError('INVALID_SHARE_PACKAGE', 'Empty binary field in share package.');
  }
  return buf;
}

function strictBase64Schema(expectedBytes?: number) {
  return z
    .string()
    .min(1)
    .max(MAX_SHARE_INPUT_BYTES)
    .refine((value) => {
      if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
      const buf = Buffer.from(value, 'base64');
      if (buf.toString('base64') !== value || buf.length === 0) return false;
      return expectedBytes === undefined || buf.length === expectedBytes;
    }, expectedBytes !== undefined ? `Expected ${expectedBytes}-byte base64 value.` : 'Expected valid base64.');
}

const privateKeyNameSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^/\\\x00-\x1f\x7f:]+$/, 'Private key name must be a plain filename without path separators.')
  .refine(
    (value) => value !== '.' && value !== '..' && !value.includes('..'),
    'Private key name must not contain parent directory segments.',
  );

export const sharedNodeSchema = z
  .object({
    name: z.string().min(1).max(100),
    remote_platform: z.enum(['linux', 'windows']),
    host: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.:-]{0,252}$/),
    port: z.number().int().min(1).max(65535),
    username: z.string().min(1).max(256),
    execution_user: z.string().min(1).max(256).nullable(),
    host_key_sha256: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
    remote_root: z.string().min(1).max(1024),
    remote_node: z.string().min(1).max(1024),
    remote_claude: z.string().min(1).max(1024).nullable(),
    remote_codex: z.string().min(1).max(1024).nullable(),
    remote_dsh: z.string().min(1).max(1024).nullable(),
    remote_minimax: z.string().min(1).max(1024).nullable().optional(),
    remote_zcode: z.string().min(1).max(1024).nullable().optional(),
    remote_grok: z.string().min(1).max(1024).nullable().optional(),
    remote_hermes: z.string().min(1).max(1024).nullable().optional(),
    auth_hint: z.enum(['password', 'private_key']),
    private_key_name: privateKeyNameSchema.nullable(),
  })
  .strict()
  .superRefine((node, ctx) => {
    if (node.auth_hint === 'password' && node.private_key_name !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['private_key_name'],
        message: 'Password-authenticated nodes cannot declare a private key filename.',
      });
    }
    const candidate = nodeSchema.safeParse({
      id: 'share-check',
      name: node.name,
      host: node.host,
      port: node.port,
      username: node.username,
      host_key_sha256: node.host_key_sha256,
      ...(node.execution_user !== null ? { execution_user: node.execution_user } : {}),
      remote_platform: node.remote_platform,
      remote_root: node.remote_root,
      remote_node: node.remote_node,
      ...(node.remote_claude !== null ? { remote_claude: node.remote_claude } : {}),
      ...(node.remote_codex !== null ? { remote_codex: node.remote_codex } : {}),
      ...(node.remote_dsh !== null ? { remote_dsh: node.remote_dsh } : {}),
      ...(node.remote_minimax ? { remote_minimax: node.remote_minimax } : {}),
      ...(node.remote_zcode ? { remote_zcode: node.remote_zcode } : {}),
      ...(node.remote_grok ? { remote_grok: node.remote_grok } : {}),
      ...(node.remote_hermes ? { remote_hermes: node.remote_hermes } : {}),
    });
    if (!candidate.success) {
      for (const issue of candidate.error.issues) {
        ctx.addIssue({
          code: 'custom',
          path: issue.path,
          message: issue.message,
        });
      }
    }
  });
export type SharedNode = z.infer<typeof sharedNodeSchema>;

export const sharedAgentSchema = z
  .object({
    name: agentProfileSchema.shape.name,
    provider: agentProfileSchema.shape.provider,
    executable: agentProfileSchema.shape.executable,
    executable_args: agentProfileSchema.shape.executable_args,
    model: agentProfileSchema.shape.model,
    model_provider: agentProfileSchema.shape.model_provider,
    reasoning_effort: agentProfileSchema.shape.reasoning_effort,
    subagent_policy: agentProfileSchema.shape.subagent_policy,
    web_search: agentProfileSchema.shape.web_search,
    max_turns: agentProfileSchema.shape.max_turns,
    environment_keys: agentProfileSchema.shape.environment_keys,
    native_config: agentProfileSchema.shape.native_config,
    dsh: agentProfileSchema.shape.dsh,
  })
  .strict()
  .superRefine((agent, ctx) => {
    const check = agentProfileSchema.safeParse({
      ...agent,
      id: 'share-check',
      node_id: 'share-check',
    });
    if (!check.success) {
      for (const issue of check.error.issues) {
        ctx.addIssue({
          code: 'custom',
          path: issue.path,
          message: issue.message,
        });
      }
    }
  });
export type SharedAgent = z.infer<typeof sharedAgentSchema>;

export const shareCredentialsSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('ssh_password'),
      password: z.string().min(1).max(4096),
    })
    .strict(),
]);
export type ShareCredentials = z.infer<typeof shareCredentialsSchema>;

const baseShareFields = {
  format: z.literal('crossnode.node-share'),
  version: z.literal(NODE_SHARE_VERSION),
  min_app_version: semverSchema,
  exported_at: z.string().min(1).max(64),
  node: sharedNodeSchema,
  agents: z.array(sharedAgentSchema).max(64),
};

/** Unencrypted share payload: strictly forbids credentials. */
export const nodeSharePayloadSchema = z.object(baseShareFields).strict();
export type NodeSharePayload = z.infer<typeof nodeSharePayloadSchema>;

/** Plaintext inside an encrypted share envelope: may optionally include credentials. */
export const encryptedSharePlaintextSchema = z
  .object({
    ...baseShareFields,
    credentials: shareCredentialsSchema.optional(),
  })
  .strict();
export type EncryptedSharePlaintext = z.infer<typeof encryptedSharePlaintextSchema>;

export const nodeShareEncryptedEnvelopeSchema = z
  .object({
    format: z.literal('crossnode.node-share-encrypted'),
    version: z.literal(NODE_SHARE_VERSION),
    min_app_version: semverSchema,
    cipher: z.literal('aes-256-gcm'),
    kdf: z
      .object({
        algorithm: z.literal(SHARE_KDF.algorithm),
        N: z.literal(SHARE_KDF.N),
        r: z.literal(SHARE_KDF.r),
        p: z.literal(SHARE_KDF.p),
      })
      .strict(),
    salt: strictBase64Schema(16),
    nonce: strictBase64Schema(12),
    tag: strictBase64Schema(16),
    meta: z
      .object({
        includes_ssh_password: z.boolean(),
        agent_count: z.number().int().min(0).max(64),
      })
      .strict(),
    ciphertext: strictBase64Schema(),
  })
  .strict();
export type NodeShareEncryptedEnvelope = z.infer<typeof nodeShareEncryptedEnvelopeSchema>;

// RPC input contracts (strict, JSON-Schema exportable via z.toJSONSchema)
export const nodeShareExportSchema = z
  .object({
    node_id: id,
    include_agents: z.boolean().default(true),
    agent_profile_ids: z.array(id).max(64).optional(),
    include_ssh_password: z.boolean().default(false),
    password_override: z.string().max(4096).optional(),
    passphrase: z.string().max(1024).optional(),
  })
  .strict();
export type NodeShareExportParams = z.infer<typeof nodeShareExportSchema>;

export const nodeSharePreviewSchema = z
  .object({
    raw: z.string().min(1).max(MAX_SHARE_INPUT_BYTES),
    passphrase: z.string().max(1024).optional(),
  })
  .strict();
export type NodeSharePreviewParams = z.infer<typeof nodeSharePreviewSchema>;

export const nodeShareImportCredentialsSchema = z
  .object({
    password: z.string().min(1).max(4096).optional(),
    passphrase: z.string().min(1).max(1000).optional(),
    private_key_file: z.string().min(1).max(4096).optional(),
    use_saved_credentials: z.boolean().optional(),
  })
  .strict();

export const nodeShareImportSchema = z
  .object({
    raw: z.string().min(1).max(MAX_SHARE_INPUT_BYTES),
    passphrase: z.string().max(1024).optional(),
    confirm_share_trust: z.boolean().default(false),
    target_mode: z.enum(['create', 'reuse', 'update']).default('create'),
    existing_node_id: id.optional(),
    expected_revision: z.number().int().min(1).optional(),
    confirm_identity_change: z.boolean().default(false),
    name_override: z.string().trim().min(1).max(100).optional(),
    selected_agent_indices: z.array(z.number().int().min(0).max(63)).max(64).optional(),
    connect_now: z.boolean().default(true),
    credentials: nodeShareImportCredentialsSchema.optional(),
    remember_credentials: z.boolean().default(true),
    auto_test_agents: z.boolean().default(true),
  })
  .strict();
export type NodeShareImportParams = z.infer<typeof nodeShareImportSchema>;

export interface NodeShareExportNodeSummary {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  execution_user: string | null;
  remote_platform: 'linux' | 'windows';
  host_key_sha256: string;
  auth_hint: 'password' | 'private_key';
  private_key_name: string | null;
}

export interface NodeShareExportedAgentSummary {
  name: string;
  provider: SharedAgent['provider'];
  model: string | null;
}

export interface NodeShareExportResult {
  share_code: string;
  json_bundle: Record<string, unknown>;
  filename: string;
  encrypted: boolean;
  includes_ssh_password: boolean;
  generated_passphrase?: string;
  node_summary: NodeShareExportNodeSummary;
  agents_exported: NodeShareExportedAgentSummary[];
}

export interface NodeShareExistingMatch {
  node_id: string;
  name: string;
  revision: number;
  connected: boolean;
  exact_runtime_match: boolean;
  diff_fields: string[];
  identity_changed: boolean;
}

export interface NodeSharePreviewAgent {
  index: number;
  name: string;
  provider: SharedAgent['provider'];
  model: string | null;
  reasoning_effort: string | null;
  executable: string | null;
  has_native_config: boolean;
  equivalent_profile_ids_by_node: Record<string, string>;
}

export interface NodeSharePreviewLocked {
  locked: true;
  encrypted: true;
  version: number;
  min_app_version: string;
  meta: {
    includes_ssh_password: boolean;
    agent_count: number;
  };
}

export interface NodeSharePreviewUnlocked {
  locked: false;
  encrypted: boolean;
  version: number;
  min_app_version: string;
  exported_at: string;
  includes_ssh_password: boolean;
  node: SharedNode;
  agents: NodeSharePreviewAgent[];
  existing_matches: NodeShareExistingMatch[];
  recommended_target_mode: 'reuse' | 'create';
  recommended_existing_node_id: string | null;
  credential_storage_available: boolean;
  warnings: string[];
}

export type NodeSharePreviewResult = NodeSharePreviewLocked | NodeSharePreviewUnlocked;

export interface NodeShareHostKeyProbe {
  checked: boolean;
  fingerprint: string | null;
  trust: 'known' | 'new' | 'changed' | null;
  matches_share: boolean | null;
}

export interface NodeShareImportAgentResult {
  index: number;
  name: string;
  provider: SharedAgent['provider'];
  status: 'created' | 'reused_equivalent' | 'failed';
  profile_id: string | null;
  test_id: string | null;
  error: { code: string; message: string } | null;
}

export interface NodeShareImportResult {
  node: Awaited<ReturnType<Backend['nodeConnections']['connected']>>;
  node_action: 'created' | 'reused' | 'updated';
  connected: boolean;
  connect_error: { code: string; message: string } | null;
  host_key_probe: NodeShareHostKeyProbe;
  trust_note: 'known_host' | 'share_trusted' | 'unverified_offline';
  credentials_saved: boolean;
  credential_save_reason: string | null;
  cns_prewarm_started: boolean;
  agents: NodeShareImportAgentResult[];
}

/** Generate a 100-bit unbiased passphrase: 20 unambiguous Base32 chars formatted as XXXX-XXXX-XXXX-XXXX-XXXX. */
export function generateSharePassphrase(): string {
  // 32 divides 256 evenly (256 / 32 = 8), so byte & 31 has zero modulo bias.
  const bytes = randomBytes(SHARE_PASSPHRASE_LENGTH);
  try {
    const chars: string[] = [];
    for (let i = 0; i < SHARE_PASSPHRASE_LENGTH; i++) {
      chars.push(SHARE_PASSPHRASE_ALPHABET[bytes[i]! & 31]!);
    }
    return [
      chars.slice(0, 4).join(''),
      chars.slice(4, 8).join(''),
      chars.slice(8, 12).join(''),
      chars.slice(12, 16).join(''),
      chars.slice(16, 20).join(''),
    ].join('-');
  } finally {
    bytes.fill(0);
  }
}

export function validateEncryptPassphrase(passphrase: string): void {
  if (typeof passphrase !== 'string') {
    throw rejectError(
      'INVALID_SHARE_PASSPHRASE',
      'Provide a valid passphrase string of at least 12 characters.',
    );
  }
  const codePoints = [...passphrase];
  if (
    codePoints.length < 12 ||
    Buffer.byteLength(passphrase, 'utf8') > 1024 ||
    passphrase.trim().length === 0 ||
    new Set(codePoints).size < 4
  ) {
    throw rejectError(
      'INVALID_SHARE_PASSPHRASE',
      'Use a share passphrase of at least 12 characters (at most 1024 UTF-8 bytes) with at least 4 distinct characters.',
    );
  }
}

function deriveShareKey(passphrase: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      passphrase,
      salt,
      32,
      {
        N: SHARE_KDF.N,
        r: SHARE_KDF.r,
        p: SHARE_KDF.p,
        maxmem: SCRYPT_MAXMEM,
      },
      (error, key) => {
        if (error) {
          reject(rejectError('INTERNAL_ERROR', 'Share key derivation failed.'));
        } else {
          resolve(key);
        }
      },
    );
  });
}

function buildShareAAD(
  header: Pick<
    NodeShareEncryptedEnvelope,
    'format' | 'version' | 'min_app_version' | 'cipher' | 'kdf' | 'salt' | 'nonce' | 'meta'
  >,
): Buffer {
  return Buffer.from(
    canonical({
      format: header.format,
      version: header.version,
      min_app_version: header.min_app_version,
      cipher: header.cipher,
      kdf: header.kdf,
      salt: header.salt,
      nonce: header.nonce,
      meta: header.meta,
    }),
    'utf8',
  );
}

export function assertSupportedShareVersion(
  rawObject: Record<string, unknown>,
  currentAppVersion = CURRENT_APP_VERSION,
): void {
  const version = rawObject.version;
  if (typeof version === 'number' && Number.isInteger(version) && version > NODE_SHARE_VERSION) {
    throw rejectError(
      'UNSUPPORTED_SHARE_VERSION',
      `This share package requires a newer version of Crossnode (share format v${version}).`,
    );
  }
  const minAppVersion = rawObject.min_app_version;
  if (
    typeof minAppVersion === 'string' &&
    semverSchema.safeParse(minAppVersion).success &&
    compareSemver(currentAppVersion, minAppVersion) < 0
  ) {
    throw rejectError(
      'UNSUPPORTED_SHARE_VERSION',
      `This share package requires Crossnode ${minAppVersion} or newer (current version: ${currentAppVersion}).`,
    );
  }
}

export async function encryptSharePayload(
  input: EncryptedSharePlaintext,
  passphrase: string,
): Promise<NodeShareEncryptedEnvelope> {
  validateEncryptPassphrase(passphrase);
  const parsed = encryptedSharePlaintextSchema.safeParse(input);
  if (!parsed.success) {
    throw rejectError('INVALID_SHARE_PACKAGE', 'Share payload does not match the share schema.');
  }
  const plaintextPayload = parsed.data;
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const header = {
    format: 'crossnode.node-share-encrypted' as const,
    version: NODE_SHARE_VERSION,
    min_app_version: plaintextPayload.min_app_version,
    cipher: 'aes-256-gcm' as const,
    kdf: { ...SHARE_KDF },
    salt: salt.toString('base64'),
    nonce: nonce.toString('base64'),
    meta: {
      includes_ssh_password: plaintextPayload.credentials?.kind === 'ssh_password',
      agent_count: plaintextPayload.agents.length,
    },
  };
  const key = await deriveShareKey(passphrase, salt);
  const plaintext = Buffer.from(JSON.stringify(plaintextPayload), 'utf8');
  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(buildShareAAD(header));
    const chunks = [cipher.update(plaintext), cipher.final()];
    const ciphertext = Buffer.concat(chunks);
    const tag = cipher.getAuthTag();
    return {
      ...header,
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
  } finally {
    key.fill(0);
    plaintext.fill(0);
  }
}

export async function decryptShareEnvelope(
  envelopeInput: unknown,
  passphrase: string,
  currentAppVersion = CURRENT_APP_VERSION,
): Promise<EncryptedSharePlaintext> {
  if (
    typeof passphrase !== 'string' ||
    passphrase.length === 0 ||
    Buffer.byteLength(passphrase, 'utf8') > 1024
  ) {
    throw rejectError(
      'INVALID_SHARE_PASSPHRASE',
      'Incorrect passphrase or tampered share package.',
    );
  }
  if (envelopeInput && typeof envelopeInput === 'object' && !Array.isArray(envelopeInput)) {
    assertSupportedShareVersion(envelopeInput as Record<string, unknown>, currentAppVersion);
  }
  const parsedEnvelope = nodeShareEncryptedEnvelopeSchema.safeParse(envelopeInput);
  if (!parsedEnvelope.success) {
    throw rejectError('INVALID_SHARE_PACKAGE', 'Encrypted share package is malformed.');
  }
  const envelope = parsedEnvelope.data;
  const salt = decodeStrictBase64(envelope.salt, 16);
  const nonce = decodeStrictBase64(envelope.nonce, 12);
  const tag = decodeStrictBase64(envelope.tag, 16);
  const ciphertext = decodeStrictBase64(envelope.ciphertext);
  const key = await deriveShareKey(passphrase, salt);
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(buildShareAAD(envelope));
    decipher.setAuthTag(tag);
    const chunks: Buffer[] = [];
    try {
      chunks.push(decipher.update(ciphertext));
      chunks.push(decipher.final());
      plaintext = Buffer.concat(chunks);
    } finally {
      for (const chunk of chunks) chunk.fill(0);
    }
  } catch {
    throw rejectError(
      'INVALID_SHARE_PASSPHRASE',
      'Incorrect passphrase or tampered share package.',
    );
  } finally {
    key.fill(0);
  }
  try {
    let raw: unknown;
    try {
      raw = JSON.parse(plaintext.toString('utf8'));
    } catch {
      throw rejectError('INVALID_SHARE_PACKAGE', 'Decrypted share package is not valid JSON.');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw rejectError('INVALID_SHARE_PACKAGE', 'Decrypted share package must be a JSON object.');
    }
    assertSupportedShareVersion(raw as Record<string, unknown>, currentAppVersion);
    const parsedPayload = encryptedSharePlaintextSchema.safeParse(raw);
    if (!parsedPayload.success) {
      throw rejectError(
        'INVALID_SHARE_PACKAGE',
        'Decrypted share package does not match the share schema.',
      );
    }
    const payload = parsedPayload.data;
    if (
      Boolean(payload.credentials?.kind === 'ssh_password') !== envelope.meta.includes_ssh_password ||
      payload.agents.length !== envelope.meta.agent_count ||
      payload.min_app_version !== envelope.min_app_version
    ) {
      throw rejectError(
        'INVALID_SHARE_PACKAGE',
        'Decrypted share payload does not match its envelope metadata.',
      );
    }
    return payload;
  } finally {
    plaintext.fill(0);
  }
}

export function encodeShareCode(pkg: NodeSharePayload | NodeShareEncryptedEnvelope): string {
  const prefix =
    pkg.format === 'crossnode.node-share-encrypted' ? NODE_SHARE_ENC_PREFIX : NODE_SHARE_PREFIX;
  return prefix + Buffer.from(JSON.stringify(pkg), 'utf8').toString('base64url');
}

export function encodeShareJsonBundle(pkg: NodeSharePayload | NodeShareEncryptedEnvelope): string {
  return JSON.stringify(pkg, null, 2) + '\n';
}

export function shareFilename(nodeName: string, encrypted: boolean): string {
  const slug =
    nodeName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'node';
  return encrypted ? `${slug}.enc.crossnode-node.json` : `${slug}.crossnode-node.json`;
}

export type ParsedRawShareInput =
  | {
      transport: 'share_code' | 'json';
      encrypted: false;
      payload: NodeSharePayload;
    }
  | {
      transport: 'share_code' | 'json';
      encrypted: true;
      envelope: NodeShareEncryptedEnvelope;
    };

function decodeBase64UrlJson(encoded: string): Record<string, unknown> {
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw rejectError('INVALID_SHARE_PACKAGE', 'Share code contains invalid base64url characters.');
  }
  const buffer = Buffer.from(encoded, 'base64url');
  if (buffer.length === 0 || buffer.toString('base64url') !== encoded) {
    throw rejectError('INVALID_SHARE_PACKAGE', 'Share code base64url encoding is malformed.');
  }
  if (buffer.length > MAX_SHARE_INPUT_BYTES) {
    throw rejectError('INVALID_SHARE_PACKAGE', 'Share package exceeds the 512 KiB size limit.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(buffer.toString('utf8'));
  } catch {
    throw rejectError('INVALID_SHARE_PACKAGE', 'Share code payload is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw rejectError('INVALID_SHARE_PACKAGE', 'Share package must be a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

export function parseRawShareInput(
  raw: string,
  currentAppVersion = CURRENT_APP_VERSION,
): ParsedRawShareInput {
  if (typeof raw !== 'string') {
    throw rejectError('INVALID_SHARE_PACKAGE', 'Share input must be a string.');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw rejectError('INVALID_SHARE_PACKAGE', 'Share input is empty.');
  }
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_SHARE_INPUT_BYTES) {
    throw rejectError('INVALID_SHARE_PACKAGE', 'Share input exceeds the 512 KiB size limit.');
  }

  let transport: 'share_code' | 'json';
  let expectedFormat: 'crossnode.node-share' | 'crossnode.node-share-encrypted' | undefined;
  let obj: Record<string, unknown>;

  const prefixVersion = /^crossnode-node(?:-enc)?:v(\d+):/.exec(trimmed);
  if (prefixVersion) {
    const ver = Number(prefixVersion[1]);
    if (ver > NODE_SHARE_VERSION) {
      throw rejectError(
        'UNSUPPORTED_SHARE_VERSION',
        `This share package requires a newer version of Crossnode (share code v${ver}).`,
      );
    }
    if (ver !== NODE_SHARE_VERSION) {
      throw rejectError('INVALID_SHARE_PACKAGE', 'Unsupported share code version.');
    }
  }

  if (trimmed.startsWith(NODE_SHARE_PREFIX)) {
    transport = 'share_code';
    expectedFormat = 'crossnode.node-share';
    obj = decodeBase64UrlJson(trimmed.slice(NODE_SHARE_PREFIX.length));
  } else if (trimmed.startsWith(NODE_SHARE_ENC_PREFIX)) {
    transport = 'share_code';
    expectedFormat = 'crossnode.node-share-encrypted';
    obj = decodeBase64UrlJson(trimmed.slice(NODE_SHARE_ENC_PREFIX.length));
  } else if (trimmed.startsWith('{')) {
    transport = 'json';
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw rejectError('INVALID_SHARE_PACKAGE', 'Share bundle is not valid JSON.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw rejectError('INVALID_SHARE_PACKAGE', 'Share bundle must be a JSON object.');
    }
    obj = parsed as Record<string, unknown>;
  } else {
    throw rejectError(
      'INVALID_SHARE_PACKAGE',
      'Unrecognized share format. Provide a crossnode-node share code or a .crossnode-node.json bundle.',
    );
  }

  const format = obj.format;
  if (expectedFormat && format !== expectedFormat) {
    throw rejectError('INVALID_SHARE_PACKAGE', 'Share format header does not match its prefix.');
  }
  if (format !== 'crossnode.node-share' && format !== 'crossnode.node-share-encrypted') {
    throw rejectError('INVALID_SHARE_PACKAGE', 'Unsupported or missing share package format.');
  }

  assertSupportedShareVersion(obj, currentAppVersion);

  if (format === 'crossnode.node-share-encrypted') {
    const envelope = nodeShareEncryptedEnvelopeSchema.safeParse(obj);
    if (!envelope.success) {
      throw rejectError(
        'INVALID_SHARE_PACKAGE',
        'Encrypted share package does not match the protocol schema.',
      );
    }
    return { transport, encrypted: true, envelope: envelope.data };
  }

  const payload = nodeSharePayloadSchema.safeParse(obj);
  if (!payload.success) {
    throw rejectError(
      'INVALID_SHARE_PACKAGE',
      'Share package does not match the protocol schema.',
    );
  }
  return { transport, encrypted: false, payload: payload.data };
}

function safePrivateKeyBasename(filePath: string | undefined): string | null {
  if (!filePath) return null;
  // path.win32.basename splits on both '/' and '\\', handling paths from any OS cleanly.
  const base = path.win32.basename(filePath);
  const parsed = privateKeyNameSchema.safeParse(base);
  return parsed.success ? parsed.data : null;
}

function extractSharedNode(config: NodeConfig): SharedNode {
  const authHint = config.private_key_file ? ('private_key' as const) : ('password' as const);
  return sharedNodeSchema.parse({
    name: config.name,
    remote_platform: config.remote_platform ?? 'linux',
    host: config.host,
    port: config.port,
    username: config.username,
    execution_user: config.execution_user ?? null,
    host_key_sha256: config.host_key_sha256,
    remote_root: config.remote_root,
    remote_node: config.remote_node,
    remote_claude: config.remote_claude ?? null,
    remote_codex: config.remote_codex ?? null,
    remote_dsh: config.remote_dsh ?? null,
    ...(config.remote_minimax !== undefined ? { remote_minimax: config.remote_minimax } : {}),
    ...(config.remote_zcode !== undefined ? { remote_zcode: config.remote_zcode } : {}),
    ...(config.remote_grok !== undefined ? { remote_grok: config.remote_grok } : {}),
    ...(config.remote_hermes !== undefined ? { remote_hermes: config.remote_hermes } : {}),
    auth_hint: authHint,
    private_key_name: authHint === 'private_key' ? safePrivateKeyBasename(config.private_key_file) : null,
  });
}

function extractSharedAgent(profile: AgentProfileRecord): SharedAgent {
  return sharedAgentSchema.parse({
    name: profile.name,
    provider: profile.provider,
    ...(profile.executable !== undefined ? { executable: profile.executable } : {}),
    executable_args: profile.executable_args,
    ...(profile.model !== undefined ? { model: profile.model } : {}),
    ...(profile.model_provider !== undefined ? { model_provider: profile.model_provider } : {}),
    ...(profile.reasoning_effort !== undefined
      ? { reasoning_effort: profile.reasoning_effort }
      : {}),
    ...(profile.subagent_policy !== undefined ? { subagent_policy: profile.subagent_policy } : {}),
    web_search: profile.web_search,
    ...(profile.max_turns !== undefined ? { max_turns: profile.max_turns } : {}),
    environment_keys: profile.environment_keys,
    ...(profile.native_config !== undefined ? { native_config: profile.native_config } : {}),
    ...(profile.dsh !== undefined ? { dsh: profile.dsh } : {}),
  });
}

function sharedNodeToConfigFields(
  shared: SharedNode,
  options: { nameOverride?: string; privateKeyFile?: string } = {},
) {
  return {
    name: options.nameOverride ?? shared.name,
    host: shared.host,
    port: shared.port,
    username: shared.username,
    host_key_sha256: shared.host_key_sha256,
    ...(options.privateKeyFile ? { private_key_file: options.privateKeyFile } : {}),
    ...(shared.execution_user !== null ? { execution_user: shared.execution_user } : {}),
    remote_platform: shared.remote_platform,
    remote_root: shared.remote_root,
    remote_node: shared.remote_node,
    ...(shared.remote_claude !== null ? { remote_claude: shared.remote_claude } : {}),
    ...(shared.remote_codex !== null ? { remote_codex: shared.remote_codex } : {}),
    ...(shared.remote_dsh !== null ? { remote_dsh: shared.remote_dsh } : {}),
    ...(shared.remote_minimax ? { remote_minimax: shared.remote_minimax } : {}),
    ...(shared.remote_zcode ? { remote_zcode: shared.remote_zcode } : {}),
    ...(shared.remote_grok ? { remote_grok: shared.remote_grok } : {}),
    ...(shared.remote_hermes ? { remote_hermes: shared.remote_hermes } : {}),
  };
}

function normalizeForRuntimeCompare(config: NodeConfig): NodeConfig {
  return {
    ...config,
    remote_platform: config.remote_platform ?? 'linux',
  };
}

function computeDiffFields(existing: NodeConfig, shared: SharedNode): string[] {
  const diffs: string[] = [];
  if (existing.name !== shared.name) diffs.push('name');
  if ((existing.remote_platform ?? 'linux') !== shared.remote_platform) diffs.push('remote_platform');
  if (existing.host !== shared.host) diffs.push('host');
  if (existing.port !== shared.port) diffs.push('port');
  if (existing.username !== shared.username) diffs.push('username');
  if ((existing.execution_user ?? null) !== shared.execution_user) diffs.push('execution_user');
  if (existing.host_key_sha256 !== shared.host_key_sha256) diffs.push('host_key_sha256');
  if (existing.remote_root !== shared.remote_root) diffs.push('remote_root');
  if (existing.remote_node !== shared.remote_node) diffs.push('remote_node');
  if ((existing.remote_claude ?? null) !== shared.remote_claude) diffs.push('remote_claude');
  if ((existing.remote_codex ?? null) !== shared.remote_codex) diffs.push('remote_codex');
  if ((existing.remote_dsh ?? null) !== shared.remote_dsh) diffs.push('remote_dsh');
  if ((existing.remote_minimax ?? null) !== (shared.remote_minimax ?? null)) diffs.push('remote_minimax');
  if ((existing.remote_zcode ?? null) !== (shared.remote_zcode ?? null)) diffs.push('remote_zcode');
  if ((existing.remote_grok ?? null) !== (shared.remote_grok ?? null)) diffs.push('remote_grok');
  if ((existing.remote_hermes ?? null) !== (shared.remote_hermes ?? null)) diffs.push('remote_hermes');
  return diffs;
}

function isIdentityChanged(existing: NodeConfig, shared: SharedNode): boolean {
  return nodeIdentityFields.some((field) => {
    if (field === 'execution_user') {
      return (existing.execution_user ?? null) !== shared.execution_user;
    }
    return existing[field] !== shared[field];
  });
}

function mintNodeId(backend: Backend, name: string): string {
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'node';
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = `node-${slug}-${randomBytes(4).toString('hex')}`;
    const exists =
      backend.db.prepare('SELECT 1 FROM nodes WHERE id=?').get(candidate) ||
      backend.db.prepare('SELECT 1 FROM retired_nodes WHERE id=?').get(candidate);
    if (!exists) return candidate;
  }
  return 'node-' + randomUUID();
}

function mintAgentProfileId(backend: Backend, name: string, provider: string): string {
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || provider;
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = `agent-${slug}-${randomBytes(4).toString('hex')}`;
    if (!backend.db.prepare('SELECT 1 FROM agent_profiles WHERE id=?').get(candidate)) {
      return candidate;
    }
  }
  return 'agent-' + randomUUID();
}

export async function exportNodeShare(
  backend: Backend,
  input: NodeShareExportParams,
): Promise<NodeShareExportResult> {
  const params = nodeShareExportSchema.parse(input);
  let config: NodeConfig;
  try {
    config = backend.nodes.config(params.node_id);
  } catch (error) {
    markRequestRejected(error);
    throw error;
  }

  // SECURITY INVARIANT: Never read from Nodes.poolSecrets or CredentialVault.resolve.
  if (params.include_ssh_password) {
    if (config.private_key_file) {
      throw rejectError(
        'UNSUPPORTED_AUTH_MODE',
        'Private-key nodes cannot export an SSH password.',
      );
    }
    if (!params.password_override) {
      throw rejectError(
        'AUTH_REQUIRED',
        'Enter the SSH password explicitly to include it in an encrypted share package.',
      );
    }
  }

  const sharedNode = extractSharedNode(config);

  let agents: SharedAgent[] = [];
  if (params.include_agents !== false) {
    const nodeProfiles = backend.agentProfiles
      .list(false)
      .filter((profile) => profile.node_id === params.node_id);
    let selectedProfiles = nodeProfiles;
    if (params.agent_profile_ids !== undefined) {
      const byId = new Map(nodeProfiles.map((profile) => [profile.id, profile]));
      const seen = new Set<string>();
      selectedProfiles = [];
      for (const profileId of params.agent_profile_ids) {
        if (seen.has(profileId)) continue;
        seen.add(profileId);
        const found = byId.get(profileId);
        if (!found) {
          throw rejectError(
            'NOT_FOUND',
            `Agent profile ${profileId} was not found as an active profile on this node.`,
          );
        }
        selectedProfiles.push(found);
      }
    }
    if (selectedProfiles.length > 64) {
      throw rejectError(
        'INVALID_REQUEST',
        'A share package can include at most 64 Agent profiles.',
      );
    }
    agents = selectedProfiles.map(extractSharedAgent);
  }

  const basePayload: NodeSharePayload = nodeSharePayloadSchema.parse({
    format: 'crossnode.node-share',
    version: NODE_SHARE_VERSION,
    min_app_version: NODE_SHARE_MIN_APP_VERSION,
    exported_at: new Date().toISOString(),
    node: sharedNode,
    agents,
  });

  const nodeSummary: NodeShareExportNodeSummary = {
    id: config.id,
    name: sharedNode.name,
    host: sharedNode.host,
    port: sharedNode.port,
    username: sharedNode.username,
    execution_user: sharedNode.execution_user,
    remote_platform: sharedNode.remote_platform,
    host_key_sha256: sharedNode.host_key_sha256,
    auth_hint: sharedNode.auth_hint,
    private_key_name: sharedNode.private_key_name,
  };

  const exportedAgents: NodeShareExportedAgentSummary[] = agents.map((agent) => ({
    name: agent.name,
    provider: agent.provider,
    model: agent.model ?? null,
  }));

  const shouldEncrypt = params.include_ssh_password || params.passphrase !== undefined;
  if (shouldEncrypt) {
    let generatedPassphrase: string | undefined;
    let effectivePassphrase: string;
    if (params.passphrase !== undefined) {
      validateEncryptPassphrase(params.passphrase);
      effectivePassphrase = params.passphrase;
    } else {
      generatedPassphrase = generateSharePassphrase();
      effectivePassphrase = generatedPassphrase;
    }
    const plaintext: EncryptedSharePlaintext = params.include_ssh_password
      ? {
          ...basePayload,
          credentials: {
            kind: 'ssh_password',
            password: params.password_override!,
          },
        }
      : basePayload;
    const envelope = await encryptSharePayload(plaintext, effectivePassphrase);
    return {
      share_code: encodeShareCode(envelope),
      json_bundle: envelope as unknown as Record<string, unknown>,
      filename: shareFilename(sharedNode.name, true),
      encrypted: true,
      includes_ssh_password: params.include_ssh_password,
      ...(generatedPassphrase ? { generated_passphrase: generatedPassphrase } : {}),
      node_summary: nodeSummary,
      agents_exported: exportedAgents,
    };
  }

  return {
    share_code: encodeShareCode(basePayload),
    json_bundle: basePayload as unknown as Record<string, unknown>,
    filename: shareFilename(sharedNode.name, false),
    encrypted: false,
    includes_ssh_password: false,
    node_summary: nodeSummary,
    agents_exported: exportedAgents,
  };
}

/** Pure local parse/decrypt preview: performs ZERO network calls. */
export async function previewNodeShare(
  backend: Backend,
  input: NodeSharePreviewParams,
): Promise<NodeSharePreviewResult> {
  const params = nodeSharePreviewSchema.parse(input);
  const parsed = parseRawShareInput(params.raw);

  let pkg: NodeSharePayload | EncryptedSharePlaintext;
  let encrypted = false;
  let includesSshPassword = false;

  if (parsed.encrypted) {
    encrypted = true;
    if (!params.passphrase) {
      return {
        locked: true,
        encrypted: true,
        version: parsed.envelope.version,
        min_app_version: parsed.envelope.min_app_version,
        meta: parsed.envelope.meta,
      };
    }
    pkg = await decryptShareEnvelope(parsed.envelope, params.passphrase);
    includesSshPassword = 'credentials' in pkg && pkg.credentials?.kind === 'ssh_password';
  } else {
    pkg = parsed.payload;
  }

  const candidateConfig = nodeSchema.parse({
    id: 'share-candidate',
    ...sharedNodeToConfigFields(pkg.node),
  });
  const candidateRuntimeHash = nodeRuntimeHash(normalizeForRuntimeCompare(candidateConfig));

  const matchedNodes = backend.nodes.list().filter(
    (node) =>
      node.host.toLowerCase() === pkg.node.host.toLowerCase() &&
      node.port === pkg.node.port &&
      node.username === pkg.node.username &&
      (node.execution_user ?? node.username) === (pkg.node.execution_user ?? pkg.node.username),
  );

  const existingMatches: NodeShareExistingMatch[] = matchedNodes.map((node) => {
    const existingConfig = backend.nodes.config(node.id);
    const exactRuntimeMatch =
      nodeRuntimeHash(normalizeForRuntimeCompare(existingConfig)) === candidateRuntimeHash;
    return {
      node_id: node.id,
      name: node.name,
      revision: node.revision,
      connected: node.connected,
      exact_runtime_match: exactRuntimeMatch,
      diff_fields: computeDiffFields(existingConfig, pkg.node),
      identity_changed: isIdentityChanged(existingConfig, pkg.node),
    };
  });

  const exactMatch = existingMatches.find((match) => match.exact_runtime_match) ?? null;
  const recommended_target_mode = exactMatch ? ('reuse' as const) : ('create' as const);
  const recommended_existing_node_id = exactMatch ? exactMatch.node_id : null;

  const agents: NodeSharePreviewAgent[] = pkg.agents.map((agent, index) => {
    const equivalent_profile_ids_by_node: Record<string, string> = {};
    for (const match of existingMatches) {
      try {
        const equivalent = backend.agentProfiles.findEquivalent({
          ...agent,
          id: `share-preview-${index}`,
          node_id: match.node_id,
        });
        if (equivalent) {
          equivalent_profile_ids_by_node[match.node_id] = equivalent.id;
        }
      } catch {
        // Ignore profile lookup errors for preview candidates.
      }
    }
    return {
      index,
      name: agent.name,
      provider: agent.provider,
      model: agent.model ?? null,
      reasoning_effort: agent.reasoning_effort ?? null,
      executable: agent.executable ?? null,
      has_native_config: agent.native_config !== undefined,
      equivalent_profile_ids_by_node,
    };
  });

  const credential_storage_available = Boolean(backend.nodes.credentialVault?.available);
  const warnings: string[] = [];
  if (!credential_storage_available && includesSshPassword) {
    warnings.push(
      'Saved SSH credential storage is unavailable on this platform. The shared SSH password will be used only for this session and will not be persisted across restarts.',
    );
  }
  if (pkg.node.auth_hint === 'private_key') {
    warnings.push(
      pkg.node.private_key_name
        ? `This node authenticates with an SSH private key (expected filename: ${pkg.node.private_key_name}). Select your local key file before connecting.`
        : 'This node authenticates with an SSH private key. Select your local key file before connecting.',
    );
  }
  if (existingMatches.some((match) => match.identity_changed)) {
    warnings.push(
      'An existing local node with the same host and user has a different SSH host key fingerprint or server identity.',
    );
  } else if (existingMatches.length > 0 && !exactMatch) {
    warnings.push(
      'An existing local node matches this server host and user, but its runtime configuration differs. Creating a separate node is recommended unless you intend to overwrite it.',
    );
  }

  return {
    locked: false,
    encrypted,
    version: pkg.version,
    min_app_version: pkg.min_app_version,
    exported_at: pkg.exported_at,
    includes_ssh_password: includesSshPassword,
    node: pkg.node,
    agents,
    existing_matches: existingMatches,
    recommended_target_mode,
    recommended_existing_node_id,
    credential_storage_available,
    warnings,
  };
}

export async function importNodeShare(
  backend: Backend,
  input: NodeShareImportParams,
): Promise<NodeShareImportResult> {
  const params = nodeShareImportSchema.parse(input);
  if (params.confirm_share_trust !== true) {
    throw rejectError(
      'TRUST_CONFIRMATION_REQUIRED',
      'Confirm that you trust this share package and its SSH host key fingerprint before importing.',
    );
  }

  const parsed = parseRawShareInput(params.raw);
  let pkg: NodeSharePayload | EncryptedSharePlaintext;
  if (parsed.encrypted) {
    if (!params.passphrase) {
      throw rejectError(
        'INVALID_SHARE_PASSPHRASE',
        'A passphrase is required to unlock this encrypted share package.',
      );
    }
    pkg = await decryptShareEnvelope(parsed.envelope, params.passphrase);
  } else {
    pkg = parsed.payload;
  }

  // Validate selected_agent_indices before making any network or database changes.
  let selectedIndices: number[];
  if (params.selected_agent_indices !== undefined) {
    const seen = new Set<number>();
    selectedIndices = [];
    for (const index of params.selected_agent_indices) {
      if (index < 0 || index >= pkg.agents.length) {
        throw rejectError(
          'INVALID_REQUEST',
          `Selected agent index ${index} is out of range for this share package.`,
        );
      }
      if (!seen.has(index)) {
        seen.add(index);
        selectedIndices.push(index);
      }
    }
  } else {
    selectedIndices = pkg.agents.map((_, index) => index);
  }

  // Resolve target node preconditions before probing or mutating.
  let existingBefore: NodeConfig | undefined;
  if (params.target_mode === 'reuse' || params.target_mode === 'update') {
    if (!params.existing_node_id) {
      throw rejectError(
        'INVALID_REQUEST',
        `Target mode '${params.target_mode}' requires an existing_node_id.`,
      );
    }
    try {
      existingBefore = backend.nodes.config(params.existing_node_id);
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
  }

  const privateKeyFile =
    params.credentials?.private_key_file ??
    (params.target_mode === 'update' && pkg.node.auth_hint === 'private_key'
      ? existingBefore?.private_key_file
      : undefined);

  const candidateFields = sharedNodeToConfigFields(pkg.node, {
    nameOverride: params.name_override,
    privateKeyFile,
  });

  if (params.target_mode === 'reuse') {
    const candidateConfig = nodeSchema.parse({
      id: existingBefore!.id,
      ...candidateFields,
    });
    if (
      nodeRuntimeHash(normalizeForRuntimeCompare(existingBefore!)) !==
      nodeRuntimeHash(normalizeForRuntimeCompare(candidateConfig))
    ) {
      throw rejectError(
        'VERSION_CONFLICT',
        'The selected existing node does not match the share package runtime configuration.',
      );
    }
  } else if (params.target_mode === 'update') {
    if (params.expected_revision === undefined) {
      throw rejectError(
        'INVALID_REQUEST',
        'Updating an existing node requires expected_revision.',
      );
    }
    const currentNode = backend.nodes.get(existingBefore!.id);
    if (currentNode.revision !== params.expected_revision) {
      throw rejectError(
        'VERSION_CONFLICT',
        'Node configuration changed. Reload before applying the share package update.',
      );
    }
  }

  const connectNow = params.connect_now !== false;
  let hostKeyProbe: NodeShareHostKeyProbe;
  let trustNote: NodeShareImportResult['trust_note'];

  if (connectNow) {
    let probe: Awaited<ReturnType<Backend['nodeOnboarding']['identities']['inspect']>>;
    try {
      probe = await backend.nodeOnboarding.identities.inspect({
        host: pkg.node.host,
        port: pkg.node.port,
      });
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
    if (probe.revoked) {
      throw rejectError(
        'SSH_HOST_KEY_REVOKED',
        'The live server SSH host key is marked revoked in known_hosts. Import blocked.',
      );
    }
    if (probe.fingerprint !== pkg.node.host_key_sha256) {
      throw rejectError(
        'SSH_HOST_KEY_MISMATCH',
        'The live server fingerprint does not match the share package.',
        { expected: pkg.node.host_key_sha256, actual: probe.fingerprint },
      );
    }
    hostKeyProbe = {
      checked: true,
      fingerprint: probe.fingerprint,
      trust: probe.trust,
      matches_share: true,
    };
    trustNote = probe.trust === 'known' ? 'known_host' : 'share_trusted';
  } else {
    hostKeyProbe = {
      checked: false,
      fingerprint: null,
      trust: null,
      matches_share: null,
    };
    trustNote = 'unverified_offline';
  }

  let nodeId: string;
  let nodeAction: NodeShareImportResult['node_action'];

  if (params.target_mode === 'reuse') {
    nodeId = existingBefore!.id;
    nodeAction = 'reused';
    if (!connectNow) {
      trustNote = backend.nodes.hasPendingTrust(nodeId) ? 'unverified_offline' : 'known_host';
    }
  } else if (params.target_mode === 'update') {
    nodeId = existingBefore!.id;
    const before = existingBefore!;
    const nextCandidate = nodeSchema.parse({ id: nodeId, ...candidateFields });
    const connectionChanged =
      canonical({ ...before, name: '' }) !== canonical({ ...nextCandidate, name: '' });
    if (connectionChanged) {
      await backend.nodeConnections.assertEditable(nodeId);
    }
    const identityChanged = nodeIdentityFields.some((key) => before[key] !== nextCandidate[key]);
    backend.nodes.update({
      ...candidateFields,
      node_id: nodeId,
      expected_revision: params.expected_revision!,
      confirm_identity_change: identityChanged ? params.confirm_identity_change : false,
    });
    if (connectionChanged) {
      backend.agentDiscovery.cancelNode(nodeId);
      await backend.nodeConnections.disconnect(nodeId, before);
    }
    backend.nodeTelemetry.invalidate(nodeId);
    const after = backend.nodes.config(nodeId);
    if (
      (
        ['host', 'port', 'username', 'host_key_sha256', 'execution_user', 'private_key_file'] as const
      ).some((key) => before[key] !== after[key])
    ) {
      if (backend.nodes.credentialVault) {
        await backend.nodes.forgetCredentials(nodeId).catch(() => {});
      }
    }
    for (const host of backend.hosts.values()) backend.revokeUncertainSessions(host);
    nodeAction = 'updated';
  } else {
    nodeId = mintNodeId(backend, candidateFields.name);
    backend.nodes.register({
      id: nodeId,
      ...candidateFields,
    });
    nodeAction = 'created';
  }

  // Offline import marks newly created/updated nodes as pending_trust so the first future connect
  // requires explicit trust confirmation.
  if (!connectNow && nodeAction !== 'reused') {
    backend.nodes.markPendingTrust(nodeId, 'share_import');
  }

  let connected = backend.nodes.live.has(nodeId);
  let connectError: { code: string; message: string } | undefined;
  let credentialSave: Awaited<ReturnType<Nodes['connect']>>['credential_save'];

  if (connectNow) {
    const wasConnected = connected;
    const sharedPassword =
      'credentials' in pkg && pkg.credentials?.kind === 'ssh_password'
        ? pkg.credentials.password
        : undefined;
    const password = params.credentials?.password ?? sharedPassword;
    const keyPassphrase = params.credentials?.passphrase;
    const connectCreds: { password?: string; passphrase?: string } = {
      ...(password !== undefined ? { password } : {}),
      ...(keyPassphrase !== undefined ? { passphrase: keyPassphrase } : {}),
    };
    try {
      const connectResult = await backend.nodes.connect(nodeId, connectCreds, undefined, {
        remember_credentials: params.remember_credentials !== false,
        use_saved_credentials: params.credentials?.use_saved_credentials ?? true,
        confirm_pending_trust: true,
      });
      credentialSave = connectResult.credential_save;
      connected = true;
      const parent = await backend.nodeConnections.enable(nodeId);
      await backend.connectionAuthentication.restore(parent?.connection_ids).catch(() => {});
      backend.agentDiscovery.start({ node_id: nodeId });
      if (nodeAction === 'reused' && wasConnected) {
        backend.prewarmRuntime(nodeId);
      }
    } catch (error) {
      connected = backend.nodes.live.has(nodeId);
      connectError = publicError(error);
    } finally {
      connectCreds.password = undefined;
      connectCreds.passphrase = undefined;
    }
  }

  // Batch import selected agents with per-agent error isolation.
  const agentResults: NodeShareImportAgentResult[] = [];
  const shouldAutoTest = connectNow && connected && params.auto_test_agents !== false;

  for (const index of selectedIndices) {
    const sharedAgent = pkg.agents[index]!;
    try {
      const candidate: AgentProfile = agentProfileSchema.parse({
        ...sharedAgent,
        id: mintAgentProfileId(backend, sharedAgent.name, sharedAgent.provider),
        node_id: nodeId,
      });
      await backend.validateAgentStorage(candidate);
      const existingEq = backend.agentProfiles.findEquivalent(candidate);
      let status: 'created' | 'reused_equivalent';
      let profileRecord: AgentProfileRecord;
      if (existingEq) {
        status = 'reused_equivalent';
        profileRecord = existingEq;
      } else {
        status = 'created';
        profileRecord = backend.agentProfiles.create(candidate);
      }
      let testId: string | null = null;
      if (shouldAutoTest && profileRecord.id) {
        try {
          const {
            revision: _revision,
            created_at: _createdAt,
            updated_at: _updatedAt,
            archived_at: _archivedAt,
            ...profileForTest
          } = profileRecord;
          const started = await backend.agentTests.start({
            id: `share-test-${randomBytes(6).toString('hex')}`,
            profile: profileForTest,
            mode: 'configuration',
            confirm_model_call: false,
          });
          testId = started.id;
        } catch {
          testId = null;
        }
      }
      agentResults.push({
        index,
        name: sharedAgent.name,
        provider: sharedAgent.provider,
        status,
        profile_id: profileRecord.id,
        test_id: testId,
        error: null,
      });
    } catch (error) {
      agentResults.push({
        index,
        name: sharedAgent.name,
        provider: sharedAgent.provider,
        status: 'failed',
        profile_id: null,
        test_id: null,
        error: publicError(error),
      });
    }
  }

  backend.accountRefresh?.notify();
  const node = await backend.nodeConnections.connected(nodeId);

  return {
    node,
    node_action: nodeAction,
    connected,
    connect_error: connectError ?? null,
    host_key_probe: hostKeyProbe,
    trust_note: trustNote,
    credentials_saved: Boolean(credentialSave?.saved),
    credential_save_reason: credentialSave?.reason ?? null,
    cns_prewarm_started: connectNow && connected,
    agents: agentResults,
  };
}
