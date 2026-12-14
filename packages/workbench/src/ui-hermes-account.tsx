import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { claudeAccountSnapshots } from './lib-claude-account-cache.ts';
import { t as tr, useLocale } from './lib-i18n.ts';
import { Icon } from './ui-icons.tsx';
import { HERMES_MARK } from './ui-provider-mark.tsx';
import './styles-hermes-account.css';

/** The fields the Hermes card reads from `agent_profiles.account` (source `hermes_acp`). Typed locally so the card
 *  keeps compiling cleanly alongside evolving account union fields. */
interface HermesAccountData {
  source?: string;
  status?: string;
  reason?: string | null;
  message?: string | null;
  stale?: boolean;
  email?: string | null;
  subscription?: string | null;
  plan?: string | null;
  user_name?: string | null;
  auth_method?: string | null;
}

function isHermesSource(source: string | undefined): boolean {
  return typeof source === 'string' && source.startsWith('hermes');
}

function formatProviderBadge(raw: string | null | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  const cleaned = value.replace(/^custom:/i, '').trim();
  if (!cleaned || cleaned.toLowerCase() === 'configured') return 'ACP';
  return cleaned
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => (part.length <= 3 ? part.toUpperCase() : part[0]!.toUpperCase() + part.slice(1)))
    .join(' ');
}

/**
 * The Hermes Agent CLI ACP status on this conversation's execution node, in the shared 400 × 42 account slot.
 * Warm Hellenic gold / amber-bronze palette with a golden emblem token that doubles as the refresh control.
 */
export function HermesAccount({
  profileId,
  nodeId = 'local',
}: {
  profileId: string;
  nodeId?: string;
}) {
  useLocale();
  const isLocal = nodeId === 'local';
  const surface = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const update = () => {
      if (surface.current) surface.current.dataset.visible = String(!document.hidden);
    };
    update();
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);

  const subscribe = useCallback(
    (listener: () => void) => claudeAccountSnapshots.subscribe(profileId, listener),
    [profileId],
  );
  const snapshot = useCallback(() => claudeAccountSnapshots.snapshot(profileId), [profileId]);
  const account = useSyncExternalStore(subscribe, snapshot, snapshot);

  useEffect(() => {
    const cached = claudeAccountSnapshots.snapshot(profileId).data as HermesAccountData | undefined;
    if (cached?.source && !isHermesSource(cached.source)) void claudeAccountSnapshots.read(profileId);
  }, [profileId]);

  const httpStatus =
    account.error && typeof account.error === 'object' && 'httpStatus' in account.error
      ? account.error.httpStatus
      : null;
  const denied = httpStatus === 401 || httpStatus === 403;
  const raw = !denied ? (account.data as HermesAccountData | undefined) : undefined;
  const data = raw && isHermesSource(raw.source) ? raw : undefined;
  const stale = !!account.error || !!data?.stale;
  const unauthenticated = data?.status === 'unauthenticated';
  const networkDown = data?.reason === 'NETWORK_UNREACHABLE';
  const missingCli = data?.reason === 'EXECUTABLE_NOT_FOUND';
  const unsupported = data?.status === 'unsupported';
  const signedIn = data?.status === 'available' && !unauthenticated;
  const providerBadge =
    unauthenticated || unsupported
      ? null
      : formatProviderBadge(data?.subscription ?? data?.plan ?? data?.auth_method);

  const headline = unauthenticated
    ? tr('Hermes 未配置模型认证', 'Hermes not configured')
    : missingCli
      ? tr('未找到 hermes 命令', 'Hermes CLI not found')
      : networkDown
        ? tr('无法连接 Hermes 模型服务', 'Cannot reach Hermes provider')
        : unsupported
          ? tr('暂不支持状态读取', 'Account lookup unsupported')
          : data?.email
            ? data.email
            : data?.user_name
              ? data.user_name
              : signedIn
                ? tr('Hermes Agent 已就绪', 'Hermes Agent ready')
                : account.loading && !data
                  ? tr('正在读取 Hermes 状态', 'Reading Hermes status')
                  : data?.reason === 'ACCOUNT_NOT_CHECKED'
                    ? tr('等待后台检测状态', 'Waiting for status check')
                    : tr('Hermes 状态暂不可用', 'Hermes status unavailable');

  const where = isLocal ? tr('本机', 'Local') : tr('远端节点', 'Remote');
  const note = unauthenticated
    ? isLocal
      ? tr('终端运行 hermes setup 或 hermes model 后刷新', 'Run hermes setup or hermes model, then refresh')
      : tr('在远端运行 hermes setup 后刷新', 'Run hermes setup on the remote host')
    : missingCli
      ? tr('请检查 hermes 可执行文件路径', 'Check the hermes executable path')
      : networkDown
        ? tr('请检查代理或模型服务连接', 'Check proxy or model provider connectivity')
        : stale
          ? signedIn || providerBadge
            ? tr('未能更新 · 上次读取', 'Update unavailable · last reading')
            : tr('未能读取 Hermes 状态', 'Hermes lookup unavailable')
          : [where, 'Hermes ACP', providerBadge && providerBadge !== 'ACP' ? providerBadge : null]
              .filter(Boolean)
              .join(' · ');

  const loading = account.loading;
  const state =
    unauthenticated || networkDown || missingCli || unsupported
      ? 'grounded'
      : loading
        ? 'loading'
        : stale
          ? 'stale'
          : signedIn
            ? 'available'
            : 'idle';

  const plateLabel = providerBadge
    ? tr(`Hermes Agent · ${providerBadge}`, `Hermes Agent · ${providerBadge}`)
    : undefined;

  return (
    <div
      ref={surface}
      className="hm-account"
      data-provider="hermes"
      data-state={state}
      data-unauthenticated={unauthenticated}
      aria-label={
        isLocal
          ? tr('本机 Hermes Agent 状态', 'Local Hermes Agent status')
          : tr('远端 Hermes Agent 状态', 'Remote Hermes Agent status')
      }
    >
      <div className="hm-card" data-badge={unauthenticated || !!providerBadge}>
        <button
          type="button"
          className="hm-token"
          disabled={loading}
          aria-busy={loading}
          aria-label={tr('刷新 Hermes Agent 状态', 'Refresh Hermes Agent status')}
          onClick={() => {
            void claudeAccountSnapshots.read(profileId, true);
          }}
        >
          <svg className="hm-token-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d={HERMES_MARK} />
          </svg>
          <svg className="hm-token-orbit" viewBox="0 0 30 30" aria-hidden="true" focusable="false">
            <circle cx="15" cy="15" r="12" pathLength={100} transform="rotate(-90 15 15)" />
          </svg>
          <span className="hm-token-refresh" aria-hidden="true">
            <Icon name="refresh" size={14} />
          </span>
        </button>
        <div className="hm-copy">
          <span className="hm-headline" title={headline}>{headline}</span>
          <span className="hm-note" title={note}>
            <svg className="hm-glyph" viewBox="0 0 10 10" aria-hidden="true" focusable="false">
              <path d="M5 1.4V8.6M1.6 3.5L5 5.2L8.4 3.5" />
            </svg>
            <span className="hm-note-text">{note}</span>
          </span>
        </div>
        {unauthenticated ? (
          <span className="hm-signedout">{tr('未配置', 'Not set')}</span>
        ) : providerBadge ? (
          <span
            className="hm-plate"
            role="img"
            aria-label={plateLabel}
            title={plateLabel}
          >
            <span className="hm-plan">
              <span className="hm-plan-brand">Hermes</span>
              <b className="hm-plan-tier">{providerBadge}</b>
            </span>
          </span>
        ) : null}
      </div>
    </div>
  );
}
