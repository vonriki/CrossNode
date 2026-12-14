import { t as agentT, useLocale } from './lib-i18n.ts';
import type { ReactNode } from 'react';
import { useNow } from './lib-hooks.ts';
import type { ApiError } from './lib-api.ts';
import { bytes, clock, shortHash } from './lib-format.ts';
import { credentialReason, providerLabel, type Tone } from './lib-labels.ts';
import {
  NEVER_DOES,
  elapsedText,
  hintFor,
  installationStatus,
  reasonInfo,
  remoteChangeLabel,
  type DiffRow,
  type HostIdentity,
  type OnboardingRecord,
} from './lib-onboarding.ts';
import type { NodeRecord } from './lib-types.ts';
import { Icon } from './ui-icons.tsx';
import { Button, CopyId, Notice, Pill } from './ui-kit.tsx';

/* ---------- shared bits ---------- */

export function useElapsed(since: number | null) {
  useLocale();
  const now = useNow(1000, since !== null);
  return since === null ? 0 : Math.max(0, (now - since) / 1000);
}

/** Errors thrown by the six calls. A scope denial is called out as a boundary, not a fault. */
export function OnbError({ error, onRetry, retryLabel }: { error: ApiError | null | undefined; onRetry?: () => void; retryLabel?: string }) {
  useLocale();
  if (!error) return null;
  const action = onRetry ? (
    <Button small icon="refresh" onClick={onRetry}>
      {retryLabel ?? agentT("重试", "Retry")}
    </Button>
  ) : undefined;
  if (error.code === 'SCOPE_DENIED')
    return (
      <Notice
        tone="muted"
        title={agentT("被拒绝：权限或范围限制", "Denied: permissions or scope")}
        detail={<span className="mono">{error.code}</span>}
        action={action}
      >{agentT("在隔离验收环境里，这是预期的范围限制：它不探测真实服务器，也不做安装。其他环境里出现，表示绑定或权限不匹配，软件没有放宽权限。", "Expected in isolated preview, which does not probe or install on real servers. Elsewhere, this indicates a permission or binding mismatch.")}</Notice>
    );
  return (
    <Notice
      tone={error.uncertain ? 'unknown' : 'bad'}
      title={error.uncertain ? agentT("结果未确认", "Outcome unconfirmed") : agentT("这一步没有成功", "This step failed")}
      detail={
        <>
          <span className="mono">{error.code}</span> · {error.message}
          {error.requestId ? agentT(" · 请求 ", "· Request") + error.requestId.slice(0, 8) : ''}
        </>
      }
      action={action}
    >
      {hintFor(error.code)}
    </Notice>
  );
}

export interface TrailItem {
  label: ReactNode;
  state: 'done' | 'now' | 'next';
  note?: ReactNode;
}

/** Only facts that happened. No percentage, no invented sub-steps. */
export function Trail({ items, label }: { items: TrailItem[]; label: string }) {
  useLocale();
  return (
    <ol className="ob-trail" aria-label={label}>
      {items.map((item, index) => (
        <li key={index} data-state={item.state}>
          <span className="ob-mark" aria-hidden="true">
            {item.state === 'done' ? (
              <Icon name="check" size={13} />
            ) : item.state === 'now' ? (
              <span className="ob-pulse">
                <i />
                <i />
                <i />
              </span>
            ) : null}
          </span>
          <span className="ob-trail-t">
            <b>{item.label}</b>
            {item.note ? <small>{item.note}</small> : null}
          </span>
        </li>
      ))}
    </ol>
  );
}

export function TechDetails({ rec }: { rec: OnboardingRecord }) {
  useLocale();
  return (
    <details className="ob-tech">
      <summary>{agentT("技术详情（编号与指纹，不需要手填）", "Technical details (IDs and fingerprints, no manual input)")}</summary>
      <dl className="kv">
        <dt>{agentT("接入编号", "Connection ID")}</dt>
        <dd>
          <CopyId value={rec.id} />
        </dd>
        <dt>{agentT("安装计划摘要", "Installation plan digest")}</dt>
        <dd className="mono">{rec.plan_hash ?? agentT("尚未生成", "Not generated")}</dd>
        <dt>{agentT("服务器身份", "Server identity")}</dt>
        <dd className="mono">{rec.host_key_sha256}</dd>
        <dt>{agentT("创建 / 更新", "Create / update")}</dt>
        <dd>
          {clock(rec.created_at)} / {clock(rec.updated_at)}
        </dd>
        <dt>{agentT("接入会话到期", "Setup expires")}</dt>
        <dd>{clock(rec.expires_at)}{agentT("（最长 15 分钟）", "(up to 15 minutes)")}</dd>
        <dt>{agentT("是否调用了模型", "Model called")}</dt>
        <dd>{agentT("否（model_called: false）", "No (model_called: false)")}</dd>
        <dt>{agentT("Agent 登录检查", "Agent authentication check")}</dt>
        <dd>{agentT("没有检查（agent_authentication_checked: false）", "Not checked (agent_authentication_checked: false)")}</dd>
      </dl>
    </details>
  );
}

/* ---------- identity ---------- */

export function IdentityStage({
  probe,
  ack,
  onAck,
  existingNames,
}: {
  probe: HostIdentity;
  ack: boolean;
  onAck: (value: boolean) => void;
  existingNames: string[];
}) {
  useLocale();
  const where = probe.host + (probe.port === 22 ? '' : ':' + probe.port);
  if (probe.revoked)
    return (
      <div className="ob-stack">
        <Notice tone="bad" title={agentT("这台服务器的密钥已被标记为撤销", "Server key is marked revoked")}>{agentT("你本机的 known_hosts 里，", "In local known_hosts, ")}<b className="mono">{where}</b>{agentT("的这把密钥带有明确的 @revoked 记录，意思是「这把密钥不能再信任」。软件不允许用任何确认绕过它，也没有发送过任何密码。", " this key is marked @revoked and cannot be trusted. This cannot be bypassed. No password was sent.")}</Notice>
        <div className="ob-card">
          <b>{agentT("可以怎么做", "What you can do")}</b>
          <ul className="ob-list">
            <li>{agentT("先向服务器的管理员确认：服务器是否换过密钥、地址是否被别人接管。", "Ask the server administrator whether the key changed or the address was taken over.")}</li>
            <li>{agentT("确认安全并清理了 known_hosts 里的撤销记录之后，再回来重新检测。", "After verifying safety and resolving the revocation record in known_hosts, detect again.")}</li>
          </ul>
        </div>
        <FingerprintBlock probe={probe} label={agentT("读到的身份（仅供核对）", "Observed identity (for verification)")} />
      </div>
    );
  if (probe.trust === 'changed')
    return (
      <div className="ob-stack">
        <Notice tone="bad" title={agentT("这台服务器的身份和之前记录的不一样", "Server identity differs from the saved record")}>{agentT("软件刚刚联系了", "Contacted")}<b className="mono">{where}</b>{agentT("，它给出的身份与你本机之前记录的不同。常见原因是服务器重装了系统或换了主机；也可能是网络上有人在冒充它。还没有发送任何密码。", "; its identity differs from the saved record. This may indicate a reinstall, replacement or impersonation. No password was sent.")}</Notice>
        <div className="ob-compare">
          <div>
            <span className="ob-k">{agentT("之前记录的", "Previously recorded")}</span>
            {probe.known_fingerprints.length ? (
              probe.known_fingerprints.map((fp) => (
                <span key={fp} className="mono ob-fp">
                  {fp}
                </span>
              ))
            ) : (
              <span className="muted">{agentT("（没有）", "(none)")}</span>
            )}
          </div>
          <div data-new="1">
            <span className="ob-k">{agentT("现在读到的", "Currently observed")}</span>
            <span className="mono ob-fp">{probe.fingerprint}</span>
          </div>
        </div>
        {existingNames.length ? (
          <Notice tone="wait" title={agentT("已登记的节点会被更新", "The registered node will be updated")}>{agentT("本机已登记", "Registered locally")}{existingNames.join('、')}{agentT("。接入完成后它的服务器身份会换成新的，并且还需要你在下一步再确认一次。", ". Setup will replace its server identity after another confirmation.")}</Notice>
        ) : null}
        <label className="check ob-ack">
          <input type="checkbox" checked={ack} onChange={(e) => onAck(e.target.checked)} />
          <span>
            <b>{agentT("我确认这台服务器确实重装或更换过，并且已经通过可信的渠道（服务商控制台、管理员）核对。", "I verified the server replacement or reinstall through a trusted channel (provider console or administrator).")}</b>
            <span className="muted">{agentT("没有把握就先停在这里，不要继续。", "Stop here if you are unsure.")}</span>
          </span>
        </label>
      </div>
    );
  return (
    <div className="ob-stack">
      <Notice tone="wait" title={agentT("第一次连接这台服务器，请你确认一下", "Confirm this server on your first connection")} icon="shield">{agentT("软件已经联系到", "Connected to")}<b className="mono">{where}</b>{agentT("，并读到了它的身份（主机密钥）。目前还没有发送任何密码。", " and read its host key. No password was sent.")}</Notice>
      <div className="ob-card">
        <b>{agentT("你要确认的只有一件事", "Confirm one thing")}</b>
        <p>{agentT("这是不是你要接入的那台服务器？地址输错、或者网络被劫持时，这里读到的会是别人的机器。确认之后，软件会记住它的身份；以后如果身份发生变化，会直接拒绝连接并重新询问你。", "Is this your intended server? An incorrect address or intercepted connection could point elsewhere. Crossnode remembers the confirmed identity and rejects later changes until you confirm again.")}</p>
        <p className="muted">{agentT("不需要你手工计算或核对指纹，除非服务商给过你一份指纹想做比对。", "No manual fingerprint calculation is needed. Compare it if your provider supplied one.")}</p>
      </div>
      <FingerprintBlock probe={probe} label={agentT("技术详情：服务器身份", "Technical details: server identity")} collapsed />
      <label className="check ob-ack">
        <input type="checkbox" checked={ack} onChange={(e) => onAck(e.target.checked)} />
        <span>
          <b>{agentT("是我的服务器，继续", "This is my server; continue")}</b>
          <span className="muted">{agentT("之后才会使用你填写的登录信息。", "Login credentials will only be used afterward.")}</span>
        </span>
      </label>
    </div>
  );
}

function FingerprintBlock({ probe, label, collapsed }: { probe: HostIdentity; label: string; collapsed?: boolean }) {
  useLocale();
  const body = (
    <dl className="kv">
      <dt>{agentT("指纹", "Fingerprint")}</dt>
      <dd>
        <CopyId value={probe.fingerprint} />
      </dd>
      <dt>{agentT("类型", "Type")}</dt>
      <dd className="mono">{probe.algorithm}</dd>
      <dt>{agentT("读取有效至", "Valid until")}</dt>
      <dd>{clock(probe.expires_at)}</dd>
    </dl>
  );
  return collapsed ? (
    <details className="ob-tech">
      <summary>{label}</summary>
      {body}
    </details>
  ) : (
    <div className="ob-card">
      <b>{label}</b>
      {body}
    </div>
  );
}

/* ---------- detection ---------- */

export function ExecutionUserStage({rec,value,onChange,disabled=false}:{rec:OnboardingRecord;value:string;onChange:(value:string)=>void;disabled?:boolean}) {
  useLocale();
  const users=rec.execution_users??[];
  const common=users.filter(user=>user.kind!=='system'),system=users.filter(user=>user.kind==='system');
  const description=(reason?:string)=>({
    ROOT_EXECUTION_NOT_RECOMMENDED:agentT('Claude 的 bypass 模式不能以 root 运行。','Claude bypass mode cannot run as root.'),
    EXECUTION_USER_ROOT:agentT('Claude 的 bypass 模式不能以 root 运行，请选择普通用户。','Claude bypass mode cannot run as root. Choose a regular user.'),
    SWITCH_USER_UNAVAILABLE:agentT('当前 SSH 账号不能切换到此用户。','This SSH account cannot switch to this user.'),
    LOGIN_USER_ONLY:agentT('当前 SSH 账号只能使用自己的执行身份。','This SSH account can use only its own execution identity.'),
    SSH_USER_SWITCH_UNAVAILABLE:agentT('当前 SSH 账号不能切换到此用户。','This SSH account cannot switch to this user.'),
    NO_LOGIN_SHELL:agentT('此账户用于系统服务，没有可用的执行 Shell。','This service account has no usable execution shell.'),
  }[reason??'']??reason);
  const row=(user:typeof users[number])=><label className="ob-user-option" key={user.username} data-selected={value===user.username} data-disabled={!user.selectable}>
    <input type="radio" name="onboarding-execution-user" value={user.username} checked={value===user.username} disabled={disabled||!user.selectable} onChange={()=>onChange(user.username)}/>
    <span className="ob-user-body"><span className="ob-user-name"><strong>{user.username}</strong>
      {user.username===rec.recommended_execution_user?<Pill tone="accepted">{agentT('推荐','Recommended')}</Pill>:null}
      {user.username===rec.username?<span className="ob-fine">{agentT('SSH 登录用户','SSH login user')}</span>:null}
      <span className="ob-fine">UID {user.uid}</span></span>
      <span className="mono ob-user-home">{user.home}</span>
      <span className="ob-fine">{user.shell}</span>
      {user.reason?<span className="ob-user-reason">{description(user.reason)}</span>:null}
    </span>
  </label>;
  return <div className="ob-stack">
    <div className="ob-lead"><h3>{agentT('选择执行用户','Choose the execution user')}</h3>
      <p>{agentT('已用 ', 'Connected as ')}<strong>{rec.username}</strong>{agentT(' 登录服务器。请选择 CNS 和 Agent 使用的账户；SSH 仍使用刚才的登录信息。',' over SSH. Choose the account used by CNS and Agents. SSH keeps the login credentials you supplied.')}</p>
    </div>
    <fieldset className="ob-user-list" disabled={disabled}><legend className="sr-only">{agentT('服务器执行用户','Server execution user')}</legend>
      {common.map(row)}
      {rec.can_create_execution_user&&!users.some(user=>user.username==='crossnode')?<label className="ob-user-option" data-selected={value==='create:crossnode'}>
        <input type="radio" name="onboarding-execution-user" value="create:crossnode" checked={value==='create:crossnode'} onChange={()=>onChange('create:crossnode')}/>
        <span className="ob-user-body"><span className="ob-user-name"><strong>{agentT('创建 crossnode 用户','Create crossnode user')}</strong>
          {rec.recommended_execution_user==='crossnode'&&!users.some(user=>user.username==='crossnode')?<Pill tone="accepted">{agentT('推荐','Recommended')}</Pill>:null}</span>
          <span className="ob-fine">{agentT('将在初始化时创建普通用户和主目录。','A regular user and home directory will be created during initialization.')}</span></span>
      </label>:null}
      {system.length?<details className="ob-system-users"><summary>{agentT('查看系统账户','Show system accounts')} ({system.length})</summary><div className="ob-user-list">{system.map(row)}</div></details>:null}
    </fieldset>
    {value==='root'?<Notice tone="wait" title={agentT('以 root 执行','Run as root')}>{agentT('Claude Code 的 bypass 模式不能以 root 运行。需要该模式时，请选择 dev 等普通用户，或创建 crossnode。','Claude Code bypass mode cannot run as root. Choose a regular user such as dev, or create crossnode, if you need this mode.')}</Notice>:null}
    <p className="ob-fine">{agentT('Agent 的安装、登录和会话属于所选用户。沿用原用户可以继续使用其原有环境。','Agent installations, sign-in and sessions belong to the selected user. Reusing the original user keeps that environment available.')}</p>
  </div>;
}

export function DetectingStage({ rec }: { rec: OnboardingRecord }) {
  useLocale();
  const detecting = rec.state === 'detecting';
  return (
    <div className="ob-stack">
      <Trail
        label={agentT("检查进度", "Check progress")}
        items={[
          { label: agentT("核对服务器身份并登录", "Verify server identity and sign in"), state: detecting ? 'done' : 'now', note: rec.host + ':' + rec.port + ' · ' + rec.username },
          {
            label: agentT("检查系统、Node 和已有的 Crossnode 安装", "Check OS, Node and existing Crossnode installations"),
            state: detecting ? 'now' : 'next',
            note: agentT("只读检查标准位置和已登记目录", "Read-only checks of standard and registered locations"),
          },
          { label: agentT("给出建议：直接复用，或列出要做的事让你确认", "Recommend reuse or show a setup plan for confirmation"), state: 'next' },
        ]}
      />
      <p className="ob-fine">{agentT("到目前为止没有对服务器做任何修改。", "No server changes have been made so far.")}</p>
    </div>
  );
}

/* ---------- findings and plan ---------- */

const AGENT_KEYS: Array<[keyof typeof providerLabel, string[]]> = [
  ['claude', ['claude']],
  ['codex', ['codex']],
  ['dsh', ['dsh', 'deepseek-harness']],
  ['minimax', ['minimax']],
  ['zcode', ['zcode']],
  ['grok', ['grok']],
  ['hermes', ['hermes', 'hermes-acp']],
];

export function foundAgents(exes: Record<string, string> | undefined): Array<{ name: string; path: string }> {
  const out: Array<{ name: string; path: string }> = [];
  for (const [id, keys] of AGENT_KEYS) {
    const key = keys.find((k) => exes?.[k]);
    if (key && exes) out.push({ name: providerLabel[id] ?? id, path: exes[key] });
  }
  return out;
}

export function FindingsCard({ rec }: { rec: OnboardingRecord }) {
  useLocale();
  const info = rec.inspection;
  const agents = foundAgents(info?.executables);
  const installs = rec.installations ?? [];
  return (
    <section className="ob-card">
      <b>{agentT("检查到的情况", "Findings")}</b>
      <dl className="kv">
        <dt>{agentT("系统", "System")}</dt>
        <dd>{info ? info.platform + ' ' + info.architecture + (info.libc ? ' · ' + info.libc : '') : '—'}</dd>
        <dt>{agentT("实际运行账号", "Effective account")}</dt>
        <dd className="mono">{info?.execution_user ?? '—'}{rec.execution_user_setup ? agentT('（准备时创建）', ' (created during setup)') : ''}</dd>
        <dt>Node</dt>
        <dd>{rec.node_version ? <span className="mono">{rec.node_version}</span> : agentT("没有可用的 Node（需要 18 以上）", "No usable Node found (18 or later required)")}</dd>
        <dt>{agentT("Agent 程序", "Agent program")}</dt>
        <dd>
          {agents.length ? (
            <span className="stack tight" style={{ gap: 2 }}>
              {agents.map((a) => (
                <span key={a.name}>
                  {a.name} <span className="mono muted">{a.path}</span>
                </span>
              ))}
            </span>
          ) : (
            agentT("没有在常见位置发现 Claude Code / Codex / DeepseekHarness（不影响登记）", "No Agent found in common locations (registration is still possible)")
          )}
        </dd>
        <dt>{agentT("已检查的位置", "Locations checked")}</dt>
        <dd>
          {(rec.searched_directories ?? []).length}{agentT("个", "items")}<span className="muted">{installs.some(item => item.status === 'runtime_base') ? agentT(' · 已找到现有 CNS', ' · Existing CNS found') : agentT(" · 未在这些目录中发现", " · Not found in these locations")}</span>
        </dd>
      </dl>
      {installs.length ? (
        <ul className="ob-installs">
          {installs.map((item) => {
            const [text, tone, help] = installationStatus[item.status] ?? [item.status, 'unknown' as Tone, ''];
            return (
              <li key={item.directory}>
                <span className="mono ob-grow">{item.directory}</span>
                <Pill tone={tone} title={help}>
                  {text}
                </Pill>
              </li>
            );
          })}
        </ul>
      ) : null}
      {(rec.searched_directories ?? []).length ? (
        <details className="ob-tech">
          <summary>{agentT("查看检查过的目录", "View checked directories")}</summary>
          <ul className="ob-list mono">
            {(rec.searched_directories ?? []).map((d) => (
              <li key={d}>{d}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}

export function PlanStage({ rec, setupAvailable }: { rec: OnboardingRecord; setupAvailable: boolean | null }) {
  useLocale();
  const plan = rec.plan!;
  const cfg = rec.configuration;
  const updateRuntime = plan.action === 'update_runtime';
  const repair = plan.action === 'repair_side_by_side';
  const incomplete = repair && rec.installations?.some(installation => installation.status === 'incomplete');
  const nodeBlocked = plan.requires_node && !plan.can_install_node;
  const why = rec.remote_platform === 'windows' && plan.node_install_reason === 'UNSUPPORTED_PLATFORM'
    ? agentT('Windows 节点目前需要预先安装 Node.js。', 'Windows nodes currently require Node.js to be installed beforehand.')
    : reasonInfo(plan.node_install_reason).text;
  const agents = foundAgents(rec.inspection?.executables);
  return (
    <div className="ob-stack">
      {rec.reason === 'NODE_DOWNLOAD_FAILED' ? (
        <Notice tone="wait" title={agentT("官方 Node 下载没有成功", "Official Node download failed")}>{agentT("服务器还没有被改动。网络恢复后可以按原计划重试，不需要重新检测。", "The server is unchanged. Retry the same plan when the network recovers.")}</Notice>
      ) : null}
      <div className="ob-lead">
        <h3>{updateRuntime ? agentT('已找到现有 CNS', 'Existing CNS found') : incomplete ? agentT('上次安装未完成', 'Previous setup was incomplete') : repair ? agentT('准备兼容的运行组件', 'Prepare compatible runtime components') : agentT("这台服务器还没有可用的 Crossnode 环境", "No usable Crossnode environment on this server")}</h3>
        <p>
          {updateRuntime ? agentT('检查并更新所需的 CNS 组件，保留当前安装位置、会话目录与现有 Node。', 'Check and update required CNS components, retaining the installation location, session directories and existing Node.') : repair
            ? plan.requires_node
              ? agentT('将在新目录中完成安装，原目录保留。', 'Complete setup in a new directory and retain the original.')
              : agentT('现有 Node 已验证，可复用；将在新目录中补齐运行组件。', 'Existing Node is verified and reusable. Required components will be prepared in a new directory.')
            : agentT("在已检查的位置里没有发现它。软件可以替你准备好，你不需要登录服务器敲任何命令。", "Not found in checked locations. Crossnode can set it up without manual server commands.")}
        </p>
      </div>
      <FindingsCard rec={rec} />
      {setupAvailable === false ? (
        <Notice tone="wait" title={agentT("当前后端不支持自动初始化", "This backend does not support automatic setup")}>{agentT("运行中的后端没有开启 node_auto_environment_setup。检测结果仍然有效，但不能在这里完成初始化；可改用「高级登记」手动填写已有的环境。", "Automatic environment setup is disabled. Detection remains valid; use advanced registration for an existing environment.")}</Notice>
      ) : setupAvailable === null ? (
        <Notice tone="wait" title={agentT("后端没有声明自动初始化能力", "Backend does not advertise automatic setup")}>{agentT("运行中的后端可能是旧版，需要重新加载后才支持。检测结果仍然有效。", "The backend may need restarting after an update. Detection results remain valid.")}</Notice>
      ) : null}
      {nodeBlocked ? (
        <Notice tone="bad" title={agentT("这台服务器暂时不能自动安装 Node", "Cannot automatically install Node on this server")}>
          {why}{agentT("在服务器具备 Node 18 或更新版本之后，回到这里重新检测即可。", "Install Node 18 or later on the server, then detect again.")}</Notice>
      ) : (
        <section className="ob-card" data-tone="plan">
          <b>{agentT("确认后，软件会在这台服务器上做这些事", "After confirmation, the following changes will be made")}</b>
          <ol className="ob-todo">
            {plan.remote_changes.map((change) => (
              <li key={change}>{remoteChangeLabel[change] ?? change}</li>
            ))}
          </ol>
          <dl className="kv">
            <dt>{updateRuntime ? agentT('CNS 运行目录', 'CNS runtime directory') : agentT("新的运行目录", "New runtime directory")}</dt>
            <dd className="mono">{plan.directory}</dd>
            <dt>Node</dt>
            <dd>{plan.requires_node ? agentT("没有可用的 Node，将使用上面安装的私有 Node 24", "No usable Node; use the private Node 24 installed above") : agentT('现有 Node 已验证，可复用 ', 'Existing Node verified and reusable: ') + (rec.node_version ?? '')}</dd>
          </dl>
        </section>
      )}
      <section className="ob-card" data-quiet="1">
        <b>{agentT("完成后会登记为", "Will register as")}</b>
        <dl className="kv">
          <dt>{agentT("名称", "Name")}</dt>
          <dd>{rec.name}</dd>
          <dt>{agentT("地址", "Address")}</dt>
          <dd className="mono">
            {rec.username}@{rec.host}:{rec.port}
            {rec.execution_user !== rec.username ? agentT(" · 以 ", "· As") + rec.execution_user + agentT(" 运行", "Run") : ''}
          </dd>
          <dt>{agentT("运行目录", "Working directory")}</dt>
          <dd className="mono">
            {cfg?.remote_root ?? plan.directory} <span className="muted">{updateRuntime ? agentT('（保留现有目录）', '(retain existing directory)') : agentT("（待建立）", "(pending)")}</span>
          </dd>
          <dt>Agent</dt>
          <dd>
            {agents.length ? agents.map((a) => a.name).join('、') + agentT(" 的程序路径会一并带入", " program paths will be included") : agentT("没有发现 Agent 程序；节点照样登记，模型功能显示未就绪", "No Agent found; node can still register with model features marked not ready")}
          </dd>
        </dl>
        {rec.existing_node_ids.length ? <p className="ob-fine">{agentT("本机已登记过这台服务器（", "This server is already registered (")}{rec.existing_node_ids.join('、')}{agentT("），完成后会复用原节点，不会重复登记。", "); setup reuses the existing node without duplication.")}</p> : null}
      </section>
      <section className="ob-never">
        <b>{agentT("不会做的事", "What will not change")}</b>
        <ul>
          {NEVER_DOES.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </section>
    </div>
  );
}

export function PreparingStage({ rec, since }: { rec: OnboardingRecord; since: number | null }) {
  useLocale();
  const seconds = useElapsed(since);
  const plan = rec.plan;
  const updateRuntime = plan?.action === 'update_runtime';
  const needsNode = plan?.requires_node === true;
  // Package metadata/checksum is known before transfer; only a runtime probe proves installation.
  const nodeDone = !needsNode || Boolean(rec.node_version);
  const dirDone = updateRuntime || Boolean(rec.created_directory) && rec.progress?.phase !== 'preparing_directory';
  const items: TrailItem[] = [{
    label: updateRuntime ? agentT('复用现有 CNS 运行目录与 Node', 'Reuse the existing CNS runtime directory and Node') : agentT("创建独立运行目录", "Create isolated runtime directory"),
    state: dirDone ? 'done' : 'now',
    note: updateRuntime ? plan.directory : rec.created_directory ?? agentT("尚未改动服务器", "Server unchanged"),
  }];
  if (needsNode)
    items.push({
      label: agentT("准备 Node 24 运行时", "Prepare the Node 24 runtime"),
      state: nodeDone ? 'done' : dirDone ? 'now' : 'next',
      note: nodeDone ? rec.node_version + agentT(" · 运行验证通过", " · Runtime verified") : agentT("获取官方安装包，安装后验证能否运行", "Get the official package, install it, and verify it runs"),
    });
  items.push({
    label: updateRuntime ? agentT('检查并更新 CNS 组件', 'Check and update CNS components') : agentT("上传组件并逐个校验、检查运行时", "Upload and verify components, then check runtime"),
    state: dirDone && nodeDone ? 'now' : 'next',
    note: agentT("完成后自动登记并连接，不需要你再点一次", "Register and connect automatically when done"),
  });
  return (
    <div className="ob-stack" aria-live="polite">
      <Trail label={updateRuntime ? agentT('CNS 组件准备进度', 'CNS component preparation progress') : agentT("初始化进度", "Initialization progress")} items={items} />
      <OnboardingTransfer rec={rec} />
      <p className="ob-fine">{agentT("已用时", "Elapsed")}{elapsedText(seconds)}{updateRuntime ? agentT('。收起窗口后会继续检查并更新 CNS 组件。', '. CNS component checks and updates continue when this window is hidden.') : agentT("。收起窗口后会继续初始化。", ". Setup continues when this window is hidden.")}</p>
      {rec.remote_changes_started ? (
        <Notice tone="wait" title={agentT("正在写入服务器", "Updating server")}>{updateRuntime ? agentT('取消后会保留已有安装和会话目录。', 'Cancelling keeps existing installation and session directories.') : agentT("取消后会保留已创建的目录。", "Cancelling keeps created directories.")}</Notice>
      ) : null}
    </div>
  );
}

function OnboardingTransfer({ rec }: { rec: OnboardingRecord }) {
  const progress = rec.progress;
  const quiet = useElapsed(progress ? Date.parse(progress.last_progress_at) : null);
  if (!progress) return null;
  const labels: Record<string, string> = {
    metadata: agentT('读取 Node 版本信息', 'Reading Node release information'),
    remote_metadata: agentT('从服务器读取 Node 版本信息', 'Reading Node release information from the server'),
    cached_metadata: agentT('使用已校验的版本信息', 'Using verified release information'),
    cache_hit: agentT('复用已校验的 Node 缓存', 'Reusing the verified Node cache'),
    local_fallback: agentT('改由本机缓存中转', 'Switching to the local cache fallback'),
    remote_downloading: agentT('服务器正在下载 Node 24', 'Downloading Node 24 on the server'),
    remote_verifying: agentT('服务器正在校验安装包', 'Verifying the archive on the server'),
    remote_extracting: agentT('服务器正在解压并验证 Node', 'Extracting and verifying Node on the server'),
    downloading: agentT('下载 Node 24', 'Downloading Node 24'),
    verifying_archive: agentT('校验下载文件', 'Verifying the download'),
    extracting: agentT('解压 Node 运行时', 'Extracting the Node runtime'),
    preparing_directory: agentT('创建运行目录', 'Creating the runtime directory'),
    uploading: agentT('上传到服务器', 'Uploading to the server'),
    verifying_upload: agentT('校验服务器文件', 'Verifying server files'),
    checking_runtime: agentT('检查运行时', 'Checking the runtime'),
    complete: rec.plan?.action === 'update_runtime' ? agentT('CNS 组件已就绪', 'CNS components ready') : agentT('初始化完成', 'Setup complete'),
  };
  const transferred = progress.transferred_bytes;
  const total = progress.total_bytes;
  const determinate = typeof transferred === 'number' && typeof total === 'number' && total > 0;
  const percent = determinate ? Math.min(100, Math.floor(transferred / total * 100)) : null;
  const transfer = ['downloading', 'uploading', 'verifying_upload'].includes(progress.phase);
  return <section className="ob-transfer" aria-label={agentT('当前步骤进展', 'Current step progress')}>
    <div className="ob-transfer-head"><strong>{labels[progress.phase] ?? agentT('正在处理', 'Processing')}</strong>
      <span>{percent !== null ? percent + '%' : agentT('进行中', 'In progress')}</span></div>
    {progress.filename && <div className="ob-transfer-file mono" title={progress.filename}>{progress.filename}</div>}
    <progress aria-label={labels[progress.phase] ?? agentT('当前步骤', 'Current step')} max={100} value={percent ?? undefined} />
    <div className="ob-transfer-meta">
      <span>{typeof transferred === 'number' ? bytes(transferred) + (typeof total === 'number' && total > 0 ? ' / ' + bytes(total) : agentT(' · 总大小未知', ' · Total size unknown')) : agentT('等待处理结果', 'Waiting for the result')}
        {transfer && quiet < 5 && progress.bytes_per_second ? ' · ' + bytes(progress.bytes_per_second) + '/s' : ''}</span>
      {typeof progress.files_total === 'number' && <span>{agentT('已校验', 'Verified')} {progress.files_done ?? 0} / {progress.files_total}</span>}
    </div>
    <p className="ob-fine" role={quiet >= 20 ? 'status' : undefined}>{quiet >= 20
      ? agentT('已有 ', 'No new progress for ') + elapsedText(quiet) + agentT('没有新进展，仍在等待响应。', '; still waiting for a response.')
      : agentT('最近进展：', 'Last progress: ') + elapsedText(quiet) + agentT('前', ' ago')}</p>
  </section>;
}

/* ---------- registration ---------- */

export function FinishingStage({ reuse, updateRuntime = false }: { reuse: boolean; updateRuntime?: boolean }) {
  useLocale();
  return (
    <div className="ob-stack" aria-live="polite">
      <Trail
        label={agentT("登记进度", "Registration progress")}
        items={[
          { label: updateRuntime ? agentT('现有 CNS 组件已就绪，原目录已保留', 'Existing CNS components ready; original directory retained') : reuse ? agentT("发现兼容的安装，直接复用", "Compatible installation found; reusing") : agentT("环境已通过检查", "Environment verified"), state: 'done' },
          { label: agentT("登记节点并接管这条已验证的连接", "Register node and reuse the verified connection"), state: 'now', note: agentT("不会再让你输入同一个密码", "No need to enter the same password again") },
        ]}
      />
    </div>
  );
}

export function DiffStage({ node, rows, busyConnected }: { node: NodeRecord; rows: DiffRow[]; busyConnected: boolean }) {
  useLocale();
  return (
    <div className="ob-stack">
      <Notice tone="wait" title={agentT("本机已登记过这台服务器：", "This server is already registered: ") + node.name}>{agentT("软件会沿用原节点", "Reuse the existing node")}<span className="mono">{node.id}</span>{agentT("，不会重复登记。检测到的配置与已登记的不同，更新前需要你确认；这次更新基于修订", " without duplication. Configuration changes require confirmation; this update is based on revision")}<span className="mono">r{node.revision}</span>{agentT("，如果期间被别人改过会被拒绝。", "; concurrent changes will reject this update.")}</Notice>
      {rows.length ? (
        <table className="ob-diff">
          <thead>
            <tr>
              <th>{agentT("项目", "Project")}</th>
              <th>{agentT("现在登记的", "Currently registered")}</th>
              <th>{agentT("将改为", "Will become")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key}>
                <th scope="row">{row.label}</th>
                <td className="mono">{row.before || '—'}</td>
                <td className="mono" data-after="1">
                  {row.after || '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="ob-fine">{agentT("没有读到字段差异，但后端要求确认更新；确认后会按修订提交。", "No field differences available, but the backend requires confirmation before a revision-checked update.")}</p>
      )}
      {rows.some((r) => r.key === 'host_key_sha256') ? (
        <Notice tone="bad" title={agentT("服务器身份会被换掉", "Server identity will be replaced")}>{agentT("前面你已经确认过身份变化。更新后，本机为这个节点保存的认证将不再复用，需要重新验证。", "Identity change confirmed. Saved credentials require verification again after updating.")}</Notice>
      ) : null}
      {busyConnected ? (
        <Notice tone="wait" title={agentT("这个节点正处于连接中", "This node is connecting")}>{agentT("除名称外，连接配置只能在节点断开且没有活动会话时修改。可以先收起窗口去「节点」页断开它，再回来继续（接入会话最长保留 15 分钟）。", "Disconnect the node and end active sessions before changing connection settings. Hide this window, disconnect in Nodes, then return within 15 minutes.")}</Notice>
      ) : null}
    </div>
  );
}

export function NodePicker({ nodes, value, onChange }: { nodes: NodeRecord[]; value: string | null; onChange: (id: string) => void }) {
  useLocale();
  return (
    <div className="ob-stack">
      <Notice tone="wait" title={agentT("本机有多个相同的节点", "Multiple matching nodes")}>{agentT("同一个地址、账号和执行用户登记了不止一次。请选择要复用的那一个，软件不会替你猜。", "Multiple nodes share this address and users. Choose which to reuse.")}</Notice>
      <div className="ob-pick" role="radiogroup" aria-label={agentT("选择要复用的节点", "Choose a node to reuse")}>
        {nodes.map((node) => (
          <label key={node.id} className="check" data-on={value === node.id ? '1' : '0'}>
            <input type="radio" name="ob-node" checked={value === node.id} onChange={() => onChange(node.id)} />
            <span>
              <b>{node.name}</b>
              <span className="mono muted">
                {node.id} · r{node.revision} · {node.connected ? agentT("已连接", "Connected") : agentT("未连接", "Disconnected")}
              </span>
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}

/* ---------- done: four independent judgements ---------- */

export interface NodeInfo {
  state: 'loading' | 'ready' | 'error';
  node?: NodeRecord;
  error?: ApiError;
}

interface Gate {
  key: string;
  title: string;
  state: 'yes' | 'na' | 'none' | 'no';
  text: ReactNode;
  sub?: ReactNode;
}

export function gatesFor(rec: OnboardingRecord, info: NodeInfo): Gate[] {
  const cfg = rec.configuration;
  const agents = foundAgents(rec.inspection?.executables);
  const reuse = rec.plan?.action === 'reuse';
  const ssh: Gate =
    info.state === 'ready' && info.node
      ? info.node.connected
        ? { key: 'ssh', title: agentT("SSH 已连接", "SSH connected"), state: 'yes', text: agentT("已连接", "Connected"), sub: rec.username + '@' + rec.host + ':' + rec.port + agentT(" · 已固定服务器身份", "· Server identity pinned") }
        : { key: 'ssh', title: agentT("SSH 已连接", "SSH connected"), state: 'na', text: agentT("已登记，当前未连接", "Registered; currently disconnected"), sub: agentT("到「节点」页点「连接」即可", "Click Connect in Nodes") }
      : info.state === 'error'
        ? { key: 'ssh', title: agentT("SSH 已连接", "SSH connected"), state: 'none', text: agentT("没能读到连接状态", "Could not read connection status"), sub: agentT("登记已完成；连接状态请在「节点」页确认", "Registration complete; check connection status in Nodes") }
        : { key: 'ssh', title: agentT("SSH 已连接", "SSH connected"), state: 'none', text: agentT("读取中…", "Loading…") };
  return [
    ssh,
    {
      key: 'env',
      title: agentT("Crossnode 环境已就绪", "Crossnode environment ready"),
      state: 'yes',
      text: rec.plan?.action === 'update_runtime' ? agentT('CNS 组件已就绪，保留了现有安装与会话目录', 'CNS components ready; existing installation and session directories retained') : reuse ? agentT("复用了兼容的安装", "Reused a compatible installation") : agentT("已初始化并通过运行检查", "Initialized and runtime verified"),
      sub: cfg?.remote_root ?? rec.plan?.directory,
    },
    agents.length
      ? {
          key: 'agent',
          title: agentT("Agent 已发现", "Agent found"),
          state: 'yes',
          text: agents.map((a) => a.name).join('、'),
          sub: agentT("已检测到可执行文件", "Executable detected"),
        }
      : {
          key: 'agent',
          title: agentT("Agent 已发现", "Agent found"),
          state: 'na',
          text: agentT("没有发现 Agent 程序", "No Agent program found"),
          sub: agentT("不影响登记。装好 Agent 后，到「节点」编辑它的路径，或重新检测一次", "Registration is unaffected. After installing an Agent, edit its path in Nodes or detect again."),
        },
    {
      key: 'model',
      title: agentT("模型调用已验证", "Model call verified"),
      state: 'none',
      text: agentT("尚未验证", "Not verified"),
      sub: agentT("可在「成员档案」中通过草稿测试验证账号与 API", "Verify account and API access via a draft test in Agent profiles"),
    },
  ];
}

export function Gates({ gates }: { gates: Gate[] }) {
  useLocale();
  return (
    <ol className="ob-gates" aria-label={agentT("接入结果：四项各自独立的判断", "Setup result: four independent checks")}>
      {gates.map((gate) => (
        <li key={gate.key} data-state={gate.state}>
          <span className="ob-hole" aria-hidden="true">
            {gate.state === 'yes' ? <Icon name="check" size={13} /> : null}
          </span>
          <b>{gate.title}</b>
          <span className="ob-gate-v">{gate.text}</span>
          {gate.sub ? <span className="ob-gate-s">{gate.sub}</span> : null}
        </li>
      ))}
    </ol>
  );
}

export function DoneStage({
  rec,
  info,
  remembered,
  usedSaved,
}: {
  rec: OnboardingRecord;
  info: NodeInfo;
  remembered: boolean;
  usedSaved: boolean;
}) {
  useLocale();
  const save = rec.credential_save;
  return (
    <div className="ob-stack">
      <p className="ob-fine">
        {rec.already_registered ? agentT("复用了原节点 ", "Reused the existing node") : agentT("新登记的节点 ", "Newly registered node")}
        <span className="mono">{rec.node_id}</span>
        {rec.already_registered ? agentT("，没有重复登记。", " without duplicate registration.") : '。'}
      </p>
      <Gates gates={gatesFor(rec, info)} />
      {save?.saved ? (
        <Notice tone="accepted" icon="key" title={agentT("认证已加密保存在这台电脑", "Credentials encrypted on this computer")}>{agentT("已通过当前用户的 Windows DPAPI 加密保存，下次连接无需重复输入。", "Encrypted locally with Windows DPAPI for the current user; no re-entry needed next time.")}</Notice>
      ) : save ? (
        <Notice tone="wait" icon="key" title={agentT("已登记并连接，但认证没有保存", "Registered and connected; credentials not saved")}>
          {credentialReason[save.reason ?? ''] ?? save.reason ?? agentT("原因未知", "Unknown reason")}{agentT("。这不影响当前连接；下次连接需要重新输入。", ". Current connection is unaffected; enter credentials next time.")}</Notice>
      ) : usedSaved ? (
        <Notice tone="muted" icon="key" title={agentT("使用了这台电脑上已保存的认证", "Used saved credentials on this computer")}>{agentT("没有让你重新输入密码；它仍保存在本机。", "No password re-entry needed; credentials remain saved locally.")}</Notice>
      ) : remembered ? null : (
        <Notice tone="muted" icon="key" title={agentT("认证只用于这一次", "Credentials used once only")}>{agentT("你没有选择保存，这次的密码已从内存释放。下次连接需要重新输入。", "Saving was not selected. Password released from memory; enter it again next time.")}</Notice>
      )}
      <TechDetails rec={rec} />
    </div>
  );
}

/* ---------- ending without registration ---------- */

export function EndStage({ rec }: { rec: OnboardingRecord }) {
  useLocale();
  const info = reasonInfo(rec.reason);
  const kindTitle: Record<string, string> = {
    ssh: agentT("没能登录或连上服务器", "Could not sign in or connect"),
    platform: agentT("这台服务器暂不支持自动初始化", "Automatic setup unsupported on this server"),
    setup: agentT("初始化没有完成", "Initialization incomplete"),
    session: agentT("这次接入被中断了", "Setup interrupted"),
    other: agentT("接入没有完成", "Setup incomplete"),
    scope: agentT("被范围限制拒绝", "Denied by scope restriction"),
  };
  if (rec.state === 'unknown')
    return (
      <div className="ob-stack">
        <Notice tone="unknown" title={agentT("结果未确认", "Outcome unconfirmed")}>
          {info.text}
        </Notice>
        {rec.created_directory ? (
          <div className="ob-card">
            <b>{agentT("已创建的目录", "Created directory")}</b>
            <p className="mono">{rec.created_directory}</p>
            <p className="muted">{agentT("目录已保留。点击「重新检查」可在安装完整时直接复用。", "Directory kept. Click Check again to reuse it if installation completed.")}</p>
          </div>
        ) : (
          <div className="ob-card">
            <p className="muted">{agentT("点击「重新检查」可检测并复用已完成的安装。", "Click Check again to detect and reuse a completed installation.")}</p>
          </div>
        )}
        <ReasonLine code={info.code} />
        <TechDetails rec={rec} />
      </div>
    );
  if (rec.state === 'cancelled')
    return (
      <div className="ob-stack">
        <Notice tone="muted" title={agentT("已取消，服务器没有被改动", "Cancelled; server unchanged")}>
          {info.text}
        </Notice>
        <ReasonLine code={info.code} />
        <TechDetails rec={rec} />
      </div>
    );
  return (
    <div className="ob-stack">
      <Notice tone={info.kind === 'platform' ? 'wait' : 'bad'} title={kindTitle[info.kind]}>
        {info.text}
      </Notice>
      <p className="ob-fine">{rec.remote_changes_started ? agentT("服务器已经被改动过。", "Server was changed.") : agentT("服务器没有被改动。", "Server unchanged.")}</p>
      <ReasonLine code={info.code} />
      <TechDetails rec={rec} />
    </div>
  );
}

function ReasonLine({ code }: { code: string }) {
  useLocale();
  return (
    <p className="ob-fine">{agentT("原因码", "Reason code")}<span className="mono">{code}</span>
    </p>
  );
}
