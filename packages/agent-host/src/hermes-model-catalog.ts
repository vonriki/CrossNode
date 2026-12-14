import { acpSelectChoices } from './acp-config-options.ts';
import { modelIdentifier } from '../../contracts/src/model-identifier.ts';
import {
  prepareHermesChildEnvironment,
  readHermesConfigSnapshot,
  type HermesNativeConfig,
} from './hermes-account.ts';
import { probeHermesAcp } from './hermes-acp-probe.ts';
import {
  emptyModelCatalog,
  effortId,
  modelCatalogSchema,
  sortReasoningEfforts,
  type CatalogModel,
  type CatalogProfile,
  type ModelCatalog,
} from './model-catalog.ts';
import { agentEnvironment } from './runtime-settings.ts';

type ObjectValue = Record<string, unknown>;
const record = (value: unknown): value is ObjectValue =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const cleanText = (value: unknown, max = 200): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value)
    ? value.trim()
    : undefined;

const CATALOG_TIMEOUT_MS = 25_000;

function modelId(value: unknown): string | undefined {
  const id = cleanText(value);
  return id && modelIdentifier.test(id) ? id : undefined;
}

function encodeHermesChoiceId(provider: string | null | undefined, model: string): string {
  const trimmedModel = model.trim();
  if (!trimmedModel) return '';
  if (trimmedModel.includes(':')) return trimmedModel;
  const trimmedProvider = provider?.trim().toLowerCase();
  return trimmedProvider ? `${trimmedProvider}:${trimmedModel}` : trimmedModel;
}

function extractProviderFromChoice(id: string): string {
  const colon = id.indexOf(':');
  if (colon <= 0) return 'hermes';
  if (id.startsWith('custom:')) {
    const second = id.indexOf(':', 'custom:'.length);
    return second > 0 ? id.slice(0, second) : 'custom';
  }
  return id.slice(0, colon);
}

function parseEffortOptions(configOptions: unknown): {
  efforts: Array<{ id: string; name: string }>;
  current: string | null;
} {
  if (!Array.isArray(configOptions)) return { efforts: [], current: null };
  for (const option of configOptions) {
    if (!record(option)) continue;
    const id = typeof option.id === 'string' ? option.id.toLowerCase() : '';
    const category = typeof option.category === 'string' ? option.category.toLowerCase() : '';
    if (
      id !== 'reasoning_effort' &&
      id !== 'thought_level' &&
      id !== 'thinking_effort' &&
      category !== 'thought_level'
    ) {
      continue;
    }
    const rawOptions = acpSelectChoices(option.options);
    const seenEfforts = new Set<string>();
    const efforts: Array<{ id: string; name: string }> = [];
    for (const item of rawOptions) {
      if (!record(item)) continue;
      const val = cleanText(item.value, 39);
      if (!val || !effortId.test(val) || seenEfforts.has(val)) continue;
      seenEfforts.add(val);
      efforts.push({ id: val, name: cleanText(item.name, 200) ?? val });
    }
    const selected = cleanText(option.currentValue, 39);
    const current = selected && effortId.test(selected) ? selected : null;
    return { efforts: sortReasoningEfforts(efforts), current };
  }
  return { efforts: [], current: null };
}

/**
 * Parse Hermes ACP `models` (`availableModels` + `currentModelId`) and optional `configOptions`
 * into a Crossnode `ModelCatalog`.
 */
export function hermesModels(
  configOptions: unknown,
  availableModelsInput?: unknown,
): ModelCatalog {
  const out = emptyModelCatalog('hermes');
  const { efforts, current: currentEffort } = parseEffortOptions(configOptions);

  let currentModel: string | null = null;
  const models: CatalogModel[] = [];
  const seen = new Set<string>();
  const addModel = (value: unknown, item: ObjectValue) => {
    const id = modelId(value);
    if (!id || seen.has(id)) return;
    seen.add(id);
    const description = cleanText(item.description, 2000);
    models.push({
      id,
      name: cleanText(item.name) ?? id,
      reasoning_efforts: efforts,
      default_reasoning_effort: currentEffort,
      is_default: false,
      provider: extractProviderFromChoice(id),
      ...(description ? { description } : {}),
    });
  };

  if (Array.isArray(configOptions)) {
    for (const option of configOptions) {
      if (!record(option)) continue;
      const id = typeof option.id === 'string' ? option.id.toLowerCase() : '';
      const category = typeof option.category === 'string' ? option.category.toLowerCase() : '';
      if (id !== 'model' && category !== 'model') continue;
      const cur = modelId(option.currentValue);
      if (cur) currentModel = cur;
      for (const item of acpSelectChoices(option.options)) {
        if (!record(item)) continue;
        addModel(item.value, item);
      }
      break;
    }
  }

  const modelObj = record(availableModelsInput) ? availableModelsInput : undefined;
  const availableList = Array.isArray(availableModelsInput)
    ? availableModelsInput
    : Array.isArray(modelObj?.availableModels)
      ? modelObj.availableModels
      : [];
  const stateCurrent = modelId(modelObj?.currentModelId);
  if (stateCurrent && !currentModel) currentModel = stateCurrent;

  for (const item of availableList) {
    if (!record(item)) continue;
    addModel(item.modelId ?? item.id, item);
  }

  if (models.length === 0) {
    return out;
  }

  if (currentModel && !seen.has(currentModel)) {
    seen.add(currentModel);
    models.unshift({
      id: currentModel,
      name: currentModel,
      reasoning_efforts: efforts,
      default_reasoning_effort: currentEffort,
      is_default: true,
      provider: extractProviderFromChoice(currentModel),
    });
  }

  const effectiveDefault = currentModel ?? models[0]!.id;
  for (const entry of models) {
    entry.is_default = entry.id === effectiveDefault;
  }

  return modelCatalogSchema.parse({
    provider: 'hermes',
    models: models.slice(0, 200),
    current_model: effectiveDefault,
    current_reasoning_effort: currentEffort,
    source: 'agent',
    reason: null,
    model_called: false,
    checked_at: new Date().toISOString(),
  });
}

export function buildHermesResidentCatalog(nativeSession: ObjectValue): ModelCatalog | null {
  const catalog = hermesModels(
    nativeSession.configOptions,
    nativeSession.models ?? nativeSession.modelState,
  );
  if (catalog.reason || catalog.models.length === 0) return null;
  catalog.account = { signed_in: true };
  return catalog;
}

async function buildConfigFallbackCatalog(
  nativeConfig: HermesNativeConfig | undefined,
  env: NodeJS.ProcessEnv,
  reason: string | null,
  signedIn: boolean | undefined,
): Promise<ModelCatalog> {
  const snapshot = await readHermesConfigSnapshot(nativeConfig, env);
  const models: CatalogModel[] = [];
  const seen = new Set<string>();

  const pushModel = (rawId: string, name?: string, description?: string) => {
    const id = modelId(rawId);
    if (!id || seen.has(id)) return;
    seen.add(id);
    models.push({
      id,
      name: name ?? id,
      reasoning_efforts: [],
      default_reasoning_effort: null,
      is_default: false,
      provider: extractProviderFromChoice(id),
      ...(description ? { description } : {}),
    });
  };

  let defaultId: string | null = null;
  if (snapshot.defaultModel) {
    const encoded = encodeHermesChoiceId(snapshot.defaultProvider, snapshot.defaultModel);
    if (modelId(encoded)) {
      defaultId = encoded;
      pushModel(
        encoded,
        snapshot.defaultProvider
          ? `${snapshot.defaultProvider} · ${snapshot.defaultModel}`
          : snapshot.defaultModel,
        snapshot.defaultProvider ? `Provider: ${snapshot.defaultProvider}` : undefined,
      );
    }
  }

  for (const custom of snapshot.configuredProviders) {
    for (const declared of custom.models) {
      const encoded = encodeHermesChoiceId(custom.slug, declared);
      pushModel(encoded, `${custom.name} · ${declared}`, `Provider: ${custom.name}`);
    }
  }

  if (models.length === 0) {
    return modelCatalogSchema.parse({
      ...emptyModelCatalog('hermes', reason ?? 'MODEL_CATALOG_UNAVAILABLE'),
      ...(signedIn !== undefined ? { account: { signed_in: signedIn } } : {}),
    });
  }

  const effectiveDefault = defaultId ?? models[0]!.id;
  for (const entry of models) {
    entry.is_default = entry.id === effectiveDefault;
  }

  return modelCatalogSchema.parse({
    provider: 'hermes',
    models: models.slice(0, 200),
    current_model: effectiveDefault,
    current_reasoning_effort: null,
    source: 'native_configuration',
    reason,
    model_called: false,
    checked_at: new Date().toISOString(),
    ...(signedIn !== undefined ? { account: { signed_in: signedIn } } : {}),
  });
}

export async function readHermesModelCatalog(
  profile: CatalogProfile,
  signal?: AbortSignal,
): Promise<ModelCatalog> {
  const executable = profile.executable?.trim() || 'hermes';
  const nativeConfig: HermesNativeConfig | undefined =
    profile.native_config?.kind === 'hermes' ? profile.native_config : undefined;
  const baseEnv = agentEnvironment(profile.environment_keys ?? []);
  const env = await prepareHermesChildEnvironment(baseEnv, nativeConfig);

  if (signal?.aborted) {
    return emptyModelCatalog('hermes', 'CANCELLED');
  }

  const probe = await probeHermesAcp({
    executable,
    executableArgs: profile.executable_args ?? [],
    env,
    timeoutMs: CATALOG_TIMEOUT_MS,
    signal,
    openSession: true,
  });

  if (signal?.aborted) {
    return emptyModelCatalog('hermes', 'CANCELLED');
  }

  if (probe.initialized && (probe.models || probe.configOptions)) {
    const parsed = hermesModels(probe.configOptions, probe.models);
    if (parsed.models.length > 0) {
      return modelCatalogSchema.parse({
        ...parsed,
        account: { signed_in: probe.signedIn },
      });
    }
  }

  const reason = probe.enoent
    ? 'EXECUTABLE_NOT_FOUND'
    : probe.authError ?? probe.protocolError ?? null;
  return buildConfigFallbackCatalog(nativeConfig, env, reason, probe.initialized ? probe.signedIn : undefined);
}
