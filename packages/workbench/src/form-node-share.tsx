import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { t as agentT, useLocale } from './lib-i18n.ts';
import { mutate, read, toApiError, type ApiError, type Data, type Params } from './lib-api.ts';
import { useResource } from './lib-hooks.ts';
import { credentialReason, providerLabel } from './lib-labels.ts';
import { toast } from './lib-store.ts';
import type { NodeRecord } from './lib-types.ts';
import { Button, Dialog, ErrorNote, Field, Notice, Pill, useAction } from './ui-kit.tsx';
import { FileDrop, Segmented } from './ui-forms.tsx';
import { Icon } from './ui-icons.tsx';

export type NodeShareExportParams = Params<'nodes.share.export'>;
export type NodeShareExportResult = Data<'nodes.share.export'>;
export type NodeSharePreviewParams = Params<'nodes.share.preview'>;
export type NodeSharePreviewResult = Data<'nodes.share.preview'>;
export type NodeSharePreviewLockedResult = Extract<NodeSharePreviewResult, { locked: true }>;
export type NodeSharePreviewUnlockedResult = Extract<NodeSharePreviewResult, { locked: false }>;
export type NodeSharePreviewExistingMatch = NodeSharePreviewUnlockedResult['existing_matches'][number];
export type NodeSharePreviewAgent = NodeSharePreviewUnlockedResult['agents'][number];
export type NodeShareImportParams = Params<'nodes.share.import'>;
export type NodeShareImportResult = Data<'nodes.share.import'>;

function callNodeShareExport(
  params: NodeShareExportParams,
  label: string,
): Promise<NodeShareExportResult> {
  return mutate('nodes.share.export', params, label);
}

function callNodeSharePreview(
  params: NodeSharePreviewParams,
  signal?: AbortSignal,
): Promise<NodeSharePreviewResult> {
  return read('nodes.share.preview', params, signal);
}

function callNodeShareImport(
  params: NodeShareImportParams,
  label: string,
): Promise<NodeShareImportResult> {
  return mutate('nodes.share.import', params, label);
}

export function downloadJsonFile(filename: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || 'crossnode-node-share.json';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function copyTextWithFallback(
  text: string,
  fallbackElement: HTMLTextAreaElement | HTMLInputElement | null,
  okMessage: string,
) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      toast(okMessage, 'ok');
      return;
    }
  } catch {
    // Fall through to text selection below when clipboard write is unavailable.
  }
  if (fallbackElement) {
    fallbackElement.focus();
    fallbackElement.select();
  }
  toast(
    agentT('已选中文本，请按 Ctrl+C 复制', 'Text selected; press Ctrl+C to copy'),
    'info',
  );
}

function diffFieldLabel(field: string): string {
  switch (field) {
    case 'host':
      return agentT('主机', 'Host');
    case 'port':
      return agentT('端口', 'Port');
    case 'username':
      return agentT('SSH 用户', 'SSH user');
    case 'execution_user':
      return agentT('执行用户', 'Execution user');
    case 'host_key_sha256':
      return agentT('主机指纹', 'Host fingerprint');
    case 'remote_platform':
      return agentT('远端系统', 'Remote platform');
    case 'remote_root':
      return agentT('安装目录', 'Install directory');
    case 'remote_node':
      return agentT('Node 路径', 'Node path');
    case 'remote_claude':
      return agentT('Claude 路径', 'Claude path');
    case 'remote_codex':
      return agentT('Codex 路径', 'Codex path');
    case 'remote_dsh':
      return agentT('DSH 路径', 'DSH path');
    case 'remote_minimax':
      return agentT('MiniMax 路径', 'MiniMax path');
    case 'remote_zcode':
      return agentT('ZCode 路径', 'ZCode path');
    case 'remote_grok':
      return agentT('Grok 路径', 'Grok path');
    case 'remote_hermes':
      return agentT('Hermes 路径', 'Hermes path');
    case 'private_key_file':
      return agentT('私钥路径', 'Private key path');
    default:
      return field;
  }
}

export function NodeShareExportDialog({
  node,
  onClose,
}: {
  node: NodeRecord;
  onClose: () => void;
}) {
  useLocale();
  const profiles = useResource('node-share-profiles:' + node.id, (signal) =>
    read('agent_profiles.list', {}, signal),
  );
  const nodeProfiles = useMemo(
    () => (profiles.data ?? []).filter((p) => p.node_id === node.id && !p.archived_at),
    [profiles.data, node.id],
  );
  const [includeAgentsOverride, setIncludeAgentsOverride] = useState<boolean | null>(null);
  const [excludedIds, setExcludedIds] = useState<string[]>([]);
  const [includePassword, setIncludePassword] = useState(false);
  const [password, setPassword] = useState('');
  const [result, setResult] = useState<NodeShareExportResult | null>(null);
  const action = useAction();
  const shareCodeRef = useRef<HTMLTextAreaElement>(null);
  const passphraseRef = useRef<HTMLInputElement>(null);

  const isPrivateKey = node.authentication === 'private_key_reference';
  const includeAgents = includeAgentsOverride ?? nodeProfiles.length > 0;
  const selectedProfileIds = useMemo(
    () => nodeProfiles.filter((p) => !excludedIds.includes(p.id)).map((p) => p.id),
    [nodeProfiles, excludedIds],
  );

  const close = () => {
    setPassword('');
    setResult(null);
    onClose();
  };

  useEffect(() => {
    return () => {
      setPassword('');
      setResult(null);
    };
  }, []);

  const toggleProfile = (id: string) => {
    setExcludedIds((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  };

  const canGenerate = !(!isPrivateKey && includePassword && !password);

  const generate = () => {
    if (!canGenerate || action.busy) return;
    const pwd = password;
    // Clear ephemeral password immediately upon submit so it never lingers in state.
    setPassword('');
    const exportAgents = includeAgents && selectedProfileIds.length > 0;
    const params: NodeShareExportParams = {
      node_id: node.id,
      include_agents: exportAgents,
      ...(exportAgents ? { agent_profile_ids: selectedProfileIds } : {}),
      include_ssh_password: !isPrivateKey && includePassword,
      ...(!isPrivateKey && includePassword && pwd ? { password_override: pwd } : {}),
    };
    void action
      .run(
        'export',
        () =>
          callNodeShareExport(
            params,
            agentT('导出节点分享配置 ', 'Export node share config ') + node.name,
          ),
        agentT('已生成节点分享配置', 'Node share configuration generated'),
      )
      .then((res) => {
        if (res) setResult(res);
      });
  };

  return (
    <Dialog
      open
      lockMinHeight
      className="share-dialog share-export-dialog"
      onClose={close}
      title={agentT('分享节点配置 · ', 'Share node config · ') + node.name}
      description={agentT(
        '生成可在另一台电脑导入的分享码或 .json 配置文件。',
        'Generate a share code or .json file that can be imported on another computer.',
      )}
      onSubmit={result ? undefined : generate}
      footer={
        result ? (
          <>
            <Button
              variant="quiet"
              onClick={() => {
                setResult(null);
                setPassword('');
                action.clear();
              }}
            >
              {agentT('重新生成', 'Generate again')}
            </Button>
            <Button variant="primary" onClick={close}>
              {agentT('完成', 'Done')}
            </Button>
          </>
        ) : (
          <>
            <Button variant="quiet" onClick={close}>
              {agentT('取消', 'Cancel')}
            </Button>
            <Button
              type="submit"
              variant="primary"
              icon="share"
              busy={action.busy === 'export'}
              disabled={!canGenerate}
            >
              {agentT('生成分享配置', 'Generate share package')}
            </Button>
          </>
        )
      }
    >
      <ErrorNote error={action.error ?? profiles.error} />

      {!result ? (
        <div className="stack">
          <div className="share-section share-section-muted">
            <div className="share-section-head">
              <span className="share-section-title">{node.name}</span>
              <Pill tone="muted">{node.remote_platform === 'windows' ? 'Windows' : 'Linux'}</Pill>
            </div>
            <dl className="share-meta-grid">
              <div className="share-meta-item">
                <dt>{agentT('SSH 地址', 'SSH address')}</dt>
                <dd className="mono">
                  {node.username}@{node.host}:{node.port}
                </dd>
              </div>
              <div className="share-meta-item">
                <dt>{agentT('执行用户', 'Execution user')}</dt>
                <dd className="mono">{node.execution_user ?? node.username}</dd>
              </div>
              <div className="share-meta-item full">
                <dt>{agentT('主机指纹', 'Host fingerprint')}</dt>
                <dd className="mono">{node.host_key_sha256}</dd>
              </div>
            </dl>
          </div>

          <div className="share-section">
            <label className="check" data-disabled={nodeProfiles.length === 0 ? 'true' : undefined}>
              <input
                type="checkbox"
                checked={includeAgents}
                disabled={nodeProfiles.length === 0}
                onChange={(e) => setIncludeAgentsOverride(e.target.checked)}
              />
              <span>
                {nodeProfiles.length > 0
                  ? agentT(
                      `同时包含该节点下的 ${nodeProfiles.length} 个云端 Agent 配置`,
                      `Also include ${nodeProfiles.length} remote Agent profile(s) on this node`,
                    )
                  : profiles.loading
                    ? agentT('正在读取该节点下的 Agent 配置…', 'Loading Agent profiles on this node…')
                    : agentT('该节点下暂无可导出的云端 Agent 配置', 'No active remote Agent profiles on this node')}
              </span>
            </label>
            {includeAgents && nodeProfiles.length > 0 ? (
              <div className="share-agent-list" role="group" aria-label={agentT('选择要导出的 Agent', 'Select Agents to export')}>
                {nodeProfiles.map((profile) => {
                  const checked = !excludedIds.includes(profile.id);
                  return (
                    <label key={profile.id} className="share-agent-row" data-checked={checked ? 'true' : 'false'}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleProfile(profile.id)}
                      />
                      <span className="share-agent-main">
                        <span className="share-agent-head">
                          <b>{profile.name}</b>
                          <Pill tone="muted">{providerLabel[profile.provider] ?? profile.provider}</Pill>
                        </span>
                        {profile.model ? (
                          <span className="mono muted share-agent-sub">
                            {profile.model}
                          </span>
                        ) : null}
                      </span>
                    </label>
                  );
                })}
              </div>
            ) : null}
          </div>

          {!isPrivateKey ? (
            <div className="stack tight">
              <label className="check">
                <input
                  type="checkbox"
                  checked={includePassword}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setIncludePassword(checked);
                    if (!checked) setPassword('');
                  }}
                />
                <span>
                  {agentT(
                    '用系统生成的强随机口令加密并携带 SSH 密码',
                    'Encrypt with a system-generated strong passphrase and include the SSH password',
                  )}
                </span>
              </label>
              {includePassword ? (
                <div className="stack tight share-indent">
                  <Notice tone="wait" icon="lock">
                    {agentT(
                      'Crossnode 不会读取本机已保存的密码，需在此手动输入本次要分享的 SSH 密码；系统将自动生成 20 位强随机口令加密整份配置包，请将口令与分享码分开发送。',
                      'Crossnode never reads locally saved passwords. Enter the SSH password manually here; a 20-character random passphrase will be generated to encrypt the bundle. Send the passphrase and share code through separate channels.',
                    )}
                  </Notice>
                  <Field label={agentT('SSH 密码', 'SSH password')}>
                    <input
                      className="input"
                      type="password"
                      autoComplete="off"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder={agentT('输入本次要随加密配置包分享的 SSH 密码', 'Enter the SSH password to encrypt in this share bundle')}
                    />
                  </Field>
                </div>
              ) : null}
            </div>
          ) : (
            <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
              {agentT(
                '当前节点使用私钥认证。私钥文件正文绝不会被导出；接收方导入时将选择自己电脑上的私钥文件或改用密码登录。',
                'This node uses private key authentication. Private key contents are never exported; the recipient will select their own local key or use a password.',
              )}
            </p>
          )}

          <Notice tone="muted">
            {agentT(
              '仅分享节点与 Agent 配置，不包含对话历史、项目授权或模型账号密码；两台电脑共用云端执行用户的 CLI 登录态，但本地项目与 CNS 进程彼此独立。',
              'Shares node and Agent configuration only—no conversation history, project grants, or model account credentials. Both computers share the remote execution user’s CLI login state while local projects and CNS processes stay independent.',
            )}
          </Notice>
        </div>
      ) : (
        <div className="stack">
          <div className="row wrap-row" style={{ gap: 8 }}>
            <Pill tone="accepted">{agentT('分享配置已生成', 'Share package ready')}</Pill>
            {result.encrypted ? (
              <Pill tone="wait">{agentT('已加密（含 SSH 密码）', 'Encrypted (with SSH password)')}</Pill>
            ) : (
              <Pill tone="muted">{agentT('不含 SSH 密码', 'No SSH password')}</Pill>
            )}
            <Pill tone="muted">
              {agentT(
                `${result.agents_exported.length} 个 Agent`,
                `${result.agents_exported.length} Agent(s)`,
              )}
            </Pill>
          </div>

          {result.generated_passphrase ? (
            <div className="cred-card share-passphrase-card">
              <span className="cred-card-icon share-passphrase-icon" aria-hidden="true">
                <Icon name="lock" size={18} />
              </span>
              <div className="stack tight grow">
                <b>{agentT('系统生成的 20 位解密口令', 'Generated 20-character decryption passphrase')}</b>
                <div className="share-passphrase-row">
                  <input
                    ref={passphraseRef}
                    className="input mono share-passphrase-input"
                    readOnly
                    value={result.generated_passphrase}
                    aria-label={agentT('解密口令', 'Decryption passphrase')}
                  />
                  <Button
                    small
                    variant="primary"
                    icon="copy"
                    onClick={() =>
                      void copyTextWithFallback(
                        result.generated_passphrase!,
                        passphraseRef.current,
                        agentT('已复制解密口令', 'Decryption passphrase copied'),
                      )
                    }
                  >
                    {agentT('复制口令', 'Copy passphrase')}
                  </Button>
                </div>
                <span className="muted" style={{ fontSize: 12.5 }}>
                  {agentT(
                    '请通过不同渠道发送口令与分享码，用完后建议撤回聊天记录。',
                    'Send the passphrase and share code through separate channels, and recall or delete the messages after use.',
                  )}
                </span>
              </div>
            </div>
          ) : null}

          <Field
            label={agentT('分享码', 'Share code')}
            hint={agentT(
              '接收方可在「节点 → 导入配置」中直接粘贴分享码，或导入导出的 .json 文件。',
              'The recipient can paste this code or import the exported .json file under Nodes → Import config.',
            )}
          >
            <textarea
              ref={shareCodeRef}
              className="textarea mono share-code-box"
              readOnly
              rows={4}
              value={result.share_code}
            />
          </Field>

          <div className="row wrap-row" style={{ gap: 8 }}>
            <Button
              variant="primary"
              icon="copy"
              onClick={() =>
                void copyTextWithFallback(
                  result.share_code,
                  shareCodeRef.current,
                  agentT('已复制分享码', 'Share code copied'),
                )
              }
            >
              {agentT('复制分享码', 'Copy share code')}
            </Button>
            <Button
              variant="quiet"
              icon="download"
              onClick={() => {
                downloadJsonFile(result.filename, result.json_bundle);
                toast(agentT('已开始下载 ', 'Downloading ') + result.filename, 'ok');
              }}
            >
              {agentT('导出 .json 文件', 'Export .json file')}
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

type ImportSourceMode = 'paste' | 'file';
type ImportTargetMode = 'reuse' | 'create' | 'update';
type ImportAuthMode = 'password' | 'key';

function defaultSelectedAgents(
  preview: NodeSharePreviewUnlockedResult,
  targetMode: ImportTargetMode,
  existingNodeId: string,
): number[] {
  const equivNodeId = targetMode === 'create' ? null : existingNodeId || null;
  return preview.agents
    .filter((agent) => !(equivNodeId && agent.equivalent_profile_ids_by_node[equivNodeId]))
    .map((agent) => agent.index);
}

export function NodeShareImportDialog({
  onClose,
  onImported,
}: {
  onClose: () => void;
  onImported: () => void;
}) {
  useLocale();
  const [sourceMode, setSourceMode] = useState<ImportSourceMode>('paste');
  const [raw, setRaw] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);

  const [preview, setPreview] = useState<NodeSharePreviewResult | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState<ApiError | null>(null);

  const [passphrase, setPassphrase] = useState('');
  const [unlockedPassphrase, setUnlockedPassphrase] = useState('');

  const [nameOverride, setNameOverride] = useState('');
  const [targetMode, setTargetMode] = useState<ImportTargetMode>('create');
  const [selectedExistingId, setSelectedExistingId] = useState('');
  const [confirmIdentityChange, setConfirmIdentityChange] = useState(false);
  const [selectedAgentIndices, setSelectedAgentIndices] = useState<number[]>([]);

  const [connectNow, setConnectNow] = useState(true);
  const [authMode, setAuthMode] = useState<ImportAuthMode>('password');
  const [sshPassword, setSshPassword] = useState('');
  const [privateKeyFile, setPrivateKeyFile] = useState('');
  const [keyPassphrase, setKeyPassphrase] = useState('');
  const [rememberCredentials, setRememberCredentials] = useState(true);
  const [autoTestAgents, setAutoTestAgents] = useState(true);
  const [confirmShareTrust, setConfirmShareTrust] = useState(false);

  const [importResult, setImportResult] = useState<NodeShareImportResult | null>(null);
  const action = useAction();

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const previewSeqRef = useRef(0);

  const clearTimersAndRequests = useCallback(() => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    if (previewAbortRef.current) {
      previewAbortRef.current.abort();
      previewAbortRef.current = null;
    }
  }, []);

  const clearSecrets = useCallback(() => {
    setPassphrase('');
    setUnlockedPassphrase('');
    setSshPassword('');
    setKeyPassphrase('');
  }, []);

  const close = () => {
    clearTimersAndRequests();
    clearSecrets();
    onClose();
  };

  useEffect(() => {
    return () => {
      clearTimersAndRequests();
    };
  }, [clearTimersAndRequests]);

  const applyUnlockedDefaults = useCallback(
    (data: NodeSharePreviewUnlockedResult, usedPassphrase: string) => {
      const exactMatch =
        data.existing_matches.find(
          (m) => m.node_id === data.recommended_existing_node_id && m.exact_runtime_match,
        ) ??
        data.existing_matches.find((m) => m.exact_runtime_match) ??
        null;
      const initialTargetMode: ImportTargetMode = exactMatch ? 'reuse' : 'create';
      const initialExistingId =
        exactMatch?.node_id ??
        data.recommended_existing_node_id ??
        data.existing_matches[0]?.node_id ??
        '';
      setNameOverride(data.node.name);
      setTargetMode(initialTargetMode);
      setSelectedExistingId(initialExistingId);
      setConfirmIdentityChange(false);
      setConfirmShareTrust(false);
      setSelectedAgentIndices(defaultSelectedAgents(data, initialTargetMode, initialExistingId));
      setConnectNow(true);
      setAuthMode(data.node.auth_hint === 'private_key' ? 'key' : 'password');
      setSshPassword('');
      setPrivateKeyFile('');
      setKeyPassphrase('');
      setRememberCredentials(data.credential_storage_available);
      setAutoTestAgents(true);
      setUnlockedPassphrase(usedPassphrase);
      if (usedPassphrase) setPassphrase('');
      action.clear();
    },
    [action],
  );

  const runPreview = useCallback(
    async (nextRaw: string, nextPassphrase?: string) => {
      const trimmed = nextRaw.trim();
      clearTimersAndRequests();
      if (!trimmed) {
        setPreview(null);
        setPreviewError(null);
        setPreviewBusy(false);
        return;
      }
      const seq = ++previewSeqRef.current;
      const controller = new AbortController();
      previewAbortRef.current = controller;
      setPreviewBusy(true);
      setPreviewError(null);
      try {
        const data = await callNodeSharePreview(
          {
            raw: trimmed,
            ...(nextPassphrase ? { passphrase: nextPassphrase } : {}),
          },
          controller.signal,
        );
        if (previewSeqRef.current !== seq) return;
        setPreview(data);
        setPreviewError(null);
        if (!data.locked) {
          applyUnlockedDefaults(data, nextPassphrase ?? '');
        }
      } catch (caught) {
        const failure = toApiError(caught);
        if (failure.code === 'ABORTED' || previewSeqRef.current !== seq) return;
        setPreviewError(failure);
        if (!nextPassphrase) {
          setPreview(null);
        }
      } finally {
        if (previewSeqRef.current === seq) {
          setPreviewBusy(false);
        }
      }
    },
    [applyUnlockedDefaults, clearTimersAndRequests],
  );

  const handleRawChange = (nextRaw: string) => {
    setRaw(nextRaw);
    setFileName(null);
    setImportResult(null);
    setPreview(null);
    setPreviewError(null);
    setPassphrase('');
    setUnlockedPassphrase('');
    setConfirmShareTrust(false);
    action.clear();
    clearTimersAndRequests();
    if (!nextRaw.trim()) return;
    debounceRef.current = setTimeout(() => {
      void runPreview(nextRaw);
    }, 280);
  };

  const handleFiles = async (files: File[]) => {
    const file = files[0];
    if (!file) return;
    clearTimersAndRequests();
    setImportResult(null);
    setPreview(null);
    setPreviewError(null);
    setPassphrase('');
    setUnlockedPassphrase('');
    setConfirmShareTrust(false);
    action.clear();
    try {
      const text = await file.text();
      setFileName(file.name);
      setRaw(text);
      await runPreview(text);
    } catch (caught) {
      setPreviewError(toApiError(caught));
    }
  };

  const unlocked = preview && !preview.locked ? preview : null;
  const exactMatches = useMemo(
    () => (unlocked ? unlocked.existing_matches.filter((m) => m.exact_runtime_match) : []),
    [unlocked],
  );
  const activeMatch = useMemo(() => {
    if (!unlocked) return null;
    return (
      unlocked.existing_matches.find((m) => m.node_id === selectedExistingId) ??
      unlocked.existing_matches[0] ??
      null
    );
  }, [unlocked, selectedExistingId]);

  const handleTargetModeChange = (nextMode: ImportTargetMode, nextExistingId?: string) => {
    setTargetMode(nextMode);
    const resolvedId = nextExistingId ?? selectedExistingId;
    if (nextExistingId !== undefined) setSelectedExistingId(nextExistingId);
    setConfirmIdentityChange(false);
    if (unlocked) {
      setSelectedAgentIndices(defaultSelectedAgents(unlocked, nextMode, resolvedId));
    }
  };

  const toggleAgentIndex = (index: number) => {
    setSelectedAgentIndices((current) =>
      current.includes(index) ? current.filter((item) => item !== index) : [...current, index],
    );
  };

  const reusedAlreadyConnected =
    targetMode === 'reuse' && activeMatch?.connected === true;
  const needsManualCredentials =
    Boolean(unlocked) &&
    connectNow &&
    !unlocked!.includes_ssh_password &&
    !reusedAlreadyConnected;
  const needsPassphraseForRetry =
    Boolean(unlocked?.encrypted) && !unlockedPassphrase && !passphrase;
  const needsIdentityConfirm =
    targetMode === 'update' && activeMatch?.identity_changed === true && !confirmIdentityChange;
  const missingCredentials =
    needsManualCredentials &&
    (authMode === 'password' ? !sshPassword : !privateKeyFile.trim());
  const missingName = targetMode !== 'reuse' && !nameOverride.trim();

  const canImport =
    Boolean(unlocked) &&
    confirmShareTrust &&
    !missingName &&
    !needsIdentityConfirm &&
    !missingCredentials &&
    !needsPassphraseForRetry;

  const submitImport = () => {
    if (!unlocked || !canImport || action.busy) return;
    const passphraseToSend = unlockedPassphrase || passphrase;
    const sshPasswordToSend = sshPassword;
    const keyPassphraseToSend = keyPassphrase;
    const privateKeyToSend = privateKeyFile.trim();

    // Immediately clear ephemeral secrets from React state upon submit.
    clearSecrets();

    const credentials =
      connectNow && !unlocked.includes_ssh_password && !reusedAlreadyConnected
        ? authMode === 'password'
          ? { password: sshPasswordToSend }
          : {
              private_key_file: privateKeyToSend,
              ...(keyPassphraseToSend ? { passphrase: keyPassphraseToSend } : {}),
            }
        : undefined;

    const params: NodeShareImportParams = {
      raw: raw.trim(),
      ...(unlocked.encrypted && passphraseToSend ? { passphrase: passphraseToSend } : {}),
      ...(targetMode !== 'reuse' && nameOverride.trim()
        ? { name_override: nameOverride.trim() }
        : {}),
      target_mode: targetMode,
      ...(targetMode !== 'create' && activeMatch
        ? {
            existing_node_id: activeMatch.node_id,
            ...(targetMode === 'update' ? { expected_revision: activeMatch.revision } : {}),
            ...(targetMode === 'update' && activeMatch.identity_changed
              ? { confirm_identity_change: confirmIdentityChange }
              : {}),
          }
        : {}),
      confirm_share_trust: true,
      selected_agent_indices: selectedAgentIndices,
      connect_now: connectNow,
      ...(credentials ? { credentials } : {}),
      ...(connectNow && unlocked.credential_storage_available
        ? { remember_credentials: rememberCredentials }
        : {}),
      ...(connectNow && selectedAgentIndices.length > 0
        ? { auto_test_agents: autoTestAgents }
        : {}),
    };

    void action
      .run(
        'import',
        () =>
          callNodeShareImport(
            params,
            agentT('导入节点配置 ', 'Import node config ') + (nameOverride.trim() || unlocked.node.name),
          ),
      )
      .then((res) => {
        if (res) {
          setImportResult(res);
          toast(
            res.connected
              ? agentT('节点已导入并连接', 'Node imported and connected')
              : agentT('节点配置已离线导入', 'Node configuration imported offline'),
            'ok',
          );
        }
      });
  };

  const finishImport = () => {
    clearTimersAndRequests();
    clearSecrets();
    onImported();
    onClose();
  };

  const trustNoteSummary = (res: NodeShareImportResult) => {
    switch (res.trust_note) {
      case 'known_host':
        return {
          tone: 'accepted' as const,
          text: agentT('与本机已知记录一致', 'Matches known host record on this computer'),
        };
      case 'share_trusted':
        return {
          tone: 'accepted' as const,
          text: agentT('与分享码指纹一致（首次信任）', 'Matches share package fingerprint (first-time trust)'),
        };
      case 'unverified_offline':
        return {
          tone: 'wait' as const,
          text: agentT('离线保存，待首次连接核验', 'Saved offline; awaiting verification on first connection'),
        };
    }
  };

  const nodeActionLabel = (nodeAction: NodeShareImportResult['node_action']) => {
    switch (nodeAction) {
      case 'created':
        return agentT('已创建节点', 'Node created');
      case 'updated':
        return agentT('已更新节点', 'Node updated');
      case 'reused':
        return agentT('已复用节点', 'Node reused');
    }
  };

  const activeEquivNodeId = targetMode === 'create' ? null : (activeMatch?.node_id ?? null);

  return (
    <Dialog
      open
      wide
      layout="fixed"
      height="lg"
      className="share-dialog share-import-dialog"
      onClose={importResult ? finishImport : close}
      title={agentT('导入节点配置', 'Import node configuration')}
      description={agentT(
        '从分享码或 .json 文件预览节点与云端 Agent 配置，核对主机指纹后导入本机。',
        'Preview node and remote Agent settings from a share code or .json file, verify the host fingerprint, then import locally.',
      )}
      onSubmit={!importResult && unlocked ? submitImport : undefined}
      footer={
        importResult ? (
          <Button variant="primary" onClick={finishImport}>
            {agentT('完成', 'Done')}
          </Button>
        ) : (
          <>
            <span className="share-footer-hint">
              {unlocked && !confirmShareTrust
                ? agentT('请先勾选上方的来源与目标服务器确认项', 'Confirm the trusted source and target server above first')
                : unlocked && needsIdentityConfirm
                  ? agentT('覆盖更新修改了服务器身份，需要勾选身份变更确认', 'Overwriting changes server identity; confirm identity change first')
                  : unlocked && needsPassphraseForRetry
                    ? agentT('请重新输入解密口令以重试导入', 'Re-enter the decryption passphrase to retry import')
                    : ''}
            </span>
            <Button variant="quiet" onClick={close}>
              {agentT('取消', 'Cancel')}
            </Button>
            {unlocked ? (
              <Button
                type="submit"
                variant="primary"
                icon={connectNow ? 'link' : 'upload'}
                busy={action.busy === 'import'}
                disabled={!canImport}
              >
                {connectNow
                  ? agentT('验证并连接', 'Verify & connect')
                  : agentT('导入配置', 'Import configuration')}
              </Button>
            ) : null}
          </>
        )
      }
    >
      {importResult ? (
        <div className="stack">
          <div className="share-section">
            <div className="row wrap-row" style={{ gap: 8 }}>
              <b>{importResult.node.name}</b>
              <Pill tone="accepted">{nodeActionLabel(importResult.node_action)}</Pill>
              <Pill
                tone={
                  importResult.connected
                    ? 'accepted'
                    : importResult.connect_error
                      ? 'bad'
                      : 'wait'
                }
              >
                {importResult.connected
                  ? agentT('已连接', 'Connected')
                  : importResult.connect_error
                    ? agentT('已保存（连接失败）', 'Saved (connection failed)')
                    : agentT('离线保存（未连接）', 'Saved offline (not connected)')}
              </Pill>
            </div>
            {importResult.connect_error ? (
              <Notice tone="bad" title={agentT('节点已导入，但本次连接失败', 'Node imported, but connection failed')}>
                <span className="mono">{importResult.connect_error.code}</span> · {importResult.connect_error.message}
              </Notice>
            ) : null}
            <dl className="kv share-summary-kv">
              <dt>{agentT('服务器地址', 'Server address')}</dt>
              <dd className="mono">
                {importResult.node.username}@{importResult.node.host}:{importResult.node.port}
              </dd>
              <dt>{agentT('指纹核验', 'Fingerprint verification')}</dt>
              <dd>
                <div className="stack tight">
                  <Pill tone={trustNoteSummary(importResult).tone}>
                    {trustNoteSummary(importResult).text}
                  </Pill>
                  {importResult.host_key_probe.fingerprint ? (
                    <span className="mono muted" style={{ fontSize: 12 }}>
                      {importResult.host_key_probe.fingerprint}
                    </span>
                  ) : null}
                </div>
              </dd>
              {importResult.credentials_saved || importResult.credential_save_reason ? (
                <>
                  <dt>{agentT('本机认证', 'Local credentials')}</dt>
                  <dd>
                    {importResult.credentials_saved
                      ? agentT('已在此电脑加密保存', 'Encrypted and saved on this computer')
                      : agentT('未保存：', 'Not saved: ') +
                        (credentialReason[importResult.credential_save_reason ?? ''] ??
                          importResult.credential_save_reason ??
                          agentT('不可用', 'Unavailable'))}
                  </dd>
                </>
              ) : null}
              {importResult.cns_prewarm_started ? (
                <>
                  <dt>{agentT('CNS 运行时', 'CNS runtime')}</dt>
                  <dd>{agentT('已启动本机独立 CNS 运行时预热', 'Started independent local CNS runtime prewarm')}</dd>
                </>
              ) : null}
            </dl>
          </div>

          {importResult.agents.length > 0 ? (
            <div className="share-section">
              <div className="share-section-head">
                <span className="share-section-title">{agentT('Agent 导入结果', 'Agent import results')}</span>
              </div>
              <div className="share-agent-list">
                {importResult.agents.map((agent) => (
                  <div key={agent.index} className="share-agent-row share-agent-row-static">
                    <div className="share-agent-main">
                      <div className="share-agent-head">
                        <b>{agent.name}</b>
                        <Pill tone="muted">{providerLabel[agent.provider] ?? agent.provider}</Pill>
                        <Pill
                          tone={
                            agent.status === 'created'
                              ? 'accepted'
                              : agent.status === 'reused_equivalent'
                                ? 'muted'
                                : 'bad'
                          }
                        >
                          {agent.status === 'created'
                            ? agentT('已导入', 'Imported')
                            : agent.status === 'reused_equivalent'
                              ? agentT('已复用', 'Reused')
                              : agentT('失败', 'Failed')}
                        </Pill>
                      </div>
                      {agent.test_id ? (
                        <span className="muted share-agent-sub">
                          {agentT('已启动轻量启动检查', 'Lightweight startup check started')}
                        </span>
                      ) : null}
                      {agent.error ? (
                        <span style={{ fontSize: 12, color: 'var(--brick)' }}>
                          <span className="mono">{agent.error.code}</span> · {agent.error.message}
                        </span>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="stack">
          <ErrorNote error={action.error ?? previewError} />

          {/* Section 1: Input Source */}
          <div className="share-section share-section-muted">
            <div className="share-source-bar">
              <Segmented
                label={agentT('导入来源', 'Import source')}
                value={sourceMode}
                onChange={(next) => setSourceMode(next)}
                options={[
                  ['paste', agentT('粘贴分享码', 'Paste share code')],
                  ['file', agentT('导入 .json 文件', 'Import .json file')],
                ]}
              />
              {sourceMode === 'paste' ? (
                <div className="share-source-actions">
                  {previewBusy ? (
                    <span className="muted" style={{ fontSize: 12 }}>
                      {agentT('正在解析分享包…', 'Parsing share package…')}
                    </span>
                  ) : null}
                  <Button
                    small
                    variant="quiet"
                    busy={previewBusy}
                    disabled={!raw.trim()}
                    onClick={() => void runPreview(raw)}
                  >
                    {agentT('解析预览', 'Parse & preview')}
                  </Button>
                </div>
              ) : previewBusy ? (
                <span className="muted" style={{ fontSize: 12 }}>
                  {agentT('正在解析文件…', 'Parsing file…')}
                </span>
              ) : null}
            </div>

            {sourceMode === 'paste' ? (
              <textarea
                className={`textarea mono share-code-box${unlocked ? ' compact' : ''}`}
                rows={unlocked ? 2 : 3}
                value={raw}
                onChange={(e) => handleRawChange(e.target.value)}
                placeholder={agentT(
                  '粘贴 crossnode-node:v1:... 分享码或 JSON 内容',
                  'Paste a crossnode-node:v1:... share code or JSON bundle',
                )}
                aria-label={agentT('节点分享码或 JSON 内容', 'Node share code or JSON bundle')}
              />
            ) : (
              <FileDrop accept=".json,application/json" onFiles={(files) => void handleFiles(files)}>
                <div className="stack tight" style={{ justifyItems: 'center' }}>
                  <Icon name="upload" size={20} />
                  <span>
                    {fileName
                      ? agentT(`已选择文件：${fileName}（点击或拖入以更换）`, `Selected: ${fileName} (click or drop to replace)`)
                      : agentT('点击选择或拖入 .json 节点分享文件', 'Click to select or drop a .json node share file')}
                  </span>
                </div>
              </FileDrop>
            )}
          </div>

          {/* Section 2: Passphrase Unlock */}
          {preview?.locked ? (
            <div className="share-section share-lock-card">
              <div className="row wrap-row" style={{ gap: 8 }}>
                <Icon name="lock" size={17} />
                <span className="share-section-title">{agentT('加密分享包', 'Encrypted share package')}</span>
                <Pill tone="wait">
                  {preview.meta.includes_ssh_password
                    ? agentT('包含 SSH 密码', 'Includes SSH password')
                    : agentT('不含 SSH 密码', 'No SSH password')}
                </Pill>
                <Pill tone="muted">
                  {agentT(`${preview.meta.agent_count} 个 Agent`, `${preview.meta.agent_count} Agent(s)`)}
                </Pill>
              </div>
              <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
                {agentT(
                  '请输入分享方通过独立渠道提供的解密口令以解锁并预览内容。',
                  'Enter the decryption passphrase sent through a separate channel to unlock and preview.',
                )}
              </p>
              <div className="row wrap-row" style={{ gap: 8, alignItems: 'flex-end' }}>
                <div className="grow">
                  <Field label={agentT('解密口令', 'Decryption passphrase')}>
                    <input
                      className="input mono"
                      type="password"
                      autoComplete="off"
                      value={passphrase}
                      onChange={(e) => setPassphrase(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && passphrase.trim()) {
                          e.preventDefault();
                          void runPreview(raw, passphrase.trim());
                        }
                      }}
                      placeholder={agentT('输入 20 位解密口令', 'Enter decryption passphrase')}
                      autoFocus
                    />
                  </Field>
                </div>
                <Button
                  variant="primary"
                  icon="lock"
                  busy={previewBusy}
                  disabled={!passphrase.trim()}
                  onClick={() => void runPreview(raw, passphrase.trim())}
                >
                  {agentT('解锁并预览', 'Unlock & preview')}
                </Button>
              </div>
            </div>
          ) : null}

          {/* Section 3: Unlocked Preview, Conflict Resolution, Agents, Auth & Trust */}
          {unlocked ? (
            <div className="stack">
              {unlocked.warnings.length > 0 ? (
                <Notice tone="wait" title={agentT('注意事项', 'Warnings')}>
                  <div className="stack tight">
                    {unlocked.warnings.map((warning, i) => (
                      <span key={i}>{warning}</span>
                    ))}
                  </div>
                </Notice>
              ) : null}

              {needsPassphraseForRetry ? (
                <Field
                  label={agentT('重新输入解密口令', 'Re-enter decryption passphrase')}
                  hint={agentT(
                    '上次提交后已清除内存中的口令；重新提交导入时需再次输入。',
                    'The passphrase was cleared from memory after submission; re-enter it to retry importing.',
                  )}
                >
                  <input
                    className="input mono"
                    type="password"
                    autoComplete="off"
                    value={passphrase}
                    onChange={(e) => setPassphrase(e.target.value)}
                  />
                </Field>
              ) : null}

              {/* Node Summary Card */}
              <div className="share-section">
                <div className="share-section-head">
                  <span className="share-section-title">{agentT('节点信息', 'Node details')}</span>
                  <Pill tone="muted">{unlocked.node.remote_platform === 'windows' ? 'Windows' : 'Linux'}</Pill>
                </div>

                <Field
                  label={agentT('本机显示名称', 'Local display name')}
                  hint={
                    targetMode === 'reuse'
                      ? agentT('复用已有节点时保留本机原名称', 'Existing local node name is kept when reusing')
                      : undefined
                  }
                >
                  <input
                    className="input"
                    value={nameOverride}
                    maxLength={100}
                    disabled={targetMode === 'reuse'}
                    onChange={(e) => setNameOverride(e.target.value)}
                  />
                </Field>

                <dl className="share-meta-grid">
                  <div className="share-meta-item">
                    <dt>{agentT('服务器地址', 'Server address')}</dt>
                    <dd className="mono">
                      {unlocked.node.host}:{unlocked.node.port}
                    </dd>
                  </div>
                  <div className="share-meta-item">
                    <dt>{agentT('SSH 用户', 'SSH user')}</dt>
                    <dd className="mono">{unlocked.node.username}</dd>
                  </div>
                  <div className="share-meta-item">
                    <dt>{agentT('执行用户', 'Execution user')}</dt>
                    <dd className="mono">{unlocked.node.execution_user ?? unlocked.node.username}</dd>
                  </div>
                  <div className="share-meta-item">
                    <dt>{agentT('安装目录', 'Install directory')}</dt>
                    <dd className="mono">{unlocked.node.remote_root}</dd>
                  </div>
                </dl>

                <div className="share-fingerprint">
                  <span className="share-fingerprint-label">
                    <Icon name="shield" size={15} />
                    <b>
                      {agentT(
                        '主机指纹（来自分享码，尚未在本机确认）',
                        'Host fingerprint (from share package, not yet verified on this computer)',
                      )}
                    </b>
                  </span>
                  <code className="mono share-fingerprint-value">
                    {unlocked.node.host_key_sha256}
                  </code>
                </div>
              </div>

              {/* Existing Node Conflict Panel */}
              {unlocked.existing_matches.length > 0 ? (
                <div className="share-section">
                  <div className="share-section-head">
                    <span className="share-section-title">
                      {agentT('本机已有匹配节点', 'Matching local node(s) found')}
                    </span>
                  </div>
                  {exactMatches.length > 0 ? (
                    <div className="share-choice-list" role="radiogroup" aria-label={agentT('节点处理方式', 'Target node mode')}>
                      <label className="share-choice-card" data-selected={targetMode === 'reuse' ? 'true' : 'false'}>
                        <input
                          type="radio"
                          name="share-target-mode"
                          checked={targetMode === 'reuse'}
                          onChange={() =>
                            handleTargetModeChange('reuse', exactMatches[0]?.node_id ?? activeMatch?.node_id)
                          }
                        />
                        <div className="share-choice-body">
                          <div className="share-choice-head">
                            <strong>
                              {agentT(
                                `直接复用本机已有节点「${(exactMatches.find((m) => m.node_id === selectedExistingId) ?? exactMatches[0])?.name ?? ''}」`,
                                `Reuse existing local node "${(exactMatches.find((m) => m.node_id === selectedExistingId) ?? exactMatches[0])?.name ?? ''}"`,
                              )}
                            </strong>
                            <Pill tone="accepted">{agentT('配置完全一致', 'Exact match')}</Pill>
                          </div>
                          <span className="share-choice-desc">
                            {agentT(
                              '不修改节点配置，仅导入缺少的 Agent。',
                              'Leaves node settings untouched and imports only missing Agents.',
                            )}
                          </span>
                        </div>
                      </label>
                      <label className="share-choice-card" data-selected={targetMode === 'create' ? 'true' : 'false'}>
                        <input
                          type="radio"
                          name="share-target-mode"
                          checked={targetMode === 'create'}
                          onChange={() => handleTargetModeChange('create')}
                        />
                        <div className="share-choice-body">
                          <div className="share-choice-head">
                            <strong>{agentT('新建为独立节点', 'Create as a separate node')}</strong>
                          </div>
                          <span className="share-choice-desc">
                            {agentT(
                              '保留现有节点不变，额外创建一份独立登记。',
                              'Keep the existing node as-is and register a separate copy.',
                            )}
                          </span>
                        </div>
                      </label>
                    </div>
                  ) : (
                    <div className="stack tight">
                      {activeMatch && activeMatch.diff_fields.length > 0 ? (
                        <div className="share-diff-note">
                          <span className="muted" style={{ fontSize: 12.5 }}>
                            {agentT(
                              `与本机节点「${activeMatch.name}」存在配置差异字段：`,
                              `Differences compared to local node "${activeMatch.name}": `,
                            )}
                          </span>
                          <div className="row wrap-row" style={{ gap: 6, marginTop: 6 }}>
                            {activeMatch.diff_fields.map((field) => (
                              <span key={field} className="share-diff-chip mono">
                                {field}
                                <span className="muted"> ({diffFieldLabel(field)})</span>
                              </span>
                            ))}
                          </div>
                        </div>
                      ) : null}

                      <div className="share-choice-list" role="radiogroup" aria-label={agentT('冲突处理方式', 'Conflict resolution')}>
                        <label className="share-choice-card" data-selected={targetMode === 'create' ? 'true' : 'false'}>
                          <input
                            type="radio"
                            name="share-target-mode"
                            checked={targetMode === 'create'}
                            onChange={() => handleTargetModeChange('create')}
                          />
                          <div className="share-choice-body">
                            <div className="share-choice-head">
                              <strong>{agentT('新建为独立节点', 'Create as a separate node')}</strong>
                              <Pill tone="accepted">{agentT('推荐', 'Recommended')}</Pill>
                            </div>
                            <span className="share-choice-desc">
                              {agentT(
                                '不修改现有节点配置，避免影响本机已有会话恢复。',
                                'Leaves existing nodes untouched so durable session recovery is unaffected.',
                              )}
                            </span>
                          </div>
                        </label>

                        {activeMatch ? (
                          <label className="share-choice-card" data-selected={targetMode === 'update' ? 'true' : 'false'}>
                            <input
                              type="radio"
                              name="share-target-mode"
                              checked={targetMode === 'update'}
                              onChange={() => handleTargetModeChange('update', activeMatch.node_id)}
                            />
                            <div className="share-choice-body">
                              <div className="share-choice-head">
                                <strong>
                                  {agentT(
                                    `覆盖更新已有节点「${activeMatch.name}」`,
                                    `Overwrite existing node "${activeMatch.name}"`,
                                  )}
                                </strong>
                                <span className="mono muted" style={{ fontSize: 12 }}>
                                  r{activeMatch.revision}
                                </span>
                              </div>
                              <span className="share-choice-desc">
                                {agentT(
                                  '修改运行字段会使该节点上已有会话的持久恢复与授权失效。',
                                  'Changing runtime fields invalidates durable session recovery and grants for existing sessions on this node.',
                                )}
                              </span>
                            </div>
                          </label>
                        ) : null}
                      </div>

                      {targetMode === 'update' && activeMatch ? (
                        <Notice
                          tone={activeMatch.identity_changed ? 'bad' : 'wait'}
                          title={
                            activeMatch.identity_changed
                              ? agentT('覆盖更新将修改服务器身份', 'Overwriting will change server identity')
                              : agentT('覆盖更新将影响旧会话恢复', 'Overwriting affects existing session recovery')
                          }
                        >
                          <div className="stack tight">
                            <span>
                              {agentT(
                                '运行配置变化后，该节点上旧会话的持久恢复与授权将失效。',
                                'Changing runtime settings invalidates durable session recovery and grants on this node.',
                              )}
                            </span>
                            {activeMatch.identity_changed ? (
                              <label className="check">
                                <input
                                  type="checkbox"
                                  checked={confirmIdentityChange}
                                  onChange={(e) => setConfirmIdentityChange(e.target.checked)}
                                />
                                <span>
                                  {agentT(
                                    '我确认修改该已有节点的服务器身份（主机、用户或指纹变化）',
                                    'I confirm changing this existing node’s server identity (host, user, or fingerprint)',
                                  )}
                                </span>
                              </label>
                            ) : null}
                          </div>
                        </Notice>
                      ) : null}
                    </div>
                  )}

                  {unlocked.existing_matches.length > 1 && targetMode !== 'create' ? (
                    <Field label={agentT('选择目标本机节点', 'Select target local node')}>
                      <select
                        className="select"
                        value={selectedExistingId}
                        onChange={(e) => handleTargetModeChange(targetMode, e.target.value)}
                      >
                        {(targetMode === 'reuse' ? exactMatches : unlocked.existing_matches).map((match) => (
                          <option key={match.node_id} value={match.node_id}>
                            {match.name} (r{match.revision})
                          </option>
                        ))}
                      </select>
                    </Field>
                  ) : null}
                </div>
              ) : null}

              {/* Agents List */}
              {unlocked.agents.length > 0 ? (
                <div className="share-section">
                  <div className="share-section-head">
                    <span className="share-section-title">
                      {agentT(
                        `包含的云端 Agent（${selectedAgentIndices.length}/${unlocked.agents.length}）`,
                        `Included remote Agents (${selectedAgentIndices.length}/${unlocked.agents.length})`,
                      )}
                    </span>
                  </div>
                  <div className="share-agent-list">
                    {unlocked.agents.map((agent) => {
                      const equivId = activeEquivNodeId
                        ? agent.equivalent_profile_ids_by_node[activeEquivNodeId]
                        : undefined;
                      const checked = selectedAgentIndices.includes(agent.index);
                      return (
                        <label key={agent.index} className="share-agent-row" data-checked={checked ? 'true' : 'false'}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleAgentIndex(agent.index)}
                          />
                          <span className="share-agent-main">
                            <span className="share-agent-head">
                              <b>{agent.name}</b>
                              <Pill tone="muted">{providerLabel[agent.provider] ?? agent.provider}</Pill>
                              {equivId ? (
                                <Pill tone="plum">
                                  {agentT('本机已有等价配置，将自动复用', 'Equivalent local profile exists; will reuse')}
                                </Pill>
                              ) : null}
                            </span>
                            {agent.model || agent.reasoning_effort ? (
                              <span className="mono muted share-agent-sub">
                                {[agent.model, agent.reasoning_effort].filter(Boolean).join(' · ')}
                              </span>
                            ) : null}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {/* Connection & Authentication Section */}
              <div className="share-section">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={connectNow}
                    onChange={(e) => setConnectNow(e.target.checked)}
                  />
                  <b>
                    {agentT('导入后探活核验指纹并立即连接', 'Probe fingerprint and connect immediately after import')}
                  </b>
                </label>

                {connectNow ? (
                  <div className="stack tight">
                    {unlocked.includes_ssh_password ? (
                      <div className="cred-card">
                        <span className="cred-card-icon" aria-hidden="true">
                          <Icon name="key" size={18} />
                        </span>
                        <span className="stack tight" style={{ gap: 2 }}>
                          <b>
                            {agentT(
                              '加密分享包已包含 SSH 密码，将直接用于验证连接',
                              'Encrypted share package includes the SSH password and will be used to verify the connection',
                            )}
                          </b>
                          <span className="muted" style={{ fontSize: 12 }}>
                            {agentT(
                              '密码仅在本地后端解密后用于 SSH 握手，不会写入浏览器本地存储。',
                              'Decrypted only in the local backend for the SSH handshake; never written to browser storage.',
                            )}
                          </span>
                        </span>
                      </div>
                    ) : reusedAlreadyConnected ? (
                      <Notice tone="muted">
                        {agentT(
                          '复用的本机节点当前已处于连接状态，将直接保持连接并导入所选 Agent。',
                          'The reused local node is already connected; it will stay connected while importing the selected Agents.',
                        )}
                      </Notice>
                    ) : (
                      <div className="stack tight">
                        <Segmented
                          label={agentT('登录方式', 'Authentication method')}
                          value={authMode}
                          onChange={(next) => setAuthMode(next)}
                          options={[
                            ['password', agentT('密码登录', 'Password')],
                            ['key', agentT('私钥登录', 'Private key')],
                          ]}
                        />
                        {authMode === 'password' ? (
                          <Field label={agentT('SSH 密码', 'SSH password')}>
                            <input
                              className="input"
                              type="password"
                              autoComplete="off"
                              value={sshPassword}
                              onChange={(e) => setSshPassword(e.target.value)}
                              placeholder={agentT('输入服务器 SSH 登录密码', 'Enter the server SSH password')}
                            />
                          </Field>
                        ) : (
                          <div className="stack tight">
                            <Field
                              label={agentT('本机私钥文件路径', 'Local private key path')}
                              hint={
                                unlocked.node.private_key_name
                                  ? agentT(
                                      `分享方私钥文件名参考：${unlocked.node.private_key_name}（私钥正文从未导出，请填写本机路径）`,
                                      `Sharer's key filename hint: ${unlocked.node.private_key_name} (key contents were never exported; enter your local path)`,
                                    )
                                  : agentT(
                                      '仅引用此电脑上的私钥路径，不复制私钥正文。',
                                      'Only stores the path on this computer; key contents are never copied.',
                                    )
                              }
                            >
                              <input
                                className="input mono"
                                value={privateKeyFile}
                                onChange={(e) => setPrivateKeyFile(e.target.value)}
                                placeholder="C:\\Users\\me\\.ssh\\id_ed25519"
                              />
                            </Field>
                            <Field
                              label={agentT('私钥口令（可选）', 'Key passphrase (optional)')}
                              hint={agentT('私钥没有口令可留空', 'Leave blank if the key has no passphrase')}
                            >
                              <input
                                className="input"
                                type="password"
                                autoComplete="off"
                                value={keyPassphrase}
                                onChange={(e) => setKeyPassphrase(e.target.value)}
                              />
                            </Field>
                          </div>
                        )}
                      </div>
                    )}

                    {!reusedAlreadyConnected ? (
                      unlocked.credential_storage_available ? (
                        <label className="check cred-remember">
                          <input
                            type="checkbox"
                            checked={rememberCredentials}
                            onChange={(e) => setRememberCredentials(e.target.checked)}
                          />
                          <span>
                            <b>{agentT('在此电脑加密保存认证', 'Encrypt and save credentials on this computer')}</b>
                            <span className="muted">
                              {agentT(
                                '指纹校验与 SSH 握手成功后，使用系统凭据加密保存在本机后端；不会写入浏览器。',
                                'Saved encrypted in the local backend after fingerprint verification and SSH handshake; never stored in the browser.',
                              )}
                            </span>
                          </span>
                        </label>
                      ) : (
                        <p className="muted" style={{ margin: 0, fontSize: 12 }}>
                          {agentT(
                            '当前系统暂不支持本机加密保存 SSH 认证，本次凭据仅用于当前连接。',
                            'Encrypted local SSH credential storage is unavailable on this computer; credentials apply only to this connection.',
                          )}
                        </p>
                      )
                    ) : null}

                    {unlocked.agents.length > 0 ? (
                      <label className="check" data-disabled={selectedAgentIndices.length === 0 ? 'true' : undefined}>
                        <input
                          type="checkbox"
                          checked={autoTestAgents}
                          disabled={selectedAgentIndices.length === 0}
                          onChange={(e) => setAutoTestAgents(e.target.checked)}
                        />
                        <span>
                          {agentT(
                            '连接后自动对导入的 Agent 运行轻量启动检查（不消耗模型额度）',
                            'Run a lightweight startup check on imported Agents after connecting (no model quota used)',
                          )}
                        </span>
                      </label>
                    ) : null}
                  </div>
                ) : (
                  <Notice tone="wait">
                    {agentT(
                      '离线保存不会联网探测服务器指纹，首次连接该节点时仍需再次确认服务器身份。',
                      'Offline import does not probe the server fingerprint over the network. You will still need to confirm server identity on first connection.',
                    )}
                  </Notice>
                )}
              </div>

              {/* Mandatory Trust Confirmation */}
              <label className="share-trust-box" data-checked={confirmShareTrust ? 'true' : 'false'}>
                <input
                  type="checkbox"
                  checked={confirmShareTrust}
                  onChange={(e) => setConfirmShareTrust(e.target.checked)}
                />
                <span>
                  {agentT(
                    `我确认该分享码来源可信，且目标地址 ${unlocked.node.host}:${unlocked.node.port} 为预期服务器`,
                    `I confirm this share package is from a trusted source and ${unlocked.node.host}:${unlocked.node.port} is the expected server`,
                  )}
                </span>
              </label>
            </div>
          ) : null}
        </div>
      )}
    </Dialog>
  );
}
