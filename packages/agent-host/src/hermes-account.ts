import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import {
  hasExplicitProxy,
  parseWindowsProxyServer,
  readWindowsSystemProxy,
} from './antigravity-proxy.ts';
import { probeHermesAcp } from './hermes-acp-probe.ts';
import { agentEnvironment } from './runtime-settings.ts';

type ObjectValue = Record<string, unknown>;
const record = (value: unknown): value is ObjectValue =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const cleanText = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value)
    ? value.trim()
    : null;

const label = z
  .string()
  .min(1)
  .max(320)
  .refine((value) => !/[\x00-\x1f\x7f]/.test(value));

const DEFAULT_NO_PROXY = 'localhost,127.0.0.1,::1';
const PROXY_CACHE_MS = 10_000;
let cachedHermesProxy: { at: number; value: Promise<Record<string, string>> } | undefined;

export const hermesAccountSchema = z
  .object({
    source: z.literal('hermes_acp'),
    status: z.enum(['available', 'unauthenticated', 'unavailable', 'unsupported']),
    email: label.nullable().default(null),
    subscription: label.nullable().default(null),
    auth_method: label.nullable().default(null),
    observed_at: z.string().datetime().nullable().default(null),
    checked_at: z.string().datetime(),
    stale: z.boolean().default(false),
    signed_in: z.boolean().nullable().default(null),
    plan: z.string().max(320).nullable().default(null),
    user_name: z.string().max(120).nullable().default(null),
    reason: z.string().max(100).nullable().default(null),
    message: z.string().max(400).nullable().default(null),
    /** Opaque display-cache login location; never a capability or credential. */
    scope_key: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  })
  .strict();

export type HermesAccount = z.infer<typeof hermesAccountSchema>;

export interface HermesNativeConfig {
  kind: 'hermes';
  hermes_home?: string;
}

export interface HermesConfigSnapshot {
  homeDir: string;
  configPath: string;
  exists: boolean;
  defaultModel: string | null;
  defaultProvider: string | null;
  configuredProviders: Array<{
    slug: string;
    name: string;
    models: string[];
  }>;
}

export function unavailableHermesAccount(
  reason: string,
  message: string | null = null,
): HermesAccount {
  return {
    source: 'hermes_acp',
    status: 'unavailable',
    email: null,
    subscription: null,
    auth_method: null,
    observed_at: null,
    checked_at: new Date().toISOString(),
    stale: false,
    signed_in: null,
    plan: null,
    user_name: null,
    reason: reason.slice(0, 100),
    message: cleanText(message, 400),
  };
}

export function unauthenticatedHermesAccount(
  reason = 'AUTHENTICATION_REQUIRED',
  message: string | null = null,
): HermesAccount {
  const now = new Date().toISOString();
  return {
    source: 'hermes_acp',
    status: 'unauthenticated',
    email: null,
    subscription: null,
    auth_method: null,
    observed_at: now,
    checked_at: now,
    stale: false,
    signed_in: false,
    plan: null,
    user_name: null,
    reason: reason.slice(0, 100),
    message: cleanText(message, 400),
  };
}

export function availableHermesAccount(fields?: {
  email?: string | null;
  plan?: string | null;
  user_name?: string | null;
  auth_method?: string | null;
}): HermesAccount {
  const now = new Date().toISOString();
  const email = cleanText(fields?.email, 320);
  const plan = cleanText(fields?.plan, 320);
  const userName = cleanText(fields?.user_name, 120);
  const authMethod = cleanText(fields?.auth_method, 320);
  return {
    source: 'hermes_acp',
    status: 'available',
    email,
    subscription: plan,
    auth_method: authMethod,
    observed_at: now,
    checked_at: now,
    stale: false,
    signed_in: true,
    plan,
    user_name: userName,
    reason: null,
    message: null,
  };
}

export function hermesHomeDirectory(
  nativeConfig?: HermesNativeConfig | null,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = nativeConfig?.hermes_home?.trim();
  if (explicit) return path.resolve(explicit);
  const envHome = env.HERMES_HOME?.trim();
  if (envHome) return path.resolve(envHome);
  const ambientHome = env !== process.env ? process.env.HERMES_HOME?.trim() : undefined;
  if (ambientHome) return path.resolve(ambientHome);
  const home =
    process.platform === 'win32'
      ? env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir()
      : env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
  return path.join(home, '.hermes');
}

export async function resolveHermesProxyEnv(
  env: NodeJS.ProcessEnv,
): Promise<Record<string, string>> {
  if (hasExplicitProxy(env)) return {};
  if (process.platform !== 'win32') return {};
  const now = Date.now();
  if (!cachedHermesProxy || now - cachedHermesProxy.at > PROXY_CACHE_MS) {
    cachedHermesProxy = {
      at: now,
      value: readWindowsSystemProxy()
        .then((setting) => {
          const endpoint = setting.enabled ? parseWindowsProxyServer(setting.server) : null;
          if (!endpoint) return {};
          const proxyUrl = `http://${endpoint.host}:${endpoint.port}`;
          const out: Record<string, string> = {
            HTTP_PROXY: proxyUrl,
            HTTPS_PROXY: proxyUrl,
          };
          if (!env.NO_PROXY && !env.no_proxy) out.NO_PROXY = DEFAULT_NO_PROXY;
          return out;
        })
        .catch(() => ({})),
    };
  }
  return cachedHermesProxy.value;
}

export async function prepareHermesChildEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  nativeConfig?: HermesNativeConfig | null,
): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  env.HERMES_HOME = hermesHomeDirectory(nativeConfig, env);
  // Ensure Python UTF-8 stdio on all platforms for clean JSON-RPC framing.
  if (!env.PYTHONUTF8) env.PYTHONUTF8 = '1';
  const proxyEnv = await resolveHermesProxyEnv(env);
  for (const [key, value] of Object.entries(proxyEnv)) {
    if (value && !env[key]) env[key] = value;
  }
  return env;
}

function extractDeclaredModels(raw: unknown): string[] {
  const models: string[] = [];
  const seen = new Set<string>();
  const add = (value: unknown) => {
    const id = cleanText(value, 200);
    if (id && !seen.has(id)) {
      seen.add(id);
      models.push(id);
    }
  };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') add(item);
      else if (record(item)) add(item.id ?? item.model ?? item.name);
    }
  } else if (record(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (value === false) continue;
      if (record(value) && value.enabled === false) continue;
      add(key);
    }
  }
  return models;
}

/**
 * Read non-secret model and provider metadata from `$HERMES_HOME/config.yaml`.
 * Never reads or returns API keys or `.env` values.
 */
export async function readHermesConfigSnapshot(
  nativeConfig?: HermesNativeConfig | null,
  env: NodeJS.ProcessEnv = process.env,
): Promise<HermesConfigSnapshot> {
  const homeDir = hermesHomeDirectory(nativeConfig, env);
  const configPath = path.join(homeDir, 'config.yaml');
  let raw: string;
  try {
    raw = await fs.readFile(configPath, 'utf8');
  } catch {
    return {
      homeDir,
      configPath,
      exists: false,
      defaultModel: null,
      defaultProvider: null,
      configuredProviders: [],
    };
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch {
    return {
      homeDir,
      configPath,
      exists: true,
      defaultModel: null,
      defaultProvider: null,
      configuredProviders: [],
    };
  }
  if (!record(parsed)) {
    return {
      homeDir,
      configPath,
      exists: true,
      defaultModel: null,
      defaultProvider: null,
      configuredProviders: [],
    };
  }

  const modelBlock = record(parsed.model) ? parsed.model : undefined;
  const defaultModel =
    cleanText(modelBlock?.default, 200) ??
    (typeof parsed.model === 'string' ? cleanText(parsed.model, 200) : null);
  const defaultProvider = cleanText(modelBlock?.provider, 120);

  const configuredProviders: Array<{ slug: string; name: string; models: string[] }> = [];
  const providersBlock = record(parsed.providers) ? parsed.providers : undefined;
  if (providersBlock) {
    for (const [key, entry] of Object.entries(providersBlock)) {
      if (!record(entry) || entry.enabled === false) continue;
      const slug = key.trim().toLowerCase().startsWith('custom:')
        ? key.trim().toLowerCase()
        : `custom:${key.trim().toLowerCase()}`;
      const name = cleanText(entry.name, 120) ?? key.trim();
      const single = cleanText(entry.model, 200);
      const declared = extractDeclaredModels(entry.models);
      const merged = single && !declared.includes(single) ? [single, ...declared] : declared;
      configuredProviders.push({ slug, name, models: merged });
    }
  }
  if (Array.isArray(parsed.custom_providers)) {
    for (const entry of parsed.custom_providers) {
      if (!record(entry) || entry.enabled === false) continue;
      const name = cleanText(entry.name, 120);
      if (!name) continue;
      const slug = `custom:${name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}`;
      const single = cleanText(entry.model, 200);
      const declared = extractDeclaredModels(entry.models);
      const merged = single && !declared.includes(single) ? [single, ...declared] : declared;
      if (!configuredProviders.some((item) => item.slug === slug)) {
        configuredProviders.push({ slug, name, models: merged });
      }
    }
  }

  return {
    homeDir,
    configPath,
    exists: true,
    defaultModel,
    defaultProvider,
    configuredProviders,
  };
}

export interface HermesAccountOptions {
  provider?: string;
  executable?: string;
  executable_args?: string[];
  environment_keys?: string[];
  nativeConfig?: HermesNativeConfig | null;
  native_config?: Record<string, unknown> | null;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function resolveHermesNativeConfig(options: HermesAccountOptions): HermesNativeConfig | undefined {
  if (options.nativeConfig?.kind === 'hermes') return options.nativeConfig;
  if (options.native_config?.kind === 'hermes') {
    const home =
      typeof options.native_config.hermes_home === 'string' &&
      options.native_config.hermes_home.trim()
        ? options.native_config.hermes_home.trim()
        : undefined;
    return { kind: 'hermes', ...(home ? { hermes_home: home } : {}) };
  }
  return undefined;
}

export async function readHermesAccount(options: HermesAccountOptions): Promise<HermesAccount> {
  if (options.provider && options.provider !== 'hermes') {
    return unavailableHermesAccount('PROVIDER_MISMATCH');
  }
  const executable = options.executable?.trim() || 'hermes';
  const nativeConfig = resolveHermesNativeConfig(options);
  const baseEnv = agentEnvironment(options.environment_keys ?? []);
  const env = await prepareHermesChildEnvironment(baseEnv, nativeConfig);
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 20_000, 3_000), 30_000);

  if (options.signal?.aborted) return unavailableHermesAccount('CANCELLED');

  const [acpProbe, configSnapshot] = await Promise.all([
    probeHermesAcp({
      executable,
      executableArgs: options.executable_args ?? [],
      env,
      timeoutMs,
      signal: options.signal,
      openSession: false,
    }),
    readHermesConfigSnapshot(nativeConfig, env),
  ]);

  if (options.signal?.aborted) return unavailableHermesAccount('CANCELLED');
  if (acpProbe.enoent) {
    return unavailableHermesAccount('EXECUTABLE_NOT_FOUND', `Hermes CLI not found: ${executable}`);
  }
  if (acpProbe.signedIn) {
    const providerLabel =
      cleanText(acpProbe.authMethodId, 120) ??
      cleanText(configSnapshot.defaultProvider, 120) ??
      'configured';
    return availableHermesAccount({
      plan: providerLabel,
      user_name: cleanText(acpProbe.authMethodName, 120),
      auth_method: providerLabel,
    });
  }
  if (acpProbe.authError === 'AUTHENTICATION_REQUIRED') {
    return unauthenticatedHermesAccount(
      'AUTHENTICATION_REQUIRED',
      'Configure a provider with `hermes setup` or `hermes model`.',
    );
  }
  if (acpProbe.authError === 'NETWORK_UNREACHABLE') {
    return unavailableHermesAccount(
      'NETWORK_UNREACHABLE',
      'Cannot reach the configured Hermes model provider.',
    );
  }
  if (configSnapshot.exists && configSnapshot.defaultProvider) {
    return unavailableHermesAccount(
      'ACCOUNT_READ_FAILED',
      cleanText(acpProbe.stderrText, 400) ??
        `Hermes ACP probe failed (${acpProbe.protocolError ?? 'unknown'}).`,
    );
  }
  return unauthenticatedHermesAccount(
    'AUTHENTICATION_REQUIRED',
    'Configure a provider with `hermes setup` or `hermes model`.',
  );
}
