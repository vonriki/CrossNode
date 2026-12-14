import { useEffect, useMemo, useState } from 'react';
import { t as agentT, useLocale } from './lib-i18n.ts';
import { mutate, read, type Data } from './lib-api.ts';
import { bytes } from './lib-format.ts';
import { providerLabel } from './lib-labels.ts';
import { Button, Dialog, Empty, ErrorNote, Loading, Notice, Pill, useAction } from './ui-kit.tsx';
import { Icon } from './ui-icons.tsx';
import { ProviderMark } from './ui-provider-mark.tsx';
import './styles-extensions.css';

export const AGENT_PROVIDERS = ['claude', 'codex', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok', 'hermes'] as const;
export type AgentProviderId = (typeof AGENT_PROVIDERS)[number];

type ExtensionRecord = Data<'extensions.list'>[number];
type BindingRecord = Data<'extension_bindings.list'>[number];
type DiscoveryData = Data<'extensions.discover_local'>;
type DiscoveredSkill = DiscoveryData['skills'][number];
type DiscoveredMcp = DiscoveryData['mcps'][number];
type ImportResult = Data<'extensions.import_local'>;

/**
 * Compute which Agent providers currently have this extension enabled according to
 * active global + provider-scoped bindings (matching ExtensionRegistry.resolve rules).
 */
export function effectiveProvidersForExtension(
  ext: ExtensionRecord,
  bindings: readonly BindingRecord[],
): Set<AgentProviderId> {
  const result = new Set<AgentProviderId>();
  const def = ext.definition;
  if (!def.enabled || ext.archived_at) return result;
  const activeBindings = bindings.filter((b) => !b.archived_at && b.definition.enabled);

  for (const provider of AGENT_PROVIDERS) {
    if (
      def.kind === 'skill' &&
      !(def.metadata.providers as readonly string[] | undefined)?.includes(provider)
    ) {
      continue;
    }
    const matching = activeBindings.filter(
      (b) =>
        b.definition.scope.type === 'global' ||
        (b.definition.scope.type === 'provider' && b.definition.scope.target_id === provider),
    );
    const allowed = matching.some((b) => b.definition.allow.includes(def.id));
    const denied = matching.some((b) => b.definition.deny.includes(def.id));
    if (allowed && !denied) result.add(provider);
  }
  return result;
}

export function AgentProviderPicker({
  value,
  onChange,
  title,
  hint,
}: {
  value: AgentProviderId[];
  onChange: (next: AgentProviderId[]) => void;
  title?: string;
  hint?: string;
}) {
  useLocale();
  const selected = new Set(value);
  const toggle = (provider: AgentProviderId) => {
    const next = new Set(selected);
    if (next.has(provider)) next.delete(provider);
    else next.add(provider);
    onChange(AGENT_PROVIDERS.filter((p) => next.has(p)));
  };

  return (
    <div className="ext-agent-picker">
      <div className="ext-agent-picker-title">
        <span>{title ?? agentT('导入后在这些 Agent 里启用', 'Enable in these Agents after import')}</span>
        {hint ? <span className="ext-agent-picker-hint">{hint}</span> : null}
      </div>
      <div className="ext-agent-picker-grid">
        {AGENT_PROVIDERS.map((provider) => {
          const checked = selected.has(provider);
          return (
            <label
              key={provider}
              className="ext-agent-picker-item"
              data-checked={checked ? '1' : '0'}
            >
              <input
                type="checkbox"
                className="ext-agent-checkbox"
                checked={checked}
                onChange={() => toggle(provider)}
              />
              <ProviderMark provider={provider} size={16} />
              <span>{providerLabel[provider] ?? provider}</span>
            </label>
          );
        })}
      </div>
    </div>
  );
}

type ImportMode = 'skill' | 'mcp' | 'json';

export function LocalExtensionImportDialog({
  initialMode = 'skill',
  projectId,
  initialDiscovery,
  onClose,
  onImported,
}: {
  initialMode?: ImportMode;
  projectId?: string;
  initialDiscovery?: DiscoveryData | null;
  onClose: () => void;
  onImported: () => void;
}) {
  useLocale();
  const [mode, setMode] = useState<ImportMode>(initialMode);
  const [discovery, setDiscovery] = useState<DiscoveryData | null>(initialDiscovery ?? null);
  const [loading, setLoading] = useState(!initialDiscovery);
  const [scanError, setScanError] = useState<unknown>(null);

  const [query, setQuery] = useState('');
  const [selectedSkills, setSelectedSkills] = useState<Set<string>>(() => {
    const avail = (initialDiscovery?.skills ?? []).filter((s) => s.status === 'available');
    return new Set(avail.map((s) => s.source_path));
  });
  const [selectedMcps, setSelectedMcps] = useState<Set<string>>(() => {
    const avail = (initialDiscovery?.mcps ?? []).filter((m) => m.status === 'available');
    return new Set(avail.map((m) => m.suggested_id));
  });
  const [rawJson, setRawJson] = useState('');
  const [jsonItems, setJsonItems] = useState<DiscoveredMcp[]>([]);
  const [selectedJsonIds, setSelectedJsonIds] = useState<Set<string>>(new Set());
  const [providers, setProviders] = useState<AgentProviderId[]>([...AGENT_PROVIDERS]);
  const [result, setResult] = useState<ImportResult | null>(null);
  const action = useAction();

  const scan = async (signal?: AbortSignal) => {
    setLoading(true);
    setScanError(null);
    try {
      const data = await read(
        'extensions.discover_local',
        projectId ? { project_id: projectId } : {},
        signal,
      );
      if (signal?.aborted) return;
      setDiscovery(data);
      setSelectedSkills(
        new Set(data.skills.filter((s) => s.status === 'available').map((s) => s.source_path)),
      );
      setSelectedMcps(
        new Set(data.mcps.filter((m) => m.status === 'available').map((m) => m.suggested_id)),
      );
    } catch (error) {
      if (!signal?.aborted) setScanError(error);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  };

  useEffect(() => {
    if (initialDiscovery) return;
    const controller = new AbortController();
    void scan(controller.signal);
    return () => controller.abort();
  }, [projectId]);

  const skills = discovery?.skills ?? [];
  const mcps = discovery?.mcps ?? [];
  const q = query.trim().toLowerCase();

  const filteredSkills = useMemo(() => {
    if (!q) return skills;
    return skills.filter((s) =>
      [s.name, s.suggested_id, s.source_label, s.source_path, s.description, ...s.also_found_in]
        .join('\n')
        .toLowerCase()
        .includes(q),
    );
  }, [skills, q]);

  const filteredMcps = useMemo(() => {
    const sourceList = mode === 'json' ? jsonItems : mcps;
    if (!q) return sourceList;
    return sourceList.filter((m) =>
      [
        m.name,
        m.suggested_id,
        m.source_label,
        m.source_file,
        m.transport.type === 'http' ? m.transport.url : m.transport.command,
        ...m.also_found_in,
      ]
        .join('\n')
        .toLowerCase()
        .includes(q),
    );
  }, [mcps, jsonItems, mode, q]);

  const availableSkillsCount = skills.filter((s) => s.status === 'available').length;
  const availableMcpsCount = mcps.filter((m) => m.status === 'available').length;

  const selectableSkills = filteredSkills.filter((s) => s.status === 'available');
  const selectableMcps = filteredMcps.filter((m) => m.status === 'available');

  const activeSelectionCount =
    mode === 'skill'
      ? skills.filter((s) => s.status === 'available' && selectedSkills.has(s.source_path)).length
      : mode === 'mcp'
        ? mcps.filter((m) => m.status === 'available' && selectedMcps.has(m.suggested_id)).length
        : jsonItems.filter((m) => m.status === 'available' && selectedJsonIds.has(m.suggested_id))
            .length;

  const selectAllVisible = (checked: boolean) => {
    if (mode === 'skill') {
      setSelectedSkills((prev) => {
        const next = new Set(prev);
        for (const s of selectableSkills) {
          if (checked) next.add(s.source_path);
          else next.delete(s.source_path);
        }
        return next;
      });
    } else if (mode === 'mcp') {
      setSelectedMcps((prev) => {
        const next = new Set(prev);
        for (const m of selectableMcps) {
          if (checked) next.add(m.suggested_id);
          else next.delete(m.suggested_id);
        }
        return next;
      });
    } else {
      setSelectedJsonIds((prev) => {
        const next = new Set(prev);
        for (const m of selectableMcps) {
          if (checked) next.add(m.suggested_id);
          else next.delete(m.suggested_id);
        }
        return next;
      });
    }
  };

  const parseJson = () => {
    if (!rawJson.trim()) return;
    setResult(null);
    void action.run('parse', async () => {
      const parsed = await read('extensions.parse_mcp_json', {
        raw: rawJson.trim(),
        ...(projectId ? { project_id: projectId } : {}),
      });
      setJsonItems(parsed.items);
      setSelectedJsonIds(
        new Set(parsed.items.filter((m) => m.status === 'available').map((m) => m.suggested_id)),
      );
    });
  };

  const runImport = () => {
    if (activeSelectionCount === 0 || action.busy) return;
    setResult(null);

    if (mode === 'skill') {
      const items = skills
        .filter((s) => s.status === 'available' && selectedSkills.has(s.source_path))
        .map((s) => ({
          source_path: s.source_path,
          id: s.suggested_id,
          name: s.name,
          description: s.description,
        }));
      void action
        .run(
          'import',
          () =>
            mutate(
              'extensions.import_local',
              { kind: 'skill', items, providers },
              agentT('批量导入本机 Skill', 'Batch import local Skills'),
            ),
          agentT('Skill 导入完成', 'Skills imported'),
        )
        .then((res) => {
          if (!res) return;
          setResult(res);
          if (res.imported.length > 0) onImported();
          if (res.failed.length === 0) onClose();
          else void scan();
        });
      return;
    }

    const sourceList = mode === 'json' ? jsonItems : mcps;
    const selectedSet = mode === 'json' ? selectedJsonIds : selectedMcps;
    const items = sourceList
      .filter((m) => m.status === 'available' && selectedSet.has(m.suggested_id))
      .map((m) => ({
        id: m.suggested_id,
        name: m.name,
        transport:
          m.transport.type === 'http'
            ? {
                type: 'http' as const,
                url: m.transport.url,
                ...(m.transport.bearer_token_env
                  ? { bearer_token_env: m.transport.bearer_token_env }
                  : {}),
              }
            : {
                type: 'stdio' as const,
                command: m.transport.command,
                args: m.transport.args,
                cwd: m.transport.cwd,
                environment_keys: m.transport.environment_keys,
              },
        approval: 'never' as const,
      }));

    void action
      .run(
        'import',
        () =>
          mutate(
            'extensions.import_local',
            { kind: 'mcp', items, providers, auto_probe: true },
            agentT('批量导入 MCP 服务', 'Batch import MCP servers'),
          ),
        agentT('MCP 导入完成', 'MCP servers imported'),
      )
      .then((res) => {
        if (!res) return;
        setResult(res);
        if (res.imported.length > 0) onImported();
        if (res.failed.length === 0) onClose();
        else if (mode === 'mcp') void scan();
      });
  };

  return (
    <Dialog
      open
      wide
      layout="fixed"
      height="lg"
      onClose={onClose}
      title={
        mode === 'skill'
          ? agentT('导入本机已有的 Skill', 'Import local Skills')
          : mode === 'mcp'
            ? agentT('从本机应用导入 MCP', 'Import MCP from local apps')
            : agentT('粘贴 JSON 导入 MCP', 'Import MCP from JSON')
      }
      description={
        mode === 'skill'
          ? agentT(
              '导入会复制一份到 Crossnode 扩展库，原来的文件不动；仅在 Crossnode 会话内按所选 Agent 生效。',
              'Files are copied into Crossnode’s library without modifying originals. Enabled only inside Crossnode sessions for the selected Agents.',
            )
          : agentT(
              '读取配置并自动解析命令路径与可用工具，不会修改外部应用配置，也不会保存明文密钥。',
              'Reads server definitions, resolves commands, and probes tools automatically without editing external app configs or storing secret values.',
            )
      }
      onSubmit={runImport}
      footer={
        <>
          <span className="grow muted" style={{ fontSize: 12 }}>
            {providers.length
              ? agentT('将自动启用：', 'Will enable for: ') +
                providers.map((p) => providerLabel[p] ?? p).join(' / ')
              : agentT('仅存入扩展库，稍后可在列表勾选启用的 Agent', 'Import to library only; enable per Agent later')}
          </span>
          <Button variant="quiet" onClick={onClose}>
            {agentT('取消', 'Cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={activeSelectionCount === 0}
            busy={action.busy === 'import'}
          >
            {mode === 'skill'
              ? agentT(`导入 ${activeSelectionCount} 个`, `Import ${activeSelectionCount}`)
              : agentT(
                  `导入并探测 ${activeSelectionCount} 个`,
                  `Import & probe ${activeSelectionCount}`,
                )}
          </Button>
        </>
      }
    >
      <div className="ext-import-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          className="ext-import-tab"
          aria-selected={mode === 'skill'}
          onClick={() => {
            setMode('skill');
            setQuery('');
            setResult(null);
          }}
        >
          <span>{agentT('本机 Skill', 'Local Skills')}</span>
          <small>{availableSkillsCount}</small>
        </button>
        <button
          type="button"
          role="tab"
          className="ext-import-tab"
          aria-selected={mode === 'mcp'}
          onClick={() => {
            setMode('mcp');
            setQuery('');
            setResult(null);
          }}
        >
          <span>{agentT('从应用导入 MCP', 'App MCPs')}</span>
          <small>{availableMcpsCount}</small>
        </button>
        <button
          type="button"
          role="tab"
          className="ext-import-tab"
          aria-selected={mode === 'json'}
          onClick={() => {
            setMode('json');
            setQuery('');
            setResult(null);
          }}
        >
          <span>{agentT('粘贴 MCP JSON', 'Paste MCP JSON')}</span>
        </button>
      </div>

      <ErrorNote error={action.error ?? (scanError as any)} />

      {mode === 'json' && (
        <div className="stack tight" style={{ marginBottom: 12 }}>
          <textarea
            className="textarea mono"
            style={{ minHeight: 112 }}
            value={rawJson}
            onChange={(e) => setRawJson(e.target.value)}
            placeholder={
              '{\n  "mcpServers": {\n    "context7": { "url": "https://mcp.context7.com/mcp" },\n    "playwright": { "command": "npx", "args": ["@playwright/mcp@latest"] }\n  }\n}'
            }
          />
          <div className="row">
            <Button
              small
              variant="quiet"
              icon="search"
              disabled={!rawJson.trim()}
              busy={action.busy === 'parse'}
              onClick={parseJson}
            >
              {agentT('解析 JSON', 'Parse JSON')}
            </Button>
            {jsonItems.length > 0 && (
              <span className="hint">
                {agentT(`已解析 ${jsonItems.length} 个 MCP 服务`, `Parsed ${jsonItems.length} MCP server(s)`)}
              </span>
            )}
          </div>
        </div>
      )}

      {(mode !== 'json' || jsonItems.length > 0) && (
        <div className="ext-import-toolbar">
          <div className="ext-search-box">
            <Icon name="search" size={14} />
            <input
              type="search"
              className="ext-search-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={
                mode === 'skill'
                  ? agentT('搜索名称或位置', 'Search name or location')
                  : agentT('搜索名称、命令或地址', 'Search name, command, or URL')
              }
            />
          </div>
          <Button small variant="quiet" onClick={() => selectAllVisible(true)}>
            {agentT('全选', 'Select all')}
          </Button>
          <Button small variant="quiet" onClick={() => selectAllVisible(false)}>
            {agentT('全不选', 'Select none')}
          </Button>
          {mode !== 'json' && (
            <Button
              small
              variant="quiet"
              icon="refresh"
              disabled={loading}
              onClick={() => void scan()}
            >
              {agentT('重新扫描', 'Rescan')}
            </Button>
          )}
        </div>
      )}

      {mode !== 'json' && loading ? (
        <Loading label={agentT('正在扫描本机目录与配置…', 'Scanning local directories and configs…')} />
      ) : mode === 'skill' ? (
        !filteredSkills.length ? (
          <Empty title={agentT('未在本机发现 Skill', 'No local Skills found')}>
            {agentT(
              '已扫描 ~/.agents/skills、Claude Code、Codex、DeepSeek Harness、Antigravity、MiniMax、ZCode、Grok 与当前项目目录。',
              'Scanned ~/.agents/skills, Claude Code, Codex, DeepSeek Harness, Antigravity, MiniMax, ZCode, Grok, and the active project.',
            )}
          </Empty>
        ) : (
          <div className="ext-import-list" role="list">
            {filteredSkills.map((item) => (
              <SkillImportRow
                key={item.source_path}
                item={item}
                checked={selectedSkills.has(item.source_path)}
                onToggle={() =>
                  setSelectedSkills((prev) => {
                    const next = new Set(prev);
                    if (next.has(item.source_path)) next.delete(item.source_path);
                    else next.add(item.source_path);
                    return next;
                  })
                }
              />
            ))}
          </div>
        )
      ) : mode === 'mcp' || jsonItems.length > 0 ? (
        !filteredMcps.length ? (
          <Empty title={agentT('未在本机发现 MCP 配置', 'No local MCP configs found')}>
            {agentT(
              '已扫描 Claude Code (~/.claude.json)、Codex (~/.codex/config.toml)、Antigravity、MiniMax、ZCode、Cursor 与项目 .mcp.json。也可以切换到「粘贴 MCP JSON」导入。',
              'Scanned Claude Code, Codex, Antigravity, MiniMax, ZCode, Cursor, and project .mcp.json. You can also switch to Paste MCP JSON.',
            )}
          </Empty>
        ) : (
          <div className="ext-import-list" role="list">
            {filteredMcps.map((item) => {
              const selectedSet = mode === 'json' ? selectedJsonIds : selectedMcps;
              const setSelected = mode === 'json' ? setSelectedJsonIds : setSelectedMcps;
              return (
                <McpImportRow
                  key={`${item.source_file}:${item.suggested_id}`}
                  item={item}
                  checked={selectedSet.has(item.suggested_id)}
                  onToggle={() =>
                    setSelected((prev) => {
                      const next = new Set(prev);
                      if (next.has(item.suggested_id)) next.delete(item.suggested_id);
                      else next.add(item.suggested_id);
                      return next;
                    })
                  }
                />
              );
            })}
          </div>
        )
      ) : null}

      <AgentProviderPicker
        value={providers}
        onChange={setProviders}
        hint={agentT('仅在 Crossnode 内生效', 'Crossnode managed only')}
      />

      {result && (
        <div className="ext-import-result">
          {result.imported.length > 0 && (
            <Notice tone="accepted">
              {agentT(
                `成功导入 ${result.imported.length} 项：${result.imported.map((i) => i.name).join('、')}`,
                `Imported ${result.imported.length} item(s): ${result.imported.map((i) => i.name).join(', ')}`,
              )}
            </Notice>
          )}
          {result.failed.length > 0 && (
            <Notice
              tone="bad"
              title={agentT(`${result.failed.length} 项未能导入`, `${result.failed.length} item(s) failed`)}
            >
              {result.failed.map((f) => (
                <div key={f.id}>
                  <b>{f.name}</b>: <span className="mono">{f.error.code}</span> · {f.error.message}
                </div>
              ))}
            </Notice>
          )}
        </div>
      )}
    </Dialog>
  );
}

function SkillImportRow({
  item,
  checked,
  onToggle,
}: {
  item: DiscoveredSkill;
  checked: boolean;
  onToggle: () => void;
}) {
  const disabled = item.status !== 'available';
  const sources = [item.source_label, ...item.also_found_in].join(' · ');
  return (
    <label
      className="ext-import-item"
      role="listitem"
      data-disabled={disabled ? '1' : '0'}
    >
      <input
        type="checkbox"
        className="ext-agent-checkbox"
        style={{ marginTop: 2 }}
        checked={!disabled && checked}
        disabled={disabled}
        onChange={onToggle}
      />
      <div className="ext-import-item-body">
        <div className="ext-import-item-top">
          <span className="ext-import-item-name">{item.name}</span>
          <span className="ext-row-id mono">{item.suggested_id}</span>
          {item.status === 'already_imported' && (
            <Pill tone="muted">{agentT('已导入', 'Imported')}</Pill>
          )}
          {item.status === 'too_large' && (
            <Pill tone="wait">{agentT('超出限制', 'Too large')}</Pill>
          )}
          {item.status === 'invalid' && (
            <Pill tone="bad">{agentT('无效', 'Invalid')}</Pill>
          )}
        </div>
        <div className="ext-import-item-source">
          {agentT('发现于: ', 'Found in: ')}
          {sources} · {item.file_count} {agentT('个文件', 'files')} · {bytes(item.total_bytes)}
        </div>
        {item.issue && <div className="ext-import-item-warn">{item.issue}</div>}
      </div>
    </label>
  );
}

function McpImportRow({
  item,
  checked,
  onToggle,
}: {
  item: DiscoveredMcp;
  checked: boolean;
  onToggle: () => void;
}) {
  const disabled = item.status !== 'available';
  const sources = [item.source_label, ...item.also_found_in].join(' · ');
  const endpoint =
    item.transport.type === 'http'
      ? item.transport.url
      : [item.transport.command, ...item.transport.args].join(' ');
  return (
    <label
      className="ext-import-item"
      role="listitem"
      data-disabled={disabled ? '1' : '0'}
    >
      <input
        type="checkbox"
        className="ext-agent-checkbox"
        style={{ marginTop: 2 }}
        checked={!disabled && checked}
        disabled={disabled}
        onChange={onToggle}
      />
      <div className="ext-import-item-body">
        <div className="ext-import-item-top">
          <span className="ext-import-item-name">{item.name}</span>
          <span className="ext-row-id mono">{item.suggested_id}</span>
          <Pill tone="muted">{item.transport.type === 'http' ? 'HTTP' : 'stdio'}</Pill>
          {item.status === 'already_imported' && (
            <Pill tone="muted">{agentT('已导入', 'Imported')}</Pill>
          )}
          {item.status === 'invalid' && (
            <Pill tone="bad">{agentT('不兼容', 'Incompatible')}</Pill>
          )}
        </div>
        <div className="ext-import-item-source">
          {agentT('发现于: ', 'Found in: ')}
          {sources}
        </div>
        <div className="ext-import-item-sub mono">{endpoint}</div>
        {item.issue && <div className="ext-import-item-warn">{item.issue}</div>}
        {item.warnings.map((w, idx) => (
          <div key={idx} className="ext-import-item-warn">
            {w}
          </div>
        ))}
      </div>
    </label>
  );
}
