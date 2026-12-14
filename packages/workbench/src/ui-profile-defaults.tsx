import { useEffect, useId, useRef, useState } from 'react';
import { Icon } from './ui-icons.tsx';
import { t as agentT, useLocale } from './lib-i18n.ts';
import { mutate, read, type Params } from './lib-api.ts';
import { useResource } from './lib-hooks.ts';
import { forgetCachedLists } from './lib-list-cache.ts';
import { hasAdvancedEffort, setAdvancedEffort, useAdvancedEffort } from './lib-effort-style.ts';
import { formatDisplayModel, modelOptionDescription } from './lib-model-display.ts';
import { codexPermissionOption, selectedNativePermission, type NativeControlCapabilities, type NativePermissionOption } from './lib-native-controls.ts';
import type { Profile } from './lib-types.ts';
import { modelIdentifier } from '../../contracts/src/model-identifier-pattern.ts';
import { MenuButton, type MenuItem, type MenuSection } from './ui-menu.tsx';
import { effortName, useModelCatalog } from './ui-model-options.tsx';
import { nativePermissionDescription } from './ui-native-controls.tsx';
import { Button, Dialog, ErrorNote, Field, useAction } from './ui-kit.tsx';

type ProfileBody = Params<'agent_profiles.update'>['profile'];
type Capabilities = NativeControlCapabilities & { default_permission_id?: string | null };

/** Base permissions a new conversation can start with; Plan is a work mode, not a preset. */
export function profileDefaultPermissionChoices(capabilities: NativeControlCapabilities | undefined): NativePermissionOption[] {
  return (capabilities?.permissions ?? []).filter(
    (option) =>
      option.available !== false &&
      option.implementation !== 'crossnode' &&
      option.controls.permission_mode !== 'plan' &&
      option.controls.permission_mode !== 'crossnode_read_only',
  );
}

/** Codex native profile IDs the default can name (built-in IDs such as `:workspace` start with a colon). */
export const CODEX_PROFILE_ID_PATTERN = /^[A-Za-z0-9:._-]{1,64}$/;
const CODEX_PROFILE_PREFIX = 'codex-profile:';

/**
 * Codex-only default choices beside the fixed sandbox presets: follow the native configuration,
 * or a named native permission profile. A saved profile stays listed so it shows as checked.
 */
export function codexProfileDefaultChoices(storedPermission: string | null | undefined): NativePermissionOption[] {
  const choices = [codexPermissionOption({ mode: 'default' })];
  const saved = storedPermission?.startsWith(CODEX_PROFILE_PREFIX) ? storedPermission.slice(CODEX_PROFILE_PREFIX.length) : null;
  if (saved) choices.push(codexPermissionOption({ mode: 'profile', id: saved }));
  return choices;
}

type SubagentPolicy = 'off' | 'balanced' | 'aggressive';

function profileBody(
  profile: Profile,
  inference: { model: string | null; route: string | null; effort: string | null; subagentPolicy?: SubagentPolicy | null },
): ProfileBody {
  const {
    revision: _revision,
    created_at: _created,
    updated_at: _updated,
    archived_at: _archived,
    model: _model,
    model_provider: _route,
    reasoning_effort: _effort,
    subagent_policy: _subagentPolicy,
    ...base
  } = profile;
  const nextPolicy =
    inference.subagentPolicy !== undefined ? inference.subagentPolicy : (profile.subagent_policy ?? null);
  return {
    ...base,
    ...(inference.model ? { model: inference.model } : {}),
    ...(profile.provider === 'dsh' && inference.model && inference.route ? { model_provider: inference.route } : {}),
    ...(inference.effort ? { reasoning_effort: inference.effort } : {}),
    ...(nextPolicy ? { subagent_policy: nextPolicy } : {}),
  };
}

/** Short localized names that fit the overview cell; the native label stays in the menu. */
function permissionShortLabel(provider: string, option: NativePermissionOption): string {
  if (provider === 'claude') {
    switch (option.id) {
      case 'auto': return agentT('自动审查', 'Auto');
      case 'default': return agentT('默认', 'Default');
      case 'acceptEdits': return agentT('自动改文件', 'Accept edits');
      case 'bypassPermissions': return agentT('跳过确认', 'Bypass');
      case 'dontAsk': return agentT('不询问', "Don't ask");
    }
  }
  if (provider === 'minimax' || provider === 'zcode' || provider === 'grok' || provider === 'hermes') {
    switch (option.id) {
      case 'read-only': case 'read_only': return agentT('只读', 'Read-only');
      case 'default': return agentT('默认', 'Default');
      case 'auto': return agentT('自动', 'Auto');
      case 'full-access': case 'full_access': return agentT('完全访问', 'Full access');
    }
  }
  if (option.controls.codex_permissions?.mode === 'default') return agentT('跟随原生配置', 'Follow native config');
  if (option.controls.codex_permissions?.mode === 'profile') return option.controls.codex_permissions.id;
  switch (option.id) {
    case 'read-only': case 'read_only': return agentT('只读', 'Read-only');
    case 'workspace-untrusted': return agentT('工作区·原生', 'Workspace');
    case 'workspace-write': return agentT('工作区可写', 'Workspace write');
    case 'danger-full-access': case 'full_access': case 'full-access': return agentT('完全访问', 'Full access');
    case 'default': return agentT('Crossnode 工具', 'Crossnode tools');
    default: return option.label;
  }
}

type InferenceField = 'model' | 'effort' | 'subagent_policy';

/**
 * New-conversation defaults edited in place on the profile overview. Model and effort
 * are saved as a profile revision (new sessions only); the permission preset is stored
 * beside the profile so it never changes a runtime binding.
 */
export function ProfileSessionDefaults({
  profile,
  onSaved,
}: {
  profile: Profile;
  onSaved: (updated?: Profile) => void;
}) {
  useLocale();
  const archived = !!profile.archived_at;
  const action = useAction();
  const [catalogOpened, setCatalogOpened] = useState(false);
  const [manual, setManual] = useState(false);
  const [manualProfile, setManualProfile] = useState(false);
  const [pendingInference, setPendingInference] = useState<{
    model: string | null;
    route: string | null;
    effort: string | null;
    subagentPolicy?: SubagentPolicy | null;
  } | null>(null);
  const [pendingPermission, setPendingPermission] = useState<NativePermissionOption | null | undefined>(undefined);
  const { catalog, loading, error, reload } = useModelCatalog(profile, { enabled: catalogOpened, cache: true });
  const controls = useResource('profile-controls:' + profile.id, (signal) =>
    read('agent_profiles.controls', { agent_profile_id: profile.id }, signal) as Promise<Capabilities>,
  );
  const controlsDepsKey = [
    profile.provider,
    profile.node_id,
    profile.executable ?? '',
    (profile.executable_args ?? []).join('\x1f'),
  ].join('\0');
  const lastControlsScope = useRef({ id: profile.id, deps: controlsDepsKey });
  useEffect(() => {
    const prev = lastControlsScope.current;
    lastControlsScope.current = { id: profile.id, deps: controlsDepsKey };
    if (prev.id !== profile.id) {
      setPendingInference(null);
      setPendingPermission(undefined);
    } else if (prev.deps !== controlsDepsKey) {
      controls.reload();
    }
  }, [profile.id, controlsDepsKey, controls.reload]);

  const choices = catalog?.models ?? [];
  const model = pendingInference ? pendingInference.model : (profile.model ?? null);
  const route = pendingInference ? pendingInference.route : (profile.model_provider ?? null);
  const effort = pendingInference ? pendingInference.effort : (profile.reasoning_effort ?? null);
  const matches = (m: (typeof choices)[number], id: string | null | undefined, wanted: string | null) =>
    m.id === id && (!wanted || !m.provider || m.provider === wanted);
  const activeModel = model
    ? choices.find((m) => matches(m, model, route))
    : (choices.find((m) => matches(m, catalog?.current_model, catalog?.current_model_provider ?? null)) ??
      choices.find((m) => m.is_default));
  const efforts = activeModel?.reasoning_efforts ?? [];
  const effortText = (id: string) => effortName(id, efforts);
  // Unset defaults display (and check) what a new conversation would actually use.
  const effectiveModel = model ?? catalog?.current_model ?? null;
  const effectiveRoute = model ? route : (catalog?.current_model_provider ?? null);
  const effectiveEffort =
    effort ?? activeModel?.default_reasoning_effort ?? (!model ? (catalog?.current_reasoning_effort ?? null) : null);

  const saveInference = (
    field: InferenceField,
    next: { model: string | null; route: string | null; effort: string | null; subagentPolicy?: SubagentPolicy | null },
    what: string,
  ) => {
    if (archived || action.busy) return;
    setPendingInference(next);
    void action
      .run(
        field,
        () =>
          mutate(
            'agent_profiles.update',
            { id: profile.id, expected_revision: profile.revision, profile: profileBody(profile, next) },
            agentT('更新默认', 'Update default ') + what,
          ),
        agentT('已保存，新会话生效', 'Saved for new conversations'),
      )
      .then((result) => {
        if (result) onSaved(result);
        setPendingInference(null);
      });
  };

  const chooseModel = (id: string | null, provider: string | null) => {
    const target = id ? choices.find((m) => matches(m, id, provider)) : undefined;
    // Keep the effort only when the newly selected model still offers it.
    const keepEffort = effort && (!target || target.reasoning_efforts?.some((e) => e.id === effort)) ? effort : null;
    saveInference('model', { model: id, route: provider, effort: id ? keepEffort : null }, agentT('模型', 'model'));
  };

  const modelSections: MenuSection[] = [
    {
      id: 'models',
      scroll: true,
      items: [
        ...(model && !choices.some((m) => matches(m, model, route))
          ? [{ id: 'custom', label: formatDisplayModel(model, profile.provider) ?? model, description: agentT('手动指定', 'Custom'), checked: true, onSelect: () => {} }]
          : []),
        ...choices.map<MenuItem>((m) => ({
          id: 'm:' + (m.provider ?? '') + ':' + m.id,
          label: m.name,
          meta: profile.provider === 'dsh' && m.provider ? m.provider : undefined,
          title: modelOptionDescription(m),
          checked: matches(m, effectiveModel, effectiveRoute),
          onSelect: () => {
            if (!(model && matches(m, model, route))) chooseModel(m.id, profile.provider === 'dsh' ? (m.provider ?? null) : null);
          },
        })),
      ],
    },
    {
      id: 'actions',
      layout: 'actions',
      items: [
        {
          id: 'reload',
          label: loading ? agentT('读取中…', 'Loading…') : agentT('刷新模型列表', 'Reload models'),
          description: loading ? undefined : error || undefined,
          disabled: loading,
          closeOnSelect: false,
          onSelect: reload,
        },
        { id: 'manual', label: agentT('手动指定…', 'Enter manually…'), onSelect: () => setManual(true) },
      ],
    },
  ];

  const effortItems: MenuItem[] = [
    ...(effort && !efforts.some((e) => e.id === effort)
      ? [{ id: 'e:custom', label: effortText(effort), checked: true, onSelect: () => {} }]
      : []),
    ...efforts.map<MenuItem>((e) => ({
      id: 'e:' + e.id,
      label: effortText(e.id),
      checked: effectiveEffort === e.id,
      onSelect: () => effort !== e.id && saveInference('effort', { model, route, effort: e.id }, agentT('思考强度', 'effort')),
    })),
    ...(!efforts.length
      ? [
          {
            id: 'e:none',
            label: loading
              ? agentT('读取强度选项…', 'Loading levels…')
              : catalog
                ? agentT('当前模型没有强度选项', 'No levels for this model')
                : agentT('读取模型列表后显示', 'Shown after models load'),
            disabled: true,
            onSelect: () => {},
          },
        ]
      : []),
  ];

  const caps = controls.data;
  const permissionChoices = profileDefaultPermissionChoices(caps);
  const storedPermission =
    pendingPermission !== undefined ? (pendingPermission?.id ?? null) : (caps?.default_permission_id ?? null);
  const effectivePermission =
    pendingPermission !== undefined
      ? (pendingPermission ?? (caps ? selectedNativePermission(caps, caps.default_controls) : undefined))
      : caps
        ? selectedNativePermission(caps, caps.default_controls)
        : undefined;
  const permissionAction = useAction();
  useEffect(() => {
    if (pendingPermission === undefined) return;
    const savedId = caps?.default_permission_id ?? null;
    if (savedId === (pendingPermission?.id ?? null) && !permissionAction.busy) {
      setPendingPermission(undefined);
    }
  }, [caps?.default_permission_id, pendingPermission, permissionAction.busy]);
  const savePermission = (option: NativePermissionOption | null) => {
    if (archived || permissionAction.busy) return;
    if ((option?.id ?? null) === storedPermission) return;
    const full = option?.legacy_mode === 'full_access';
    if (
      full &&
      !confirm(
        agentT(
          '新会话将默认以「{0}」启动，Agent 可以不经确认修改文件和运行命令。确定设为默认？',
          'New conversations will start with "{0}", letting the Agent edit files and run commands without asking. Make this the default?',
          { 0: permissionShortLabel(profile.provider, option) },
        ),
      )
    )
      return;
    setPendingPermission(option);
    void permissionAction
      .run(
        'permission',
        () =>
          mutate(
            'agent_profiles.permission_default.set',
            { agent_profile_id: profile.id, permission_id: option?.id ?? null, full_access_confirmed: full },
            agentT('设置默认权限', 'Set default permission'),
          ),
        agentT('已保存，新会话生效', 'Saved for new conversations'),
      )
      .then((result) => {
        if (!result) {
          setPendingPermission(undefined);
          return;
        }
        // New-conversation dialogs read this through a cached controls list.
        forgetCachedLists('native-controls:' + profile.id + ':');
        controls.reload();
      });
  };
  const isCodex = profile.provider === 'codex';
  const permissionItem = (option: NativePermissionOption): MenuItem => ({
    id: 'p:' + option.id,
    label: permissionShortLabel(profile.provider, option),
    meta: permissionShortLabel(profile.provider, option) !== option.label ? option.label : undefined,
    description: option.controls.codex_permissions?.mode === 'default'
      ? agentT('新会话使用 Codex 配置里的权限规则', 'New conversations use the permission rules in Codex configuration')
      : option.controls.codex_permissions?.mode === 'profile'
        ? agentT('Codex 原生权限配置，由 Codex 在首轮确认', 'Codex native permission profile, confirmed by Codex on the first turn')
        : nativePermissionDescription(option.description),
    checked: (storedPermission ?? effectivePermission?.id) === option.id,
    onSelect: () => savePermission(option),
  });
  const permissionSections: MenuSection[] = caps
    ? isCodex
      ? [
          {
            id: 'codex-native',
            label: agentT('Codex 原生权限配置', 'Codex native permission profiles'),
            items: [
              ...codexProfileDefaultChoices(storedPermission).map(permissionItem),
              { id: 'p:codex-manual', label: agentT('指定原生配置…', 'Enter a native profile…'), onSelect: () => setManualProfile(true) },
            ],
          },
          { id: 'permissions', label: agentT('固定沙箱模式', 'Fixed sandbox modes'), items: permissionChoices.map(permissionItem) },
        ]
      : [{ id: 'permissions', items: permissionChoices.map(permissionItem) }]
    : [];
  const permissionItems: MenuItem[] = caps
    ? []
    : [
        {
          id: 'p:loading',
          label: controls.error ? agentT('读取失败', 'Could not load') : agentT('读取中…', 'Loading…'),
          disabled: true,
          onSelect: () => {},
        },
      ];

  const isAntigravity = profile.provider === 'antigravity';
  const rawSubagentPolicy =
    pendingInference && pendingInference.subagentPolicy !== undefined
      ? pendingInference.subagentPolicy
      : profile.subagent_policy;
  const storedSubagentPolicy: SubagentPolicy =
    rawSubagentPolicy === 'off' || rawSubagentPolicy === 'aggressive'
      ? rawSubagentPolicy
      : 'balanced';
  const subagentPolicyLabel = (mode: SubagentPolicy) =>
    mode === 'off'
      ? agentT('单兵（禁用）', 'Solo (Off)')
      : mode === 'aggressive'
        ? agentT('优先并行', 'Prefer parallel')
        : agentT('智能平衡', 'Balanced');
  const subagentPolicyItems: MenuItem[] = [
    {
      id: 'sub:off',
      label: agentT('单兵（禁用）', 'Solo / Off'),
      description: isAntigravity
        ? agentT('硬拦截普通子任务（保留生图），主 Agent 并发批处理直出', 'Hard-block general subagents (keeps image-generator); direct batched MCP')
        : isCodex
          ? agentT('硬关闭多代理工具（会话中切换会重建常驻进程），主 Agent 并发批处理直出', 'Hard-disable multi-agent tools (restarts resident process on mid-chat toggle); direct batched MCP')
          : agentT('硬拦截原生子任务，主 Agent 并发批处理直出', 'Hard-block native subagents; direct batched MCP'),
      checked: storedSubagentPolicy === 'off',
      onSelect: () =>
        storedSubagentPolicy !== 'off' &&
        saveInference('subagent_policy', { model, route, effort, subagentPolicy: 'off' }, agentT('子任务策略', 'subagent strategy')),
    },
    {
      id: 'sub:balanced',
      label: agentT('智能平衡（默认）', 'Balanced (Default)'),
      description: isAntigravity
        ? agentT('按任务规模自主判断，只读多模块可并派 self；用户显式要求优先', 'Parent decides by scope; user-explicit requests take precedence')
        : agentT('按任务规模自主判断，只读多模块可并行派发子任务；用户显式要求优先', 'Parent decides by scope; user-explicit requests take precedence'),
      checked: storedSubagentPolicy === 'balanced',
      onSelect: () =>
        storedSubagentPolicy !== 'balanced' &&
        saveInference('subagent_policy', { model, route, effort, subagentPolicy: 'balanced' }, agentT('子任务策略', 'subagent strategy')),
    },
    {
      id: 'sub:aggressive',
      label: agentT('优先并行', 'Prefer parallel'),
      description: agentT('多模块/多条目任务优先拆分子任务并行（用户显式指定数量优先；单点修改仍由主 Agent 批处理）', 'Prefer parallel subagents on multi-part work (user count takes precedence; single-spot edits stay direct)'),
      checked: storedSubagentPolicy === 'aggressive',
      onSelect: () =>
        storedSubagentPolicy !== 'aggressive' &&
        saveInference('subagent_policy', { model, route, effort, subagentPolicy: 'aggressive' }, agentT('子任务策略', 'subagent strategy')),
    },
  ];

  const modelText =
    (activeModel?.name ?? formatDisplayModel(effectiveModel, profile.provider)) ||
    (loading ? agentT('读取中…', 'Loading…') : agentT('未读到模型', 'Unknown'));
  const effortValue = effectiveEffort ? effortText(effectiveEffort) : agentT('默认', 'Default');
  const storedCodexChoice = isCodex && storedPermission
    ? codexProfileDefaultChoices(storedPermission).find((option) => option.id === storedPermission)
    : undefined;
  const permissionText = effectivePermission
    ? permissionShortLabel(profile.provider, effectivePermission)
    : storedCodexChoice
      ? permissionShortLabel(profile.provider, storedCodexChoice)
      : (storedPermission ?? (controls.error ? agentT('读取失败', 'Unavailable') : agentT('读取中…', 'Loading…')));

  return (
    <section className="agents-defaults" data-archived={archived ? '1' : undefined} aria-label={agentT('新会话默认值', 'New conversation defaults')}>
      <header className="agents-defaults-head">
        <span className="agents-defaults-title">
          <Icon name="rename" size={13} />
          {agentT('新会话默认值', 'New conversation defaults')}
        </span>
        {archived ? (
          <span className="agents-defaults-note">{agentT('已归档，不能修改', 'Archived; read only')}</span>
        ) : hasAdvancedEffort(profile.provider) ? (
          <AdvancedEffortSwitch profile={profile} />
        ) : null}
      </header>
      <div className="agents-defaults-grid" data-cols="4" role="list">
      <div className="agents-defaults-field" role="listitem">
        <span className="agents-spec-label">{agentT('模型', 'Model')}</span>
        <MenuButton
          className="agents-spec-trigger"
          title={agentT('默认模型：', 'Default model: ') + modelText}
          label={
            <span className="agents-spec-trigger-text">
              <span className={'agents-spec-value' + (model ? ' mono' : '')}>{modelText}</span>
            </span>
          }
          disabled={archived}
          busy={action.busy === 'model'}
          menuClassName="menu-pop-model"
          onOpen={() => setCatalogOpened(true)}
          sections={modelSections}
        />
      </div>
      <div className="agents-defaults-field" role="listitem">
        <span className="agents-spec-label">{agentT('思考强度', 'Reasoning effort')}</span>
        <MenuButton
          className="agents-spec-trigger"
          title={agentT('思考强度：', 'Reasoning effort: ') + effortValue}
          label={
            <span className="agents-spec-trigger-text">
              <span className="agents-spec-value">{effortValue}</span>
            </span>
          }
          disabled={archived}
          busy={action.busy === 'effort'}
          onOpen={() => setCatalogOpened(true)}
          sections={[{ id: 'efforts', items: effortItems }]}
        />
      </div>
      <div className="agents-defaults-field" role="listitem">
        <span className="agents-spec-label">{agentT('权限', 'Permission')}</span>
        <MenuButton
          className="agents-spec-trigger"
          title={agentT('默认权限：', 'Default permission: ') + permissionText}
          label={
            <span className="agents-spec-trigger-text">
              <span className="agents-spec-value" data-tone={effectivePermission?.legacy_mode === 'full_access' && storedPermission ? 'strong' : undefined}>
                {permissionText}
              </span>
            </span>
          }
          disabled={archived}
          busy={permissionAction.busy === 'permission'}
          sections={caps ? permissionSections : [{ id: 'permissions', items: permissionItems }]}
        />
      </div>
      <div className="agents-defaults-field" role="listitem">
        <span className="agents-spec-label">{agentT('子任务策略', 'Subagent strategy')}</span>
        <MenuButton
          className="agents-spec-trigger"
          title={agentT('默认子任务策略：', 'Default subagent strategy: ') + subagentPolicyLabel(storedSubagentPolicy)}
          label={
            <span className="agents-spec-trigger-text">
              <span className="agents-spec-value">{subagentPolicyLabel(storedSubagentPolicy)}</span>
            </span>
          }
          disabled={archived}
          busy={action.busy === 'subagent_policy'}
          sections={[{ id: 'subagent-policy', items: subagentPolicyItems }]}
        />
      </div>
      </div>
      {action.error || permissionAction.error ? (
        <div className="agents-defaults-error">
          <ErrorNote error={action.error ?? permissionAction.error} onRetry={() => onSaved()} />
        </div>
      ) : null}
      {manualProfile ? (
        <ManualCodexProfile
          initial={storedPermission?.startsWith(CODEX_PROFILE_PREFIX) ? storedPermission.slice(CODEX_PROFILE_PREFIX.length) : ''}
          onClose={() => setManualProfile(false)}
          onSave={(id) => {
            setManualProfile(false);
            savePermission(codexPermissionOption({ mode: 'profile', id }));
          }}
        />
      ) : null}
      {manual ? (
        <ManualModel
          initial={model ?? ''}
          onClose={() => setManual(false)}
          onSave={(value) => {
            setManual(false);
            if (value !== model) saveInference('model', { model: value, route: null, effort: null }, agentT('模型', 'model'));
          }}
        />
      ) : null}
    </section>
  );
}

/**
 * Whether this member's conversations use its provider's own effort panel. Unlike the defaults
 * below it is a display choice: it applies at once, open conversations included.
 */
function AdvancedEffortSwitch({ profile }: { profile: Profile }) {
  useLocale();
  const on = useAdvancedEffort(profile.id);
  const labelId = useId();
  const panel = profile.provider === 'claude' ? 'Claude' : 'Antigravity';
  return (
    <label
      className="agents-effort-option"
      title={agentT(
        '开启：这个成员的会话使用 {0} 专属的思考强度面板；关闭：使用通用滑块。立即生效，只改本机显示。',
        'On: this member’s conversations use the {0} effort panel. Off: the plain slider. Applies at once, on this computer only.',
        { 0: panel },
      )}
    >
      <span id={labelId}>{agentT('高级 effort 控件', 'Advanced effort control')}</span>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-labelledby={labelId}
        className="memory-switch"
        onClick={() => setAdvancedEffort(profile.id, !on)}
      >
        <span className="memory-switch-thumb" aria-hidden="true" />
      </button>
    </label>
  );
}

function ManualCodexProfile({ initial, onClose, onSave }: { initial: string; onClose: () => void; onSave: (id: string) => void }) {
  useLocale();
  const [value, setValue] = useState(initial);
  const valid = CODEX_PROFILE_ID_PATTERN.test(value.trim());
  return (
    <Dialog
      open
      title={agentT('新会话默认的 Codex 权限配置', 'Default Codex permission profile')}
      onClose={onClose}
      onSubmit={() => valid && onSave(value.trim())}
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            {agentT('取消', 'Cancel')}
          </Button>
          <Button type="submit" variant="primary" disabled={!valid}>
            {agentT('保存', 'Save')}
          </Button>
        </>
      }
    >
      <Field label={agentT('配置 ID', 'Profile ID')}>
        <input
          className="input mono"
          aria-label={agentT('配置 ID', 'Profile ID')}
          autoFocus
          value={value}
          maxLength={64}
          placeholder=":workspace"
          aria-invalid={!!value.trim() && !valid}
          onChange={(event) => setValue(event.target.value)}
        />
        {value.trim() && !valid ? (
          <span className="hint">{agentT('只能包含字母、数字、冒号、点、下划线和连字符。', 'Use letters, digits, colons, dots, underscores, and hyphens only.')}</span>
        ) : (
          <span className="hint">{agentT('由 Codex 在新会话首轮确认；Crossnode 项目工具授权不变。', 'Codex confirms it on the first turn of a new conversation; Crossnode project tool authorization is unchanged.')}</span>
        )}
      </Field>
    </Dialog>
  );
}

function ManualModel({ initial, onClose, onSave }: { initial: string; onClose: () => void; onSave: (model: string) => void }) {
  useLocale();
  const [value, setValue] = useState(initial);
  const valid = modelIdentifier.test(value.trim());
  return (
    <Dialog
      open
      title={agentT('手动指定默认模型', 'Enter default model')}
      onClose={onClose}
      onSubmit={() => valid && onSave(value.trim())}
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            {agentT('取消', 'Cancel')}
          </Button>
          <Button type="submit" variant="primary" disabled={!valid}>
            {agentT('保存', 'Save')}
          </Button>
        </>
      }
    >
      <Field label={agentT('模型名称', 'Model name')}>
        <input
          className="input mono"
          autoFocus
          value={value}
          maxLength={200}
          aria-invalid={!!value.trim() && !valid}
          onChange={(event) => setValue(event.target.value)}
        />
      </Field>
    </Dialog>
  );
}
