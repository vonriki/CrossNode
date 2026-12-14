import { useEffect, useRef, useState } from 'react';
import { t as agentT, useLocale } from './lib-i18n.ts';
import { ID_PATTERN, read, toApiError } from './lib-api.ts';
import { localizeBackendErrorMessage } from './lib-labels.ts';
import type { NodeRecord } from './lib-types.ts';
import { Button, Field } from './ui-kit.tsx';
import { Select } from './ui-select.tsx';

/** Mirrors coordinator nodeSchema. Paths refer to the remote server. */
export interface NodeDraft {
  id: string;
  name: string;
  host: string;
  port: string;
  username: string;
  host_key_sha256: string;
  private_key_file: string;
  execution_user: string;
  remote_platform: 'linux' | 'windows';
  remote_root: string;
  remote_node: string;
  remote_claude: string;
  remote_codex: string;
  remote_dsh: string;
  remote_minimax: string;
  remote_zcode: string;
  remote_grok: string;
  remote_hermes: string;
}

export const IDENTITY_FIELDS: Array<keyof NodeDraft> = ['host', 'port', 'username', 'host_key_sha256', 'execution_user'];

export function emptyNode(): NodeDraft {
  return {
    id: '',
    name: '',
    host: '',
    port: '22',
    username: '',
    host_key_sha256: '',
    private_key_file: '',
    execution_user: '',
    remote_platform: 'linux',
    remote_root: '/opt/crossnode',
    remote_node: '/usr/bin/node',
    remote_claude: '',
    remote_codex: '',
    remote_dsh: '',
    remote_minimax: '',
    remote_zcode: '',
    remote_grok: '',
    remote_hermes: '',
  };
}

export function nodeDraftFrom(node: Partial<NodeRecord> & Record<string, unknown>): NodeDraft {
  const s = (v: unknown) => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v));
  return {
    id: s(node.id),
    name: s(node.name),
    host: s(node.host),
    port: s(node.port ?? 22),
    username: s(node.username),
    host_key_sha256: s(node.host_key_sha256),
    private_key_file: s(node.private_key_file),
    execution_user: s(node.execution_user),
    remote_platform: node.remote_platform === 'windows' ? 'windows' : 'linux',
    remote_root: s(node.remote_root),
    remote_node: s(node.remote_node || '/usr/bin/node'),
    remote_claude: s(node.remote_claude),
    remote_codex: s(node.remote_codex),
    remote_dsh: s(node.remote_dsh),
    remote_minimax: s(node.remote_minimax),
    remote_zcode: s(node.remote_zcode),
    remote_grok: s(node.remote_grok),
    remote_hermes: s(node.remote_hermes),
  };
}

const REMOTE = /^\/[a-zA-Z0-9_./-]+$/;
const remoteOk = (v: string, platform: NodeDraft['remote_platform']) => platform === 'windows'
  ? /^[A-Za-z]:\/(?:[^<>:"\\|?*\x00-\x1f/]+\/)*[^<>:"\\|?*\x00-\x1f/]+$/.test(v.replaceAll('\\', '/')) &&
    !v.split(/[\\/]/).some(part => part === '.' || part === '..' || /[ .]$/.test(part)) && v.length <= 1024
  : REMOTE.test(v) && !v.split('/').includes('..') && !v.endsWith('/');

export function nodeProblems(d: NodeDraft, withId = true) {
  const out: string[] = [];
  if (withId && !ID_PATTERN.test(d.id)) out.push(agentT("节点 ID 只能包含字母、数字、_ 和 -", "Node ID may contain letters, numbers, _ and - only"));
  if (!d.name.trim() || d.name.length > 100) out.push(agentT("名称 1–100 字", "Name must contain 1–100 characters"));
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.:-]{0,252}$/.test(d.host)) out.push(agentT("主机名或 IP 格式不对", "Invalid hostname or IP address"));
  const port = Number(d.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) out.push(agentT("端口 1–65535", "Port must be 1–65535"));
  if (!(d.remote_platform === 'windows' ? /^[^/\x00-\x1f]{1,256}$/ : /^[a-zA-Z_][a-zA-Z0-9_-]{0,50}$/).test(d.username)) out.push(agentT("SSH 用户名格式不对", "Invalid SSH username"));
  if (!/^SHA256:[A-Za-z0-9+/]{43}$/.test(d.host_key_sha256)) out.push(agentT("主机指纹应为 SHA256: 加 43 位 base64（ssh-keyscan | ssh-keygen -lf -）", "Fingerprint must be SHA256: followed by 43 base64 characters (ssh-keyscan | ssh-keygen -lf -)"));
  if (d.execution_user && (d.remote_platform === 'windows' ? d.execution_user !== d.username : !/^[a-zA-Z_][a-zA-Z0-9_-]{0,50}$/.test(d.execution_user))) out.push(agentT("执行用户格式不对；Windows 需与 SSH 用户相同", "Invalid execution user; Windows requires the SSH user"));
  for (const [label, value, required] of [
    [agentT("安装目录", "Installation directory"), d.remote_root, true],
    [agentT("Node 路径", "Node path"), d.remote_node, true],
    [agentT("Claude 路径", "Claude path"), d.remote_claude, false],
    [agentT("Codex 路径", "Codex path"), d.remote_codex, false],
    [agentT("DSH 路径", "DSH path"), d.remote_dsh, false],
    [agentT("MiniMax 路径", "MiniMax path"), d.remote_minimax, false],
    [agentT("ZCode 路径", "ZCode path"), d.remote_zcode, false],
    [agentT("Grok 路径", "Grok path"), d.remote_grok, false],
    [agentT("Hermes 路径", "Hermes path"), d.remote_hermes, false],
  ] as const)
    if ((required || value) && !remoteOk(value, d.remote_platform)) out.push(label + agentT("必须是远端主机上的有效绝对路径", " must be a valid absolute path on the remote host"));
  return out;
}

/** Draft → nodeSchema fields. Optional fields are omitted, never sent as empty strings. */
export function nodeConfig(d: NodeDraft) {
  const remotePath = (value: string) => d.remote_platform === 'windows' ? value.trim().replaceAll('\\', '/') : value.trim();
  return {
    name: d.name.trim(),
    host: d.host.trim(),
    port: Number(d.port),
    username: d.username.trim(),
    host_key_sha256: d.host_key_sha256.trim(),
    ...(d.private_key_file.trim() ? { private_key_file: d.private_key_file.trim() } : {}),
    ...(d.execution_user.trim() ? { execution_user: d.execution_user.trim() } : {}),
    ...(d.remote_platform === 'windows' ? { remote_platform: 'windows' as const } : {}),
    remote_root: remotePath(d.remote_root),
    remote_node: remotePath(d.remote_node),
    ...(d.remote_claude.trim() ? { remote_claude: remotePath(d.remote_claude) } : {}),
    ...(d.remote_codex.trim() ? { remote_codex: remotePath(d.remote_codex) } : {}),
    ...(d.remote_dsh.trim() ? { remote_dsh: remotePath(d.remote_dsh) } : {}),
    ...(d.remote_minimax.trim() ? { remote_minimax: remotePath(d.remote_minimax) } : {}),
    ...(d.remote_zcode.trim() ? { remote_zcode: remotePath(d.remote_zcode) } : {}),
    ...(d.remote_grok.trim() ? { remote_grok: remotePath(d.remote_grok) } : {}),
    ...(d.remote_hermes.trim() ? { remote_hermes: remotePath(d.remote_hermes) } : {}),
  };
}

export function identityChanged(before: NodeDraft, after: NodeDraft) {
  return IDENTITY_FIELDS.filter((key) => before[key].trim() !== after[key].trim());
}

export function NodeFields({
  draft,
  onChange,
  idLocked,
}: {
  draft: NodeDraft;
  onChange: (next: NodeDraft) => void;
  idLocked?: boolean;
}) {
  useLocale();
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probeHint, setProbeHint] = useState<string | null>(null);
  const probeAbort = useRef<AbortController | null>(null);
  useEffect(() => () => probeAbort.current?.abort(), []);
  const set = (key: keyof NodeDraft) => (e: { target: { value: string } }) => {
    if (key === 'host' || key === 'port' || key === 'host_key_sha256') {
      setProbeError(null);
      setProbeHint(null);
    }
    onChange({ ...draft, [key]: e.target.value });
  };
  const trimmedHost = draft.host.trim();
  const parsedPort = Number(draft.port);
  const canProbe =
    /^[a-zA-Z0-9][a-zA-Z0-9.:-]{0,252}$/.test(trimmedHost) &&
    Number.isInteger(parsedPort) &&
    parsedPort >= 1 &&
    parsedPort <= 65535;
  const probeFingerprint = () => {
    if (!canProbe || probing) return;
    probeAbort.current?.abort();
    const controller = new AbortController();
    probeAbort.current = controller;
    setProbing(true);
    setProbeError(null);
    setProbeHint(null);
    void read('nodes.onboarding.host_key', { host: trimmedHost, port: parsedPort }, controller.signal)
      .then((identity) => {
        if (controller.signal.aborted) return;
        if (identity.revoked) {
          setProbeError(
            agentT(
              "该服务器密钥在本机 known_hosts 中已被标记为 @revoked，不能自动填入。",
              "This server key is marked @revoked in local known_hosts and cannot be filled.",
            ),
          );
          return;
        }
        onChange({ ...draft, host_key_sha256: identity.fingerprint });
        setProbeHint(
          agentT(
            `已读取服务器当前指纹（${identity.algorithm}，未发送密码）；若与原指纹不同，保存前请在下方确认服务器身份变化。`,
            `Observed server fingerprint (${identity.algorithm}, no password sent). Confirm the identity change below before saving.`,
          ),
        );
      })
      .catch((caught) => {
        if (controller.signal.aborted) return;
        const failure = toApiError(caught);
        setProbeError(localizeBackendErrorMessage(failure.code, failure.message));
      })
      .finally(() => {
        if (probeAbort.current === controller) setProbing(false);
      });
  };
  return (
    <div className="stack">
      <div className="form-grid">
        <Field label={agentT("节点 ID", "Node ID")} hint={idLocked ? agentT("不可修改", "Cannot be changed") : agentT("注销后永久停用，不可复用", "Permanently retired after removal; cannot be reused")}>
          <input className="input mono" value={draft.id} maxLength={100} disabled={idLocked} onChange={set('id')} />
        </Field>
        <Field label={agentT("名称", "Name")}>
          <input className="input" value={draft.name} maxLength={100} onChange={set('name')} />
        </Field>
      </div>
      <span className="h3">{agentT("服务器身份", "Server identity")}</span>
      <div className="form-grid">
        <Field label={agentT("主机", "Host")}>
          <input className="input mono" value={draft.host} onChange={set('host')} placeholder="10.0.0.5" />
        </Field>
        <Field label={agentT("端口", "Port")}>
          <input className="input mono" inputMode="numeric" value={draft.port} onChange={set('port')} />
        </Field>
        <Field label={agentT("SSH 用户", "SSH user")}>
          <input className="input mono" value={draft.username} onChange={set('username')} />
        </Field>
        <Field label={agentT("执行用户", "Execution user")} hint={agentT("留空即 SSH 用户；不同时用 runuser 切换", "Leave blank to use the SSH user; otherwise switch with runuser")}>
          <input className="input mono" value={draft.execution_user} onChange={set('execution_user')} />
        </Field>
        <Field
          group
          label={agentT("主机密钥指纹", "Host key fingerprint")}
          hint={probeHint ?? agentT("不匹配时后端拒绝连接，不提供跳过", "Connections are rejected on a fingerprint mismatch")}
          error={probeError}
        >
          <div className="row" style={{ gap: 8 }}>
            <input className="input mono grow" value={draft.host_key_sha256} onChange={set('host_key_sha256')} placeholder="SHA256:…" />
            <Button
              small
              variant="quiet"
              icon="refresh"
              busy={probing}
              disabled={!canProbe || probing}
              title={
                canProbe
                  ? agentT("仅执行 SSH 密钥交换读取服务器当前主机指纹，不发送任何密码", "Read the current server host key via SSH key exchange without sending credentials")
                  : agentT("请先填写有效的主机地址和端口", "Enter a valid host and port first")
              }
              onClick={probeFingerprint}
            >
              {agentT("读取指纹", "Read fingerprint")}
            </Button>
          </div>
        </Field>
        <Field label={agentT("私钥文件（本机路径，可选）", "Private key file (local path, optional)")} hint={agentT("只保存路径引用；留空则用密码认证。密码或口令在连接时提供，可选择在此电脑加密保存", "Only the path is stored. Leave blank for password authentication. Credentials can be encrypted on this computer when connecting.")}>
          <input className="input mono" value={draft.private_key_file} onChange={set('private_key_file')} placeholder="C:\Users\me\.ssh\id_ed25519" />
        </Field>
      </div>
      <span className="h3">{agentT("服务器上的运行路径", "Execution paths on the server")}</span>
      <div className="form-grid">
        <Field label={agentT('远端主机系统', 'Remote operating system')}>
          <Select className="input" value={draft.remote_platform} onChange={set('remote_platform')}>
            <option value="linux">Linux</option><option value="windows">Windows</option>
          </Select>
        </Field>
        <Field label={agentT("安装目录", "Installation directory")}>
          <input className="input mono" value={draft.remote_root} onChange={set('remote_root')} />
        </Field>
        <Field label="Node">
          <input className="input mono" value={draft.remote_node} onChange={set('remote_node')} />
        </Field>
        <Field label={agentT("Claude Code（可选）", "Claude Code (optional)")} hint={agentT("档案的可执行文件留空时继承这里", "Inherited when the profile executable is blank")}>
          <input className="input mono" value={draft.remote_claude} onChange={set('remote_claude')} placeholder="/usr/local/bin/claude" />
        </Field>
        <Field label={agentT("Codex（可选）", "Codex (optional)")}>
          <input className="input mono" value={draft.remote_codex} onChange={set('remote_codex')} />
        </Field>
        <Field label={agentT("DeepseekHarness（可选）", "DeepSeek Harness (optional)")}>
          <input className="input mono" value={draft.remote_dsh} onChange={set('remote_dsh')} />
        </Field>
        <Field label={agentT("MiniMax（可选）", "MiniMax (optional)")}>
          <input className="input mono" value={draft.remote_minimax} onChange={set('remote_minimax')} />
        </Field>
        <Field label={agentT("ZCode（可选）", "ZCode (optional)")}>
          <input className="input mono" value={draft.remote_zcode} onChange={set('remote_zcode')} />
        </Field>
        <Field label={agentT("Grok（可选）", "Grok (optional)")}>
          <input className="input mono" value={draft.remote_grok} onChange={set('remote_grok')} />
        </Field>
        <Field label={agentT("Hermes（可选）", "Hermes (optional)")}>
          <input className="input mono" value={draft.remote_hermes} onChange={set('remote_hermes')} />
        </Field>
      </div>
    </div>
  );
}
