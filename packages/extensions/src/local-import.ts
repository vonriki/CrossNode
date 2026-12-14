import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { fail } from '../../contracts/src/index.ts';
import {
  ALL_EXTENSION_PROVIDERS,
  MAX_SKILL_BYTES,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_FILES,
  extensionEnvironmentKeySchema,
  mcpDefinitionSchema,
  safeSkillPath,
  skillDefinitionSchema,
} from './contracts.ts';
import type {
  McpDefinition,
  SkillDefinition,
  SkillFile,
} from './contracts.ts';

export type DiscoverySourceApp =
  | 'agents'
  | 'claude'
  | 'codex'
  | 'dsh'
  | 'antigravity'
  | 'minimax'
  | 'zcode'
  | 'grok'
  | 'hermes'
  | 'cursor'
  | 'project'
  | 'json';

export type DiscoveredLocalSkill = {
  suggested_id: string;
  name: string;
  description: string;
  version: string;
  source_path: string;
  source_app: DiscoverySourceApp;
  source_label: string;
  also_found_in: string[];
  file_count: number;
  total_bytes: number;
  skipped_files: string[];
  status: 'available' | 'already_imported' | 'too_large' | 'invalid';
  existing_extension_id?: string;
  issue?: string;
};

export type DiscoveredLocalMcp = {
  suggested_id: string;
  name: string;
  source_app: DiscoverySourceApp;
  source_label: string;
  source_file: string;
  also_found_in: string[];
  transport:
    | {
        type: 'stdio';
        command: string;
        original_command: string;
        command_resolved: boolean;
        args: string[];
        cwd: string;
        environment_keys: string[];
      }
    | {
        type: 'http';
        url: string;
        bearer_token_env?: string;
      };
  warnings: string[];
  missing_env_keys: string[];
  status: 'available' | 'already_imported' | 'invalid';
  existing_extension_id?: string;
  issue?: string;
};

export type LocalDiscoveryOptions = {
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  projectRoot?: string;
  existingIds?: ReadonlySet<string>;
  archivedIds?: ReadonlySet<string>;
};

export function sanitizeExtensionId(raw: string, fallback = 'imported'): string {
  const cleaned = raw
    .normalize('NFKD')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 88);
  return cleaned || fallback;
}

function allocateAvailableId(
  base: string,
  existingIds: ReadonlySet<string>,
  archivedIds: ReadonlySet<string>,
  takenInBatch: Set<string>,
): { id: string; alreadyImported: boolean } {
  const clean = sanitizeExtensionId(base);
  if (existingIds.has(clean)) {
    return { id: clean, alreadyImported: true };
  }
  let candidate = clean;
  let index = 2;
  while (archivedIds.has(candidate) || takenInBatch.has(candidate)) {
    const suffix = `-${index++}`;
    candidate = `${clean.slice(0, 100 - suffix.length)}${suffix}`;
  }
  takenInBatch.add(candidate);
  return { id: candidate, alreadyImported: false };
}

function parseSkillFrontmatter(markdown: string): {
  name?: string;
  description?: string;
  version?: string;
} {
  const match = markdown.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return {};
  const rawYaml = match[1]!;
  try {
    const parsed = YAML.parse(rawYaml);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const meta =
        obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)
          ? (obj.metadata as Record<string, unknown>)
          : undefined;
      return {
        name: typeof obj.name === 'string' ? obj.name.trim() : undefined,
        description: typeof obj.description === 'string' ? obj.description.trim() : undefined,
        version:
          typeof obj.version === 'string'
            ? obj.version.trim()
            : typeof meta?.version === 'string'
              ? meta.version.trim()
              : undefined,
      };
    }
  } catch {
    // Fallback for loosely formatted YAML frontmatter (e.g. unquoted colons in description).
  }
  const result: { name?: string; description?: string; version?: string } = {};
  for (const line of rawYaml.split(/\r?\n/)) {
    const field = line.match(/^(name|description|version)\s*:\s*(.+)$/);
    if (!field) continue;
    const key = field[1] as 'name' | 'description' | 'version';
    const val = field[2]!.trim().replace(/^["']|["']$/g, '').trim();
    if (val) result[key] = val;
  }
  return result;
}

function fallbackDescriptionFromMarkdown(markdown: string, fallbackName: string): string {
  const withoutFm = markdown.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
  const lines = withoutFm
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !line.startsWith('```'));
  const snippet = lines.slice(0, 2).join(' ').slice(0, 300).trim();
  return snippet || `Imported Skill: ${fallbackName}`;
}

function isProbablyUtf8(buf: Buffer): boolean {
  if (buf.includes(0)) return false;
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return Buffer.byteLength(decoded, 'utf8') === buf.byteLength;
  } catch {
    return false;
  }
}

async function statSafe(target: string) {
  try {
    return await fs.stat(target);
  } catch {
    return null;
  }
}

async function realpathSafe(target: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch {
    return path.resolve(target);
  }
}

async function readSkillDirectoryFiles(rootDir: string): Promise<{
  files: SkillFile[];
  skipped: string[];
  totalBytes: number;
  tooLargeReason?: string;
}> {
  const files: SkillFile[] = [];
  const skipped: string[] = [];
  let totalBytes = 0;
  let tooLargeReason: string | undefined;
  const rootReal = await realpathSafe(rootDir);

  const walk = async (dir: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > 8) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const name = entry.name;
      const lower = name.toLowerCase();
      if (
        lower === '.git' ||
        lower === 'node_modules' ||
        lower === '__pycache__' ||
        lower === '.ds_store'
      ) {
        skipped.push(relPrefix ? `${relPrefix}/${name}` : name);
        continue;
      }
      const fullPath = path.join(dir, name);
      const relPath = (relPrefix ? `${relPrefix}/${name}` : name).normalize('NFC');
      if (entry.isSymbolicLink()) {
        const resolved = await realpathSafe(fullPath);
        const inside =
          resolved === rootReal || resolved.startsWith(rootReal + path.sep);
        if (!inside) {
          skipped.push(relPath);
          continue;
        }
        const st = await statSafe(resolved);
        if (!st) continue;
        if (st.isDirectory()) {
          await walk(resolved, relPath, depth + 1);
          continue;
        }
      } else if (entry.isDirectory()) {
        await walk(fullPath, relPath, depth + 1);
        continue;
      } else if (!entry.isFile()) {
        continue;
      }

      if (!safeSkillPath(relPath)) {
        skipped.push(relPath);
        continue;
      }
      const st = await statSafe(fullPath);
      if (!st || !st.isFile()) continue;
      if (st.size > MAX_SKILL_FILE_BYTES) {
        if (relPath === 'SKILL.md') {
          tooLargeReason = 'SKILL.md exceeds 256 KiB limit.';
          return;
        }
        skipped.push(relPath);
        continue;
      }
      if (files.length >= MAX_SKILL_FILES) {
        tooLargeReason = `Skill exceeds ${MAX_SKILL_FILES} file limit.`;
        return;
      }
      if (totalBytes + st.size > MAX_SKILL_BYTES) {
        tooLargeReason = 'Skill package exceeds 1 MiB total size limit.';
        return;
      }
      const raw = await fs.readFile(fullPath);
      totalBytes += raw.byteLength;
      if (relPath === 'SKILL.md' || isProbablyUtf8(raw)) {
        files.push({ path: relPath, content: raw.toString('utf8'), encoding: 'utf8' });
      } else {
        files.push({ path: relPath, content: raw.toString('base64'), encoding: 'base64' });
      }
    }
  };

  await walk(rootDir, '', 0);
  return { files, skipped, totalBytes, tooLargeReason };
}

export async function readLocalSkillDefinition(
  sourcePath: string,
  overrides?: { id?: string; name?: string; description?: string },
): Promise<{ definition: SkillDefinition; skipped_files: string[] }> {
  const st = await statSafe(sourcePath);
  if (!st || !st.isDirectory()) {
    fail('NOT_FOUND', `Local Skill directory not found: ${sourcePath}`);
  }
  const { files, skipped, tooLargeReason } = await readSkillDirectoryFiles(sourcePath);
  if (tooLargeReason) fail('SKILL_PACKAGE_INVALID', tooLargeReason);
  const skillMd = files.find((f) => f.path === 'SKILL.md' && f.encoding === 'utf8');
  if (!skillMd || !skillMd.content.trim()) {
    fail('SKILL_PACKAGE_INVALID', 'Directory does not contain a non-empty root SKILL.md.');
  }
  const folderName = path.basename(sourcePath);
  const fm = parseSkillFrontmatter(skillMd.content);
  const name = (overrides?.name ?? fm.name ?? folderName).trim().slice(0, 200) || folderName;
  const description =
    (overrides?.description ?? fm.description ?? fallbackDescriptionFromMarkdown(skillMd.content, name))
      .trim()
      .slice(0, 4000);
  const digest = createHash('sha256')
    .update(files.map((f) => `${f.path}:${f.encoding}:${f.content}`).join('\n'))
    .digest('hex');
  const version =
    fm.version && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/.test(fm.version)
      ? fm.version
      : `local-${digest.slice(0, 12)}`;
  const skillId = overrides?.id ?? sanitizeExtensionId(folderName, `skill-${digest.slice(0, 8)}`);

  const parsed = skillDefinitionSchema.safeParse({
    id: skillId,
    kind: 'skill',
    enabled: true,
    metadata: {
      name,
      description,
      version,
      providers: [...ALL_EXTENSION_PROVIDERS],
      required_mcp_ids: [],
    },
    files,
  });
  if (!parsed.success) {
    fail(
      'SKILL_PACKAGE_INVALID',
      'The local Skill package failed validation: ' +
        parsed.error.issues
          .map((i) => i.message)
          .join('; ')
          .slice(0, 1000),
    );
  }
  return { definition: parsed.data, skipped_files: skipped };
}

export async function discoverLocalSkills(
  options: LocalDiscoveryOptions = {},
): Promise<DiscoveredLocalSkill[]> {
  const home = options.home ?? os.homedir();
  const env = options.env ?? process.env;
  const existingIds = options.existingIds ?? new Set<string>();
  const archivedIds = options.archivedIds ?? new Set<string>();

  const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, '.claude');
  const codexDir = env.CODEX_HOME?.trim() || path.join(home, '.codex');
  const dshDir = env.DSH_HOME?.trim() || path.join(home, '.dsh');
  const minimaxDir = env.MINIMAX_DATA_DIR?.trim() || path.join(home, '.minimax');
  const grokDir = env.GROK_HOME?.trim() || path.join(home, '.grok');
  const hermesDir = env.HERMES_HOME?.trim() || path.join(home, '.hermes');

  const roots: Array<{ dir: string; app: DiscoverySourceApp; label: string }> = [
    { dir: path.join(home, '.agents', 'skills'), app: 'agents', label: '~/.agents/skills' },
    { dir: path.join(claudeDir, 'skills'), app: 'claude', label: 'Claude Code' },
    { dir: path.join(codexDir, 'skills'), app: 'codex', label: 'Codex' },
    { dir: path.join(dshDir, 'skills'), app: 'dsh', label: 'DeepSeek Harness' },
    { dir: path.join(home, '.gemini', 'antigravity', 'skills'), app: 'antigravity', label: 'Antigravity' },
    { dir: path.join(home, '.gemini', 'antigravity-cli', 'skills'), app: 'antigravity', label: 'Antigravity' },
    { dir: path.join(home, '.gemini', 'skills'), app: 'antigravity', label: 'Antigravity' },
    { dir: path.join(minimaxDir, 'skills'), app: 'minimax', label: 'MiniMax Code' },
    { dir: path.join(home, '.zcode', 'cli', 'skills'), app: 'zcode', label: 'ZCode' },
    { dir: path.join(home, '.zcode', 'skills'), app: 'zcode', label: 'ZCode' },
    { dir: path.join(grokDir, 'skills'), app: 'grok', label: 'Grok Build' },
    { dir: path.join(hermesDir, 'skills'), app: 'hermes', label: 'Hermes Agent' },
  ];

  if (options.projectRoot) {
    roots.push(
      { dir: path.join(options.projectRoot, '.claude', 'skills'), app: 'project', label: 'Project (.claude/skills)' },
      { dir: path.join(options.projectRoot, '.agents', 'skills'), app: 'project', label: 'Project (.agents/skills)' },
      { dir: path.join(options.projectRoot, '.codex', 'skills'), app: 'project', label: 'Project (.codex/skills)' },
      { dir: path.join(options.projectRoot, '.minimax', 'skills'), app: 'project', label: 'Project (.minimax/skills)' },
      { dir: path.join(options.projectRoot, '.zcode', 'skills'), app: 'project', label: 'Project (.zcode/skills)' },
      { dir: path.join(options.projectRoot, '.grok', 'skills'), app: 'project', label: 'Project (.grok/skills)' },
      { dir: path.join(options.projectRoot, '.hermes', 'skills'), app: 'project', label: 'Project (.hermes/skills)' },
    );
  }

  const byRealPath = new Map<string, DiscoveredLocalSkill>();
  const takenIds = new Set<string>();

  const inspectSkillDir = async (
    skillDir: string,
    app: DiscoverySourceApp,
    label: string,
  ): Promise<void> => {
    const skillMdPath = path.join(skillDir, 'SKILL.md');
    const mdStat = await statSafe(skillMdPath);
    if (!mdStat || !mdStat.isFile()) return;

    const real = await realpathSafe(skillDir);
    const prev = byRealPath.get(real);
    if (prev) {
      if (prev.source_label !== label && !prev.also_found_in.includes(label)) {
        prev.also_found_in.push(label);
      }
      return;
    }

    const folderName = path.basename(skillDir);
    let markdown = '';
    try {
      markdown = await fs.readFile(skillMdPath, 'utf8');
    } catch {
      return;
    }
    const fm = parseSkillFrontmatter(markdown);
    const name = (fm.name || folderName).trim().slice(0, 200) || folderName;
    const description = (fm.description || fallbackDescriptionFromMarkdown(markdown, name))
      .trim()
      .slice(0, 4000);

    const { files, skipped, totalBytes, tooLargeReason } = await readSkillDirectoryFiles(skillDir);
    const digest = createHash('sha256')
      .update(markdown)
      .digest('hex');
    const version =
      fm.version && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/.test(fm.version)
        ? fm.version
        : `local-${digest.slice(0, 12)}`;

    const allocated = allocateAvailableId(folderName, existingIds, archivedIds, takenIds);
    let status: DiscoveredLocalSkill['status'] = allocated.alreadyImported
      ? 'already_imported'
      : 'available';
    let issue: string | undefined;

    if (!markdown.trim()) {
      status = 'invalid';
      issue = 'SKILL.md is empty.';
    } else if (tooLargeReason) {
      status = 'too_large';
      issue = tooLargeReason;
    }

    byRealPath.set(real, {
      suggested_id: allocated.id,
      name,
      description,
      version,
      source_path: path.resolve(skillDir),
      source_app: app,
      source_label: label,
      also_found_in: [],
      file_count: files.length,
      total_bytes: totalBytes,
      skipped_files: skipped,
      status,
      ...(allocated.alreadyImported ? { existing_extension_id: allocated.id } : {}),
      ...(issue ? { issue } : {}),
    });
  };

  for (const root of roots) {
    const rootStat = await statSafe(root.dir);
    if (!rootStat || !rootStat.isDirectory()) continue;
    let children;
    try {
      children = await fs.readdir(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    children.sort((a, b) => a.name.localeCompare(b.name));
    for (const child of children) {
      if (
        child.name === '.git' ||
        child.name === 'node_modules' ||
        child.name === '.system'
      ) {
        continue;
      }
      const childPath = path.join(root.dir, child.name);
      const childStat = await statSafe(childPath);
      if (!childStat || !childStat.isDirectory()) continue;
      const directSkillMd = await statSafe(path.join(childPath, 'SKILL.md'));
      if (directSkillMd?.isFile()) {
        await inspectSkillDir(childPath, root.app, root.label);
        continue;
      }
      let grandChildren;
      try {
        grandChildren = await fs.readdir(childPath, { withFileTypes: true });
      } catch {
        continue;
      }
      grandChildren.sort((a, b) => a.name.localeCompare(b.name));
      for (const grand of grandChildren) {
        if (grand.name === '.git' || grand.name === 'node_modules') continue;
        const grandPath = path.join(childPath, grand.name);
        const grandStat = await statSafe(grandPath);
        if (grandStat?.isDirectory()) {
          await inspectSkillDir(grandPath, root.app, root.label);
        }
      }
    }
  }

  return [...byRealPath.values()].sort((a, b) => {
    if (a.status !== b.status) {
      const rank = { available: 0, already_imported: 1, too_large: 2, invalid: 3 };
      return rank[a.status] - rank[b.status];
    }
    return a.name.localeCompare(b.name);
  });
}

// ---------------------------------------------------------------------------
// Local MCP Discovery, TOML Parser (Codex), JSON Snippet Parser & PATH Resolve
// ---------------------------------------------------------------------------

export async function resolveExecutableCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<{ resolved: string; found: boolean }> {
  const trimmed = command.trim();
  if (!trimmed) return { resolved: trimmed, found: false };
  const isAbs =
    trimmed.startsWith('/') ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    /^\\\\[^\\]+\\[^\\]+/.test(trimmed);
  if (isAbs) {
    try {
      await fs.access(trimmed, fsConstants.F_OK);
      return { resolved: trimmed, found: true };
    } catch {
      return { resolved: trimmed, found: false };
    }
  }

  const pathVar = env.PATH ?? env.Path ?? '';
  const dirs = pathVar
    .split(platform === 'win32' ? ';' : ':')
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

  const extensions =
    platform === 'win32'
      ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .map((e) => e.trim())
          .filter(Boolean)
      : [''];

  const hasExt = platform === 'win32' && /\.[A-Za-z0-9]+$/.test(trimmed);
  const candidatesFor = (dir: string) =>
    platform === 'win32'
      ? hasExt
        ? [path.join(dir, trimmed)]
        : [
            ...extensions.map((ext) => path.join(dir, trimmed + ext.toLowerCase())),
            ...extensions.map((ext) => path.join(dir, trimmed + ext.toUpperCase())),
            path.join(dir, trimmed),
          ]
      : [path.join(dir, trimmed)];

  for (const dir of dirs) {
    for (const candidate of candidatesFor(dir)) {
      try {
        const st = await fs.stat(candidate);
        if (st.isFile()) {
          return { resolved: candidate, found: true };
        }
      } catch {
        // continue
      }
    }
  }
  return { resolved: trimmed, found: false };
}

type RawMcpServerEntry = {
  command?: unknown;
  args?: unknown;
  cwd?: unknown;
  env?: unknown;
  env_vars?: unknown;
  url?: unknown;
  serverUrl?: unknown;
  httpUrl?: unknown;
  headers?: unknown;
  bearer_token_env_var?: unknown;
  bearer_token_env?: unknown;
  enabled?: unknown;
  disabled?: unknown;
};

function stripTomlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else {
      if (ch === '"') inDouble = true;
      else if (ch === "'") inSingle = true;
      else if (ch === '#') return line.slice(0, i);
    }
  }
  return line;
}

function splitTomlItems(inner: string): string[] {
  const items: string[] = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (inDouble) {
      cur += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      cur += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      cur += ch;
    } else if (ch === "'") {
      inSingle = true;
      cur += ch;
    } else if (ch === '[' || ch === '{') {
      depth++;
      cur += ch;
    } else if (ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === ',' && depth === 0) {
      if (cur.trim()) items.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) items.push(cur.trim());
  return items;
}

function parseTomlValue(raw: string): unknown {
  const val = raw.trim();
  if (!val) return '';
  if (val === 'true') return true;
  if (val === 'false') return false;
  if (/^-?\d+$/.test(val)) return Number(val);
  if (val.startsWith('"') && val.endsWith('"')) {
    try {
      return JSON.parse(val);
    } catch {
      return val.slice(1, -1);
    }
  }
  if (val.startsWith("'") && val.endsWith("'")) {
    return val.slice(1, -1);
  }
  if (val.startsWith('[') && val.endsWith(']')) {
    return splitTomlItems(val.slice(1, -1)).map(parseTomlValue);
  }
  if (val.startsWith('{') && val.endsWith('}')) {
    const obj: Record<string, unknown> = {};
    for (const item of splitTomlItems(val.slice(1, -1))) {
      const eq = item.indexOf('=');
      if (eq < 0) continue;
      const k = item
        .slice(0, eq)
        .trim()
        .replace(/^["']|["']$/g, '');
      obj[k] = parseTomlValue(item.slice(eq + 1));
    }
    return obj;
  }
  return val;
}

function splitTomlHeaderSegments(header: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '.') {
      parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  parts.push(cur.trim());
  return parts.filter(Boolean);
}

/** Parse `[mcp_servers.<name>]` sections from Codex config.toml without external TOML dependencies. */
export function parseCodexMcpToml(content: string): Record<string, RawMcpServerEntry> {
  const servers: Record<string, RawMcpServerEntry> = {};
  const lines = content.split(/\r?\n/);
  let currentServer: string | null = null;
  let currentSubtable: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const cleaned = stripTomlComment(lines[i]!).trim();
    if (!cleaned) continue;

    if (cleaned.startsWith('[') && !cleaned.startsWith('[[')) {
      const end = cleaned.lastIndexOf(']');
      if (end > 0) {
        const segs = splitTomlHeaderSegments(cleaned.slice(1, end));
        if (segs[0] === 'mcp_servers' && segs[1]) {
          currentServer = segs[1];
          currentSubtable = segs[2] ?? null;
          servers[currentServer] ??= {};
        } else {
          currentServer = null;
          currentSubtable = null;
        }
      }
      continue;
    }

    if (!currentServer) continue;

    const eq = cleaned.indexOf('=');
    if (eq < 0) continue;
    const key = cleaned
      .slice(0, eq)
      .trim()
      .replace(/^["']|["']$/g, '');
    let valueStr = cleaned.slice(eq + 1).trim();

    const countOpen = (text: string) => {
      let open = 0;
      let inS = false;
      let inD = false;
      let esc = false;
      for (const ch of text) {
        if (inD) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inD = false;
        } else if (inS) {
          if (ch === "'") inS = false;
        } else if (ch === '"') inD = true;
        else if (ch === "'") inS = true;
        else if (ch === '[' || ch === '{') open++;
        else if (ch === ']' || ch === '}') open--;
      }
      return open;
    };
    while (countOpen(valueStr) > 0 && i + 1 < lines.length) {
      i++;
      valueStr += ' ' + stripTomlComment(lines[i]!).trim();
    }

    const parsed = parseTomlValue(valueStr);
    const target = servers[currentServer]!;
    if (currentSubtable === 'env') {
      const envObj =
        target.env && typeof target.env === 'object' && !Array.isArray(target.env)
          ? (target.env as Record<string, unknown>)
          : {};
      envObj[key] = parsed;
      target.env = envObj;
    } else if (currentSubtable === 'http_headers' || currentSubtable === 'headers') {
      const hObj =
        target.headers && typeof target.headers === 'object' && !Array.isArray(target.headers)
          ? (target.headers as Record<string, unknown>)
          : {};
      hObj[key] = parsed;
      target.headers = hObj;
    } else if (!currentSubtable) {
      (target as Record<string, unknown>)[key] = parsed;
    }
  }

  return servers;
}

function isValidCrossnodeMcpUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.search || url.hash) return false;
    const host = url.hostname.toLowerCase();
    return (
      url.protocol === 'https:' ||
      (url.protocol === 'http:' &&
        (host === 'localhost' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host)))
    );
  } catch {
    return false;
  }
}

async function normalizeMcpCandidate(
  rawName: string,
  entry: RawMcpServerEntry,
  sourceApp: DiscoverySourceApp,
  sourceLabel: string,
  sourceFile: string,
  defaultCwd: string,
  options: {
    env: NodeJS.ProcessEnv;
    platform: NodeJS.Platform;
    existingIds: ReadonlySet<string>;
    archivedIds: ReadonlySet<string>;
    takenIds: Set<string>;
  },
): Promise<DiscoveredLocalMcp | null> {
  if (!entry || typeof entry !== 'object') return null;
  if (rawName.trim().toLowerCase() === 'crossnode') return null;

  const warnings: string[] = [];
  const missingEnvKeys: string[] = [];
  const allocated = allocateAvailableId(
    rawName,
    options.existingIds,
    options.archivedIds,
    options.takenIds,
  );
  let status: DiscoveredLocalMcp['status'] = allocated.alreadyImported
    ? 'already_imported'
    : 'available';
  let issue: string | undefined;

  const rawUrl =
    typeof entry.url === 'string'
      ? entry.url.trim()
      : typeof entry.serverUrl === 'string'
        ? entry.serverUrl.trim()
        : typeof entry.httpUrl === 'string'
          ? entry.httpUrl.trim()
          : '';

  if (rawUrl) {
    if (!isValidCrossnodeMcpUrl(rawUrl)) {
      status = 'invalid';
      issue =
        'Crossnode HTTP MCP requires HTTPS or loopback HTTP without query parameters, credentials, or fragments.';
    }
    const rawBearerEnv =
      typeof entry.bearer_token_env === 'string'
        ? entry.bearer_token_env.trim()
        : typeof entry.bearer_token_env_var === 'string'
          ? entry.bearer_token_env_var.trim()
          : undefined;
    let bearerTokenEnv: string | undefined;
    if (rawBearerEnv) {
      if (extensionEnvironmentKeySchema.safeParse(rawBearerEnv).success) {
        bearerTokenEnv = rawBearerEnv;
        if (!options.env[rawBearerEnv]) missingEnvKeys.push(rawBearerEnv);
      } else {
        warnings.push(`Ignored unsupported env key: ${rawBearerEnv}`);
      }
    } else if (entry.headers && typeof entry.headers === 'object') {
      const headerKeys = Object.keys(entry.headers as Record<string, unknown>);
      if (headerKeys.some((k) => k.toLowerCase() === 'authorization')) {
        warnings.push(
          'Source config contains inline Authorization header; configure bearer_token_env via system environment variable if required.',
        );
      }
    }

    return {
      suggested_id: allocated.id,
      name: rawName.trim().slice(0, 200) || allocated.id,
      source_app: sourceApp,
      source_label: sourceLabel,
      source_file: sourceFile,
      also_found_in: [],
      transport: {
        type: 'http',
        url: rawUrl,
        ...(bearerTokenEnv ? { bearer_token_env: bearerTokenEnv } : {}),
      },
      warnings,
      missing_env_keys: missingEnvKeys,
      status,
      ...(allocated.alreadyImported ? { existing_extension_id: allocated.id } : {}),
      ...(issue ? { issue } : {}),
    };
  }

  const rawCommand = typeof entry.command === 'string' ? entry.command.trim() : '';
  if (!rawCommand) return null;

  const args = Array.isArray(entry.args)
    ? entry.args.map((a) => String(a)).filter((a) => !a.includes('\0'))
    : [];
  const rawCwd = typeof entry.cwd === 'string' && entry.cwd.trim() ? entry.cwd.trim() : defaultCwd;
  const { resolved: resolvedCommand, found: commandResolved } = await resolveExecutableCommand(
    rawCommand,
    options.env,
    options.platform,
  );
  if (!commandResolved) {
    warnings.push(`Command "${rawCommand}" could not be resolved to an existing absolute path.`);
  }

  const rawEnvKeys = new Set<string>();
  if (entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env)) {
    for (const k of Object.keys(entry.env as Record<string, unknown>)) rawEnvKeys.add(k);
  }
  if (Array.isArray(entry.env_vars)) {
    for (const k of entry.env_vars) if (typeof k === 'string') rawEnvKeys.add(k);
  }

  const validEnvKeys: string[] = [];
  const seenUpper = new Set<string>();
  for (const key of rawEnvKeys) {
    const upper = key.toUpperCase();
    if (seenUpper.has(upper)) continue;
    if (extensionEnvironmentKeySchema.safeParse(key).success) {
      seenUpper.add(upper);
      validEnvKeys.push(key);
      if (!options.env[key]) missingEnvKeys.push(key);
    } else {
      warnings.push(`Skipped restricted environment variable "${key}".`);
    }
  }
  if (missingEnvKeys.length) {
    warnings.push(
      `Environment variable(s) not set in Crossnode host process: ${missingEnvKeys.join(', ')}.`,
    );
  }

  return {
    suggested_id: allocated.id,
    name: rawName.trim().slice(0, 200) || allocated.id,
    source_app: sourceApp,
    source_label: sourceLabel,
    source_file: sourceFile,
    also_found_in: [],
    transport: {
      type: 'stdio',
      command: resolvedCommand,
      original_command: rawCommand,
      command_resolved: commandResolved,
      args,
      cwd: rawCwd,
      environment_keys: validEnvKeys,
    },
    warnings,
    missing_env_keys: missingEnvKeys,
    status,
    ...(allocated.alreadyImported ? { existing_extension_id: allocated.id } : {}),
    ...(issue ? { issue } : {}),
  };
}

function extractMcpMapFromJson(parsed: unknown): Record<string, RawMcpServerEntry> {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const obj = parsed as Record<string, unknown>;
  if (obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)) {
    return obj.mcpServers as Record<string, RawMcpServerEntry>;
  }
  if (obj.mcp && typeof obj.mcp === 'object' && !Array.isArray(obj.mcp)) {
    const nestedServers = (obj.mcp as Record<string, unknown>).servers;
    if (nestedServers && typeof nestedServers === 'object' && !Array.isArray(nestedServers)) {
      return nestedServers as Record<string, RawMcpServerEntry>;
    }
  }
  if (obj.servers && typeof obj.servers === 'object' && !Array.isArray(obj.servers)) {
    return obj.servers as Record<string, RawMcpServerEntry>;
  }
  if (
    typeof obj.command === 'string' ||
    typeof obj.url === 'string' ||
    typeof obj.serverUrl === 'string' ||
    typeof obj.httpUrl === 'string'
  ) {
    return { 'imported-mcp': obj as RawMcpServerEntry };
  }
  const out: Record<string, RawMcpServerEntry> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const candidate = v as RawMcpServerEntry;
      if (
        typeof candidate.command === 'string' ||
        typeof candidate.url === 'string' ||
        typeof candidate.serverUrl === 'string' ||
        typeof candidate.httpUrl === 'string'
      ) {
        out[k] = candidate;
      }
    }
  }
  return out;
}

export async function parseMcpJsonSnippet(
  rawText: string,
  options: LocalDiscoveryOptions = {},
): Promise<DiscoveredLocalMcp[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    fail('INVALID_REQUEST', 'MCP JSON snippet is not valid JSON.');
  }
  const map = extractMcpMapFromJson(parsed);
  const entries = Object.entries(map);
  if (!entries.length) {
    fail(
      'INVALID_REQUEST',
      'No MCP server definitions found. Expected { "mcpServers": { "<name>": { "command": ..., "args": [...] } } } or a server object.',
    );
  }
  const home = options.home ?? os.homedir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const defaultCwd = options.projectRoot ?? home;
  const takenIds = new Set<string>();
  const results: DiscoveredLocalMcp[] = [];

  for (const [name, entry] of entries) {
    const normalized = await normalizeMcpCandidate(
      name,
      entry,
      'json',
      'JSON',
      'pasted-json',
      defaultCwd,
      {
        env,
        platform,
        existingIds: options.existingIds ?? new Set(),
        archivedIds: options.archivedIds ?? new Set(),
        takenIds,
      },
    );
    if (normalized) results.push(normalized);
  }
  return results;
}

export async function discoverLocalMcps(
  options: LocalDiscoveryOptions = {},
): Promise<DiscoveredLocalMcp[]> {
  const home = options.home ?? os.homedir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const existingIds = options.existingIds ?? new Set<string>();
  const archivedIds = options.archivedIds ?? new Set<string>();
  const defaultCwd = options.projectRoot ?? home;

  const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, '.claude');
  const codexDir = env.CODEX_HOME?.trim() || path.join(home, '.codex');
  const minimaxDir = env.MINIMAX_DATA_DIR?.trim() || path.join(home, '.minimax');

  const jsonSources: Array<{
    file: string;
    app: DiscoverySourceApp;
    label: string;
    includeClaudeProjects?: boolean;
  }> = [
    { file: path.join(home, '.claude.json'), app: 'claude', label: 'Claude Code', includeClaudeProjects: true },
    { file: path.join(claudeDir, 'settings.json'), app: 'claude', label: 'Claude Code' },
    { file: path.join(home, '.gemini', 'config', 'mcp_config.json'), app: 'antigravity', label: 'Antigravity' },
    { file: path.join(home, '.gemini', 'antigravity', 'mcp_config.json'), app: 'antigravity', label: 'Antigravity' },
    { file: path.join(minimaxDir, 'mcp.json'), app: 'minimax', label: 'MiniMax Code' },
    { file: path.join(home, '.zcode', 'cli', 'config.json'), app: 'zcode', label: 'ZCode' },
    { file: path.join(home, '.cursor', 'mcp.json'), app: 'cursor', label: 'Cursor' },
  ];

  if (options.projectRoot) {
    jsonSources.push(
      { file: path.join(options.projectRoot, '.mcp.json'), app: 'project', label: 'Project (.mcp.json)' },
      { file: path.join(options.projectRoot, '.agents', 'mcp_config.json'), app: 'project', label: 'Project (.agents/mcp_config.json)' },
      { file: path.join(options.projectRoot, '.zcode', 'config.json'), app: 'project', label: 'Project (.zcode/config.json)' },
      { file: path.join(options.projectRoot, 'zcode.json'), app: 'project', label: 'Project (zcode.json)' },
    );
  }

  const byFingerprint = new Map<string, DiscoveredLocalMcp>();
  const takenIds = new Set<string>();

  const registerMap = async (
    map: Record<string, RawMcpServerEntry>,
    app: DiscoverySourceApp,
    label: string,
    file: string,
    cwd: string,
  ) => {
    for (const [name, entry] of Object.entries(map)) {
      const candidate = await normalizeMcpCandidate(name, entry, app, label, file, cwd, {
        env,
        platform,
        existingIds,
        archivedIds,
        takenIds,
      });
      if (!candidate) continue;
      const fp =
        candidate.transport.type === 'http'
          ? `http:${candidate.name.toLowerCase()}:${candidate.transport.url}`
          : `stdio:${candidate.name.toLowerCase()}:${candidate.transport.command}:${candidate.transport.args.join('\u0000')}`;
      const existing = byFingerprint.get(fp);
      if (existing) {
        if (existing.source_label !== label && !existing.also_found_in.includes(label)) {
          existing.also_found_in.push(label);
        }
        continue;
      }
      byFingerprint.set(fp, candidate);
    }
  };

  for (const src of jsonSources) {
    let raw: string;
    try {
      raw = await fs.readFile(src.file, 'utf8');
    } catch {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const obj = parsed as Record<string, unknown>;
    if (obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)) {
      await registerMap(
        obj.mcpServers as Record<string, RawMcpServerEntry>,
        src.app,
        src.label,
        src.file,
        defaultCwd,
      );
    }
    if (obj.mcp && typeof obj.mcp === 'object' && !Array.isArray(obj.mcp)) {
      const nestedServers = (obj.mcp as Record<string, unknown>).servers;
      if (nestedServers && typeof nestedServers === 'object' && !Array.isArray(nestedServers)) {
        await registerMap(
          nestedServers as Record<string, RawMcpServerEntry>,
          src.app,
          src.label,
          src.file,
          defaultCwd,
        );
      }
    }
    if (
      src.includeClaudeProjects &&
      obj.projects &&
      typeof obj.projects === 'object' &&
      !Array.isArray(obj.projects)
    ) {
      for (const [projPath, projConfig] of Object.entries(
        obj.projects as Record<string, unknown>,
      )) {
        if (!projConfig || typeof projConfig !== 'object' || Array.isArray(projConfig)) continue;
        const projMcp = (projConfig as Record<string, unknown>).mcpServers;
        if (projMcp && typeof projMcp === 'object' && !Array.isArray(projMcp)) {
          const validCwd = (await statSafe(projPath))?.isDirectory() ? projPath : defaultCwd;
          await registerMap(
            projMcp as Record<string, RawMcpServerEntry>,
            src.app,
            `${src.label} (${path.basename(projPath) || projPath})`,
            src.file,
            validCwd,
          );
        }
      }
    }
  }

  const codexToml = path.join(codexDir, 'config.toml');
  try {
    const raw = await fs.readFile(codexToml, 'utf8');
    const servers = parseCodexMcpToml(raw);
    await registerMap(servers, 'codex', 'Codex', codexToml, defaultCwd);
  } catch {
    // not present or unreadable
  }

  return [...byFingerprint.values()].sort((a, b) => {
    if (a.status !== b.status) {
      const rank = { available: 0, already_imported: 1, invalid: 2 };
      return rank[a.status] - rank[b.status];
    }
    return a.name.localeCompare(b.name);
  });
}

export async function normalizeMcpImportTransport(
  transport:
    | {
        type: 'stdio';
        command: string;
        args?: string[];
        cwd?: string;
        environment_keys?: string[];
      }
    | {
        type: 'http';
        url: string;
        bearer_token_env?: string;
      },
  options: { home?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): Promise<McpDefinition['transport']> {
  if (transport.type === 'http') {
    return {
      type: 'http',
      url: transport.url,
      ...(transport.bearer_token_env ? { bearer_token_env: transport.bearer_token_env } : {}),
    };
  }
  const { resolved } = await resolveExecutableCommand(
    transport.command,
    options.env ?? process.env,
    options.platform ?? process.platform,
  );
  const isAbs =
    resolved.startsWith('/') ||
    /^[A-Za-z]:[\\/]/.test(resolved) ||
    /^\\\\[^\\]+\\[^\\]+/.test(resolved);
  if (!isAbs) {
    fail(
      'INVALID_CONFIG',
      `Could not resolve MCP command "${transport.command}" to an absolute path on this machine. Provide an absolute executable path.`,
    );
  }
  const cwd = transport.cwd?.trim() || options.home || os.homedir();
  return {
    type: 'stdio',
    command: resolved,
    args: transport.args ?? [],
    cwd,
    environment_keys: transport.environment_keys ?? [],
  };
}

export function buildImportedMcpDefinition(input: {
  id: string;
  name: string;
  transport: McpDefinition['transport'];
  allowed_tools: string[];
  approval?: 'always' | 'never';
  startup_timeout_ms?: number;
  call_timeout_ms?: number;
}): McpDefinition {
  return mcpDefinitionSchema.parse({
    id: input.id,
    kind: 'mcp',
    name: input.name,
    node_id: 'local',
    enabled: true,
    transport: input.transport,
    ...(input.startup_timeout_ms ? { startup_timeout_ms: input.startup_timeout_ms } : {}),
    ...(input.call_timeout_ms ? { call_timeout_ms: input.call_timeout_ms } : {}),
    allowed_tools: input.allowed_tools,
    approval: input.approval ?? 'never',
    trust: 'owner_trusted',
  });
}
