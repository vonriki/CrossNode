import { t as agentT, useLocale } from './lib-i18n.ts';
import { agentLabels } from './lib-agent-localization.ts';
import { mutate, read, type Data, type Params } from './lib-api.ts';
import { errorHint, type Tone } from './lib-labels.ts';
import { createStore } from './lib-store.ts';
import type { NodeRecord } from './lib-types.ts';

export type OnboardingRecord = Data<'nodes.onboarding.get'>;
export type HostIdentity = Data<'nodes.onboarding.host_key'>;
export type OnboardingState = OnboardingRecord['state'];
export type OnboardingConfig = NonNullable<OnboardingRecord['configuration']>;
export type StartParams = Params<'nodes.onboarding.start'>;
export type CredentialStatus = Data<'nodes.credentials.status'>;

/** Everything the wizard needs from the backend. The simulator implements the same surface. */
export interface OnboardingApi {
  simulated: boolean;
  hostKey(host: string, port: number): Promise<HostIdentity>;
  start(params: StartParams, label: string): Promise<OnboardingRecord>;
  selectUser?(params:Params<'nodes.onboarding.select_user'>,label:string):Promise<OnboardingRecord>;
  get(id: string, signal?: AbortSignal): Promise<OnboardingRecord>;
  prepare(params: Params<'nodes.onboarding.prepare'>, label: string): Promise<OnboardingRecord>;
  finish(params: Params<'nodes.onboarding.finish'>, label: string): Promise<OnboardingRecord>;
  cancel(id: string, label: string): Promise<OnboardingRecord>;
  nodes(signal?: AbortSignal): Promise<NodeRecord[]>;
  credentialStatus(nodeId: string, signal?: AbortSignal): Promise<CredentialStatus>;
  forgetCredentials(nodeId: string): Promise<{ forgotten: boolean }>;
}

export const realApi: OnboardingApi = {
  simulated: false,
  hostKey: (host, port) => read('nodes.onboarding.host_key', { host, port }),
  start: (params, label) => mutate('nodes.onboarding.start', params, label),
  selectUser:(params,label)=>mutate('nodes.onboarding.select_user',params,label),
  get: (id, signal) => read('nodes.onboarding.get', { id }, signal),
  prepare: (params, label) => mutate('nodes.onboarding.prepare', params, label),
  finish: (params, label) => mutate('nodes.onboarding.finish', params, label),
  cancel: (id, label) => mutate('nodes.onboarding.cancel', { id }, label),
  nodes: (signal) => read('nodes.list', {}, signal),
  credentialStatus: (nodeId, signal) => read('nodes.credentials.status', { node_id: nodeId }, signal),
  forgetCredentials: (nodeId) => mutate('nodes.credentials.forget', { node_id: nodeId }, agentT("忘记节点认证 ", "Forget node credentials") + nodeId) as Promise<{ forgotten: boolean }>,
};

/** Keep the exact previous runtime in recovery searches, including nonstandard paths. */
export function recoverySearchDirectories(record: OnboardingRecord | null, current: string): string {
  const candidates = [record?.created_directory, record?.configuration?.remote_root, record?.plan?.directory,
    ...current.split(/\r?\n/).map(line => line.trim())];
  return [...new Set(candidates.filter((value): value is string => typeof value === 'string' && (
    (/^\/[a-zA-Z0-9_./-]+$/.test(value) && !value.split('/').includes('..') && !value.endsWith('/')) ||
    (/^[A-Za-z]:\/(?:[^<>:"\\|?*\x00-\x1f/]+\/)*[^<>:"\\|?*\x00-\x1f/]+$/.test(value) &&
      value.length <= 1024 && !value.split('/').some(part => part === '.' || part === '..' || /[ .]$/.test(part))))))]
    .slice(0, 8).join('\n');
}

/* ---------- state vocabulary ---------- */

export const stateLabel: Record<OnboardingState, [string, Tone]> = agentLabels({
  connecting: ['正在登录', 'active'],
  choosing_user:['选择执行用户','wait'],
  detecting: ['正在检查', 'active'],
  needs_setup: ['等你确认初始化', 'wait'],
  preparing: ['正在初始化', 'active'],
  ready: ['环境已就绪', 'ended'],
  registered: ['已接入', 'accepted'],
  failed: ['没有完成', 'bad'],
  unknown: ['结果未确认', 'unknown'],
  cancelled: ['已取消', 'muted'],
});

export const TERMINAL = new Set<OnboardingState>(['registered', 'failed', 'unknown', 'cancelled']);

/** Poll cadence per live state. Waiting states poll slowly just to notice expiry or cancellation. */
export const POLL_MS: Partial<Record<OnboardingState, number>> = {
  connecting: 1200,
  choosing_user:15000,
  detecting: 1200,
  preparing: 1500,
  needs_setup: 15000,
  ready: 15000,
};

export const installationStatus: Record<string, [string, Tone, string]> = agentLabels({
  compatible: ['兼容，可直接使用', 'ended', '清单、组件摘要和当前文件都相符'],
  get runtime_base(): [string, Tone, string] { return [agentT('已找到现有 CNS', 'Existing CNS found'), 'wait', agentT('已识别现有运行目录；接入时检查并更新所需组件，保留现有会话', 'Existing runtime directory found; check and update required components while retaining existing sessions')]; },
  different_version: ['版本不同', 'wait', '这是另一个版本的 Crossnode 组件，保留不动'],
  incomplete: ['安装不完整', 'wait', '缺少文件或清单没有写完，保留不动'],
  legacy: ['旧版桥接文件', 'wait', '只发现了旧版 crossnode-mcp.mjs，没有现行清单，保留不动'],
  unrecognized: ['目录存在，但不是 Crossnode', 'muted', '没有确认它可用，也不会覆盖它'],
  unsafe: ['路径不安全', 'bad', '不是普通目录或含符号链接，不会触碰'],
  unreadable: ['没有读取权限', 'bad', '这个账号读不了它'],
});

export const remoteChangeLabel: Record<string, string> = agentLabels({
  get prepare_existing_cns() { return agentT('检查并更新 CNS 组件：复用匹配的组件，保留当前安装位置、会话目录与现有 Node', 'Check and update CNS components: reuse matching components and retain the installation location, session directories and existing Node'); },
  get install_private_node24() { return agentT('安装私有 Node.js 24：优先由服务器下载并校验，无法直连时通过本机缓存中转', 'Install private Node.js 24: download and verify on the server, with a local cache fallback if needed'); },
  create_isolated_runtime_directory: '创建一个全新的独立运行目录（已有目录不会被改写）',
  create_private_execution_user: '创建专用普通用户及私有主目录，不授予 sudo，不复制 root 登录配置',
  upload_verified_crossnode_components: '上传 Crossnode 桥接组件，并逐个读回校验',
  verify_runtime: '检查 Node 能运行、桥接脚本语法正确，最后写入就绪标记',
});

export const NEVER_DOES = agentLabels([
  '不替换系统 Node，不安装 npm，不修改 Shell 配置',
  '不读取 Agent 的登录文件，不复制账号或 API Key',
  '不调用任何模型，不创建 Agent 档案',
  '不签发任何本地项目权限',
  '不会递归删除任何目录',
]);

/* ---------- reasons ---------- */

export type FailureKind = 'scope' | 'platform' | 'ssh' | 'setup' | 'session' | 'other';

const reasonTable: Record<string, [FailureKind, string]> = agentLabels({
  SSH_AUTH_FAILED: ['ssh', '服务器拒绝了提供的密码或密钥。请检查用户名与登录方式，并确认服务器允许这种登录。'],
  SSH_PRIVATE_KEY_NOT_FOUND: ['ssh', '在这台电脑上找不到填写的 SSH 私钥文件。请核对路径是否正确（支持 ~/ 写法，如 ~/.ssh/id_ed25519）。'],
  SSH_PRIVATE_KEY_UNREADABLE: ['ssh', '无法读取填写的 SSH 私钥文件（可能是目录或权限不足）。请检查路径和文件权限。'],
  AUTH_REQUIRED: ['ssh', '没有可用的登录凭据：这次没有填写，本机也没有为这台服务器保存过匹配的认证。'],
  SSH_TIMEOUT: ['ssh', '连接服务器超时。请检查地址、端口和网络。'],
  SSH_CONNECTION_REFUSED: ['ssh', '服务器拒绝了 SSH 连接。请确认端口，以及服务器上的 SSH 服务正在运行。'],
  SSH_NETWORK_UNREACHABLE: ['ssh', '无法解析或到达这个地址。请检查拼写与网络。'],
  SSH_CONNECTION_RESET: ['ssh', '连接在登录前被重置。'],
  SSH_CONNECT_FAILED: ['ssh', 'SSH 连接在登录前关闭或失败。'],
  SSH_HOST_KEY_MISMATCH: ['ssh', '服务器的身份与刚才确认的不一致，已拒绝连接。'],
  SSH_HOST_KEY_REVOKED: ['ssh', '这台服务器的密钥在 known_hosts 里被明确标记为撤销，不能连接。'],
  SSH_CHANNEL_FAILED: ['ssh', '登录成功，但无法在服务器上打开检查通道。'],
  NODE_DISCONNECTED: ['ssh', '接入过程中 SSH 连接断开了。'],
  EXECUTION_USER_MISMATCH: ['setup', '服务器上实际运行的账号与要求的执行用户不一致。'],
  EXECUTION_USER_ROOT: ['setup', '新节点不能让 Agent 以 root 执行。保留 root 登录 SSH，将执行用户设为 crossnode 等普通用户。'],
  EXECUTION_USER_SELECTION_REQUIRED: ['setup', '请选择本次接入使用的执行用户，后续组件和 Agent 将在该用户下运行。'],
  EXECUTION_USER_UNSAFE: ['setup', '无法安全使用此执行用户：需要非 root 身份、本人拥有的 /home 主目录，且不属于 root、sudo、wheel 或 admin 组。请换一个用户名；不会覆盖已有配置或修改原用户权限。'],
  UNSUPPORTED_PLATFORM: ['platform', '自动初始化目前只支持 Linux 服务器。'],
  UNSUPPORTED_LIBC: ['platform', '服务器的 C 库过旧或无法识别（需要 glibc 2.28 以上），不能自动安装官方 Node。'],
  UNSUPPORTED_NODE_INSTALLATION: ['platform', '这台服务器不能自动安装私有 Node。'],
  UNSUPPORTED_REMOTE_HOME: ['platform', '这个账号的主目录路径含有不受支持的字符。'],
  NODE_DOWNLOAD_FAILED: ['setup', '下载官方 Node 没有成功。是否已创建用户或目录请查看本次准备记录。'],
  REMOTE_UPLOAD_FAILED: ['setup', '上传组件失败。'],
  REMOTE_CHECKSUM_MISMATCH: ['setup', '上传后读回的校验值不一致，已停止，没有继续使用这些文件。'],
  REMOTE_INSTALLATION_CONFLICT: ['setup', '目标目录在检查之后被占用了。软件不会覆盖它，请重新检测。'],
  UNSAFE_REMOTE_PATH: ['setup', '安装路径含符号链接或不是普通目录，软件不会覆盖。'],
  CNS_MANIFEST_UNSAFE_PATH: ['setup', '安装目录或父目录未通过安全校验（如含符号链接、属主不符，或 Linux 父目录存在同组/其他用户写权限，例如 ~/.local 为 775 时可先执行 chmod 755 ~/.local 后重试）。'],
  CNS_MANIFEST_IDENTITY_CHANGED: ['setup', '写入安装清单时执行用户、主目录或组件位置发生了变化，请重新检查。'],
  CNS_MANIFEST_NODE_CHANGED: ['setup', '写入安装清单时检测到 Node 可执行文件发生变化或版本不受支持，请重新检查。'],
  CNS_MANIFEST_COMPONENT_CHANGED: ['setup', '写入安装清单前组件文件大小或校验和发生变化，已停止，请重新检查。'],
  CNS_MANIFEST_WRITE_FAILED: ['setup', '无法在服务器上写入 CNS 安装清单，请检查目录权限后重试。'],
  CNS_MANIFEST_INVALID: ['setup', 'CNS 组件清单格式无效，无法完成校验。'],
  CNS_MANIFEST_INVALID_RESPONSE: ['setup', '服务器返回的 CNS 安装清单无效或与刚准备的安装不匹配，请重新检查。'],
  NODE_RUNTIME_VERIFICATION_FAILED: ['setup', '安装后的 Node 没有通过运行检查。'],
  REMOTE_STEP_FAILED: ['setup', '服务器上的某一步命令没有成功结束。'],
  INVALID_REMOTE_INSPECTION: ['setup', '服务器返回的检查结果无效或超出长度限制。'],
  ONBOARDING_TIMEOUT: ['setup', '某一步等待超时。'],
  BUNDLE_INTEGRITY_FAILED: ['other', '本机的桥接组件没有通过完整性校验，需要重新安装或更新 Crossnode 桌面端。'],
  ONBOARDING_FAILED: ['other', '接入没有完成，后端没有给出更具体的原因。'],
  ONBOARDING_EXPIRED: ['session', '这次接入已过期（认证最多在内存里保留 15 分钟）。重新检测即可。'],
  COORDINATOR_RESTARTED: ['session', '后端在接入过程中重启了，进行到哪一步无法确认。'],
  COORDINATOR_CLOSED: ['session', '后端关闭了，这次接入被中断。'],
  CANCELLED_BY_OWNER: ['session', '你取消了这次接入。'],
  ONBOARDING_CANCELLED: ['session', '这次接入已被取消。'],
  NODE_REGISTRATION_INTERRUPTED: ['session', '登记过程被打断，节点可能已经登记。'],
});

export function reasonInfo(code: string | null | undefined): { kind: FailureKind; text: string; code: string } {
  const key = code ?? 'ONBOARDING_FAILED';
  const hit = reasonTable[key];
  return hit ? { kind: hit[0], text: hit[1], code: key } : { kind: 'other', text: agentT("后端给出了未收录的原因码。", "The backend returned an unknown reason code."), code: key };
}

/** Hints for errors thrown by the six calls themselves (not the record `reason`). */
export const onboardingHint: Record<string, string> = agentLabels({
  HOST_PROBE_EXPIRED: '身份读取已过期（10 分钟）。请重新检测，软件会再读一次。',
  HOST_IDENTITY_CONFIRMATION_REQUIRED: '首次连接需要你先确认服务器身份。',
  HOST_KEY_CHANGE_CONFIRMATION_REQUIRED: '服务器身份变化需要你单独确认。',
  SSH_HOST_KEY_REVOKED: '这台服务器的密钥在 known_hosts 里被明确撤销，不能用任何确认绕过。',
  SSH_HOST_KEY_MISMATCH: '确认的身份与读到的不一致，没有发送任何认证。',
  BUSY: '同时进行的接入已满（最多 2 个），或后端正在关闭。先完成或取消另一个。',
  ONBOARDING_EXPIRED: '这次接入已过期或已被释放，需要重新检测。',
  NODE_RUNTIME_REQUIRED: '这台服务器需要私有 Node，必须由你确认安装。',
  UNSUPPORTED_NODE_INSTALLATION: '这台服务器不能自动安装 Node。',
  INVALID_STATE: '当前状态不允许这一步，已重新读取记录。',
  VERSION_CONFLICT: '安装计划或节点修订已变化。请按最新内容重新确认。',
  NODE_SELECTION_REQUIRED: '本机有多个相同的节点，请选择复用哪一个。',
  NODE_UPDATE_CONFIRMATION_REQUIRED: '已登记的节点配置有差异，需要你确认更新。',
  NODE_IDENTITY_CONFIRMATION_REQUIRED: '服务器身份变化需要确认。',
  IDEMPOTENCY_CONFLICT: '这个编号已被另一份不同的请求使用，原记录没有被覆盖。',
  INVALID_REQUEST: '请求不符合接口约束。如果后端是旧版，可能还没有重启载入新接口。',
  NOT_FOUND: '后端没有这次接入的记录。',
});

export function hintFor(code: string) {
  return onboardingHint[code] ?? errorHint[code] ?? agentT("后端拒绝了这个请求。", "The backend rejected this request.");
}

/* ---------- existing nodes and configuration differences ---------- */

export interface NodeIdentityLike {
  host: string;
  port: number;
  username: string;
  execution_user?: string | null;
}

export function sameServer(node: NodeRecord, target: NodeIdentityLike) {
  return (
    node.host.toLowerCase() === target.host.toLowerCase() &&
    node.port === target.port &&
    node.username === target.username &&
    (node.execution_user ?? node.username) === (target.execution_user ?? target.username)
  );
}

const DIFF_FIELDS: Array<[string, string]> = agentLabels([
  ['name', '名称'],
  ['host_key_sha256', '服务器身份'],
  ['private_key_file', '私钥文件'],
  ['remote_root', '运行目录'],
  ['remote_node', 'Node 路径'],
  ['remote_claude', 'Claude Code 路径'],
  ['remote_codex', 'Codex 路径'],
  ['remote_dsh', 'DeepseekHarness 路径'],
  ['remote_minimax', 'MiniMax 路径'],
  ['remote_zcode', 'ZCode 路径'],
  ['remote_grok', 'Grok 路径'],
  ['remote_hermes', 'Hermes 路径'],
]);

export interface DiffRow {
  key: string;
  label: string;
  before: string;
  after: string;
  /** The connection must be idle to change anything except the name. */
  connection: boolean;
}

const norm = (value: unknown) => (value === null || value === undefined || value === '' ? '' : String(value));

export function configDiff(next: OnboardingConfig, current: NodeRecord): DiffRow[] {
  const a = current as unknown as Record<string, unknown>;
  const b = next as unknown as Record<string, unknown>;
  const rows: DiffRow[] = [];
  for (const [key, label] of [...DIFF_FIELDS, ['execution_user', agentT("执行用户", "Execution user")]] as Array<[string, string]>) {
    const before = norm(a[key]);
    const after = norm(b[key]);
    if (before !== after) rows.push({ key, label, before, after, connection: key !== 'name' });
  }
  return rows;
}

/* ---------- the unfinished onboarding (non-secret only) ---------- */

export interface OnboardingMeta {
  id: string;
  host: string;
  port: number;
  username: string;
  name: string;
  at: string;
}

const META_KEY = 'crossnode.onboarding.v1';

function loadMeta(): OnboardingMeta | null {
  try {
    const raw = localStorage.getItem(META_KEY);
    const value = raw ? (JSON.parse(raw) as Partial<OnboardingMeta>) : null;
    return value && typeof value.id === 'string' && typeof value.host === 'string' && typeof value.port === 'number' && typeof value.username === 'string'
      ? { id: value.id, host: value.host, port: value.port, username: value.username, name: value.name ?? '', at: value.at ?? '' }
      : null;
  } catch {
    return null;
  }
}

/**
 * Only the onboarding ID and the address the user typed are remembered, so a reload can
 * ask the backend about the original record instead of starting another one.
 * Passwords, passphrases and fingerprints never touch this store.
 */
export const activeOnboarding = createStore<OnboardingMeta | null>(loadMeta());
activeOnboarding.subscribe(() => {
  try {
    const value = activeOnboarding.get();
    if (value) localStorage.setItem(META_KEY, JSON.stringify(value));
    else localStorage.removeItem(META_KEY);
  } catch {
    /* storage unavailable: the reminder lives in this tab only */
  }
});

export function elapsedText(seconds: number) {
  const s = Math.max(0, Math.floor(seconds));
  return s < 60 ? s + agentT(" 秒", "s") : Math.floor(s / 60) + agentT(" 分 ", "min") + String(s % 60).padStart(2, '0') + agentT(" 秒", "s");
}
