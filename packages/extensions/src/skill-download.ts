import { createHash, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { crc32, inflateRawSync } from 'node:zlib';
import { CrossnodeError, fail } from '../../contracts/src/index.ts';
import {
  MAX_SKILL_BYTES,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_FILES,
  skillDefinitionSchema,
  skillFileSchema,
  type SkillDefinition,
  type SkillFile,
} from './contracts.ts';

export type SkillDownloadReady = {
  status: 'ready';
  definition: SkillDefinition;
  source_url: string;
  warnings: string[];
};
export type SkillDownloadResult =
  SkillDownloadReady | { status: 'authentication_required'; provider: 'skillry' };
export type SkillryConnectionPending = {
  status: 'pending';
  verification_url: string;
  user_code: string;
  expires_at: string;
  poll_after_seconds: number;
};
export type SkillryConnectionStatus =
  | SkillryConnectionPending
  | { status: 'connected' | 'denied' | 'expired' | 'not_started'; poll_after_seconds?: number };
export type SkillDownloadOptions = { fetcher?: typeof fetch; now?: () => number };

const SKILLRY = 'https://skillry.dev';
const ARCHIVE_LIMIT = MAX_SKILL_BYTES + 256 * 1024;
const JSON_LIMIT = 2 * 1024 * 1024;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Local coordinator client. Account tokens and device secrets never leave this instance. */
export class SkillDownloadClient {
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private token?: string;
  private authorization?: {
    device: string;
    public: SkillryConnectionPending;
    nextPoll: number;
    interval: number;
  };
  private terminal: SkillryConnectionStatus = { status: 'not_started' };
  private connecting?: Promise<SkillryConnectionStatus>;
  private polling?: Promise<SkillryConnectionStatus>;
  constructor(options: SkillDownloadOptions = {}) {
    this.fetcher = options.fetcher ?? publicFetch;
    this.now = options.now ?? Date.now;
  }
  async download(source: string): Promise<SkillDownloadResult> {
    return this.downloadSource(source);
  }
  async connectSkillry(): Promise<SkillryConnectionStatus> {
    if (this.token) return { status: 'connected' };
    if (this.authorization && Date.parse(this.authorization.public.expires_at) > this.now())
      return this.pending();
    if (!this.connecting)
      this.connecting = this.beginAuthorization().finally(() => {
        this.connecting = undefined;
      });
    return this.connecting;
  }
  async pollSkillry(): Promise<SkillryConnectionStatus> {
    if (this.token) return { status: 'connected' };
    if (!this.authorization) return this.terminal;
    if (this.polling) return this.polling;
    this.polling = this.pollAuthorization().finally(() => {
      this.polling = undefined;
    });
    return this.polling;
  }
  private pending(): SkillryConnectionPending {
    const flow = this.authorization!;
    return {
      ...flow.public,
      poll_after_seconds: Math.max(1, Math.ceil((flow.nextPoll - this.now()) / 1000)),
    };
  }
  private async beginAuthorization(): Promise<SkillryConnectionStatus> {
    const { response, bytes } = await this.fetchBytes(
      `${SKILLRY}/api/auth/device/code`,
      JSON_LIMIT,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: 'skillry-cli', scope: 'skills:read' }),
      },
    );
    requireSuccess(response, 'Could not start Skillry browser authorization.');
    const body = jsonObject(bytes);
    const device = stringField(body, 'device_code', 'deviceCode');
    const userCode = stringField(body, 'user_code', 'userCode');
    const rawUrl = stringField(
      body,
      'verification_uri_complete',
      'verificationUriComplete',
      'verification_uri',
      'verificationUri',
    );
    if (!device || !userCode || !rawUrl)
      fail('SKILL_AUTH_INVALID', 'Skillry returned incomplete browser authorization.');
    const verification = sourceUrl(new URL(rawUrl, SKILLRY).href);
    if (verification.origin !== SKILLRY)
      fail('SKILL_AUTH_INVALID', 'Skillry authorization must stay on skillry.dev.');
    const interval = boundedNumber(body.interval, 5, 1, 300);
    const expires = this.now() + boundedNumber(body.expires_in, 600, 1, 1800) * 1000;
    this.authorization = {
      device,
      interval,
      nextPoll: this.now() + interval * 1000,
      public: {
        status: 'pending',
        verification_url: verification.href,
        user_code: userCode,
        expires_at: new Date(expires).toISOString(),
        poll_after_seconds: interval,
      },
    };
    return this.pending();
  }
  private async pollAuthorization(): Promise<SkillryConnectionStatus> {
    const flow = this.authorization!;
    if (Date.parse(flow.public.expires_at) <= this.now()) {
      this.authorization = undefined;
      return (this.terminal = { status: 'expired' });
    }
    if (flow.nextPoll > this.now()) return this.pending();
    const { response, bytes } = await this.fetchBytes(
      `${SKILLRY}/api/cli/auth/device/token`,
      JSON_LIMIT,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: 'skillry-cli',
          device_code: flow.device,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        }),
      },
    );
    const body = jsonObject(bytes);
    flow.nextPoll = this.now() + flow.interval * 1000;
    if (response.ok) {
      const token = stringField(
        body,
        'access_token',
        'accessToken',
        'session_token',
        'sessionToken',
        'token',
      );
      if (!token || /[\r\n]/.test(token))
        fail('SKILL_AUTH_INVALID', 'Skillry did not return a valid authorization token.');
      this.token = token;
      this.authorization = undefined;
      return (this.terminal = { status: 'connected' });
    }
    const reason = stringField(body, 'error', 'code');
    if (reason === 'slow_down') {
      flow.interval = Math.min(300, flow.interval + 5);
      flow.nextPoll = this.now() + flow.interval * 1000;
    }
    if (reason === 'authorization_pending' || reason === 'slow_down') return this.pending();
    if (reason === 'access_denied' || reason === 'expired_token') {
      this.authorization = undefined;
      return (this.terminal = { status: reason === 'access_denied' ? 'denied' : 'expired' });
    }
    fail('SKILL_AUTH_FAILED', `Skillry authorization failed (HTTP ${response.status}).`);
  }
  private async downloadSource(source: string): Promise<SkillDownloadResult> {
    source = source.trim();
    if (source.startsWith('skillry:')) {
      const slug = source.slice('skillry:'.length);
      if (!SLUG.test(slug) || slug.length > 64)
        fail('SKILL_SOURCE_INVALID', 'Use skillry: followed by the Skillry skill slug.');
      source = `${SKILLRY}/skills/${slug}`;
    }
    const url = sourceUrl(source);
    const slug = skillrySlug(url);
    if (slug) return this.downloadSkillry(slug);
    if (url.hostname === 'github.com') return this.downloadGithub(url);
    if (url.hostname === 'raw.githubusercontent.com') {
      const segments = url.pathname.split('/').filter(Boolean);
      if (segments.length >= 4 && segments.at(-1) === 'SKILL.md') {
        return this.downloadGithub(
          new URL(
            `https://github.com/${segments[0]}/${segments[1]}/tree/${segments.slice(2, -1).join('/')}`,
          ),
        );
      }
    }
    const { response, bytes } = await this.fetchBytes(
      url.href,
      /\.zip$/i.test(url.pathname) ? ARCHIVE_LIMIT : MAX_SKILL_FILE_BYTES,
    );
    requireSuccess(response, 'Could not download the Skill source.');
    if (
      /\.zip$/i.test(url.pathname) ||
      response.headers.get('content-type')?.includes('application/zip')
    ) {
      return await ready(
        unpackSkillZip(bytes),
        url.href,
        url.pathname
          .split('/')
          .at(-1)!
          .replace(/\.zip$/i, ''),
      );
    }
    if (!/\/SKILL\.md$/i.test(url.pathname))
      fail(
        'SKILL_SOURCE_UNSUPPORTED',
        'Use a Skillry Skill link, GitHub Skill folder, ZIP URL, or a direct SKILL.md URL. Web installation guides are not Skill packages.',
      );
    const text = utf8(bytes, 'SKILL.md');
    if (/^\s*(?:<!doctype html|<html\b)/i.test(text))
      fail('SKILL_SOURCE_INVALID', 'The source returned an HTML page instead of SKILL.md.');
    const result = await ready(
      [{ path: 'SKILL.md', encoding: 'utf8', content: text }],
      url.href,
      url.pathname.split('/').filter(Boolean).at(-2) ?? 'imported-skill',
    );
    result.warnings.push(
      'This direct link imports only SKILL.md. Use a GitHub folder or ZIP to include scripts, references and other companion files.',
    );
    return result;
  }
  private async downloadSkillry(slug: string): Promise<SkillDownloadResult> {
    if (!this.token) return { status: 'authentication_required', provider: 'skillry' };
    const { response, bytes } = await this.fetchBytes(
      `${SKILLRY}/api/cli/skills/${slug}/download`,
      ARCHIVE_LIMIT,
      {
        headers: {
          Accept: 'application/zip',
          'Accept-Encoding': 'identity',
          Authorization: `Bearer ${this.token}`,
          'X-Best-AI-Skills-Install-Id': randomUUID(),
        },
      },
    );
    if (response.status === 401) {
      this.token = undefined;
      this.terminal = { status: 'expired' };
      return { status: 'authentication_required', provider: 'skillry' };
    }
    if (response.status === 402 || response.status === 403)
      fail(
        'SKILL_ACCESS_REQUIRED',
        `Skillry did not grant download access. Review your account at ${SKILLRY}/skills/${slug}; no purchase was made.`,
      );
    if (response.status === 429)
      fail(
        'SKILL_DOWNLOAD_LIMIT',
        'Skillry download quota or rate limit reached. Retry after the service limit resets.',
      );
    requireSuccess(response, 'Could not download the selected Skillry Skill.');
    const expectedHash = response.headers.get('x-archive-sha256')?.toLowerCase();
    const version = response.headers.get('x-skill-version');
    if (
      response.headers.get('x-skill-slug') !== slug ||
      !version ||
      !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/.test(version) ||
      response.headers.get('content-type')?.split(';')[0].trim() !== 'application/zip' ||
      !expectedHash ||
      !/^[a-f0-9]{64}$/.test(expectedHash) ||
      createHash('sha256').update(bytes).digest('hex') !== expectedHash ||
      Number(response.headers.get('content-length')) !== bytes.length
    )
      fail(
        'SKILL_INTEGRITY_FAILED',
        'Skillry archive integrity or release metadata did not match. Nothing was imported.',
      );
    const files = unpackSkillZip(bytes, slug);
    const manifest = files.find(
      (file) => file.path === 'skill-manifest.json' && file.encoding === 'utf8',
    );
    if (manifest) {
      const declared = jsonObject(Buffer.from(manifest.content)).version;
      if (typeof declared === 'string' && declared !== version)
        fail('SKILL_INTEGRITY_FAILED', 'Skillry manifest and download version do not match.');
    }
    return await ready(files, `${SKILLRY}/skills/${slug}`, slug, version);
  }
  private async downloadGithub(url: URL): Promise<SkillDownloadReady> {
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const [owner, repo, mode, ref, ...tail] = parts;
    if (
      !owner ||
      !repo ||
      !/^[A-Za-z0-9_.-]+$/.test(owner) ||
      !/^[A-Za-z0-9_.-]+$/.test(repo) ||
      (mode && mode !== 'tree' && mode !== 'blob') ||
      (mode && !ref)
    )
      fail(
        'SKILL_SOURCE_UNSUPPORTED',
        'Use the GitHub URL of a repository or a folder containing SKILL.md.',
      );
    const api = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const commit = await this.fetchJson(`${api}/commits/${encodeURIComponent(ref ?? 'HEAD')}`);
    if (typeof commit.sha !== 'string' || !/^[a-f0-9]{40,64}$/.test(commit.sha))
      fail('SKILL_SOURCE_INVALID', 'GitHub did not return a pinned commit.');
    const root = mode === 'blob' ? tail.slice(0, -1) : tail;
    if (mode === 'blob' && tail.at(-1) !== 'SKILL.md')
      fail('SKILL_SOURCE_UNSUPPORTED', 'Select a GitHub Skill folder or its SKILL.md file.');
    const files: SkillFile[] = [];
    const folders = [root.join('/')];
    let total = 0;
    let visited = 0;
    while (folders.length) {
      if (++visited > MAX_SKILL_FILES * 4)
        fail('SKILL_PACKAGE_TOO_LARGE', 'The Skill source contains too many directories.');
      const current = folders.shift()!;
      const { response, bytes } = await this.fetchBytes(
        `${api}/contents/${current.split('/').map(encodeURIComponent).join('/')}?ref=${commit.sha}`,
        JSON_LIMIT,
      );
      requireSuccess(response, 'Could not read the selected GitHub Skill folder.');
      const entries: unknown = parseJson(bytes);
      if (!Array.isArray(entries))
        fail('SKILL_SOURCE_INVALID', 'The GitHub source is not a directory.');
      for (const entry of entries) {
        if (
          !entry ||
          typeof entry !== 'object' ||
          typeof entry.path !== 'string' ||
          typeof entry.name !== 'string' ||
          entry.path !== (current ? current + '/' : '') + entry.name ||
          entry.name.includes('/')
        )
          fail('SKILL_SOURCE_INVALID', 'GitHub returned an invalid resource entry.');
        const relative = entry.path.slice(root.length ? root.join('/').length + 1 : 0);
        validatePath(relative);
        if (entry.type === 'dir') {
          folders.push(entry.path);
          continue;
        }
        if (entry.type !== 'file' || entry.submodule_git_url || entry.target)
          fail(
            'SKILL_SOURCE_UNSUPPORTED',
            'Skill packages cannot contain symlinks or Git submodules.',
          );
        if (
          !Number.isSafeInteger(entry.size) ||
          entry.size < 0 ||
          entry.size > MAX_SKILL_FILE_BYTES ||
          ++total > MAX_SKILL_FILES
        )
          fail(
            'SKILL_PACKAGE_TOO_LARGE',
            'The Skill exceeds the supported file count or per-file size.',
          );
        const blob = await this.fetchBytes(
          `https://raw.githubusercontent.com/${owner}/${repo}/${commit.sha}/${entry.path.split('/').map(encodeURIComponent).join('/')}`,
          MAX_SKILL_FILE_BYTES,
        );
        requireSuccess(blob.response, 'Could not download a GitHub Skill resource.');
        if (blob.bytes.length !== entry.size)
          fail('SKILL_INTEGRITY_FAILED', 'A GitHub resource size changed during download.');
        if (typeof entry.sha === 'string' && /^[a-f0-9]{40}$/.test(entry.sha)) {
          const actual = createHash('sha1')
            .update(`blob ${blob.bytes.length}\0`)
            .update(blob.bytes)
            .digest('hex');
          if (actual !== entry.sha)
            fail('SKILL_INTEGRITY_FAILED', 'A GitHub resource did not match its pinned blob.');
        }
        files.push(resourceFile(relative, blob.bytes));
        assertPackageSize(files);
      }
    }
    return await ready(
      files,
      `https://github.com/${owner}/${repo}/tree/${commit.sha}/${root.map(encodeURIComponent).join('/')}`,
      root.at(-1) ?? repo,
      `git-${commit.sha.slice(0, 12)}`,
    );
  }
  private async fetchJson(url: string): Promise<Record<string, any>> {
    const { response, bytes } = await this.fetchBytes(url, JSON_LIMIT);
    requireSuccess(response, 'Could not read the Skill source metadata.');
    return jsonObject(bytes);
  }
  private async fetchBytes(
    url: string,
    limit: number,
    init: RequestInit = {},
  ): Promise<{ response: Response; bytes: Buffer }> {
    let target = sourceUrl(url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      for (let redirects = 0; redirects <= 3; redirects++) {
        const response = await this.fetcher(target, {
          ...init,
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            'User-Agent': 'Crossnode-Skill-Import',
            ...Object.fromEntries(new Headers(init.headers).entries()),
          },
        });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          await response.body?.cancel();
          const location = response.headers.get('location');
          if (
            !location ||
            redirects === 3 ||
            new Headers(init.headers).has('Authorization') ||
            init.method === 'POST'
          )
            fail('SKILL_DOWNLOAD_FAILED', 'The Skill source returned an unsupported redirect.');
          target = sourceUrl(new URL(location, target).href);
          continue;
        }
        const length = Number(response.headers.get('content-length'));
        if (length > limit) {
          await response.body?.cancel();
          fail('SKILL_PACKAGE_TOO_LARGE', `The downloaded resource exceeds ${limit} bytes.`);
        }
        if (!response.body) return { response, bytes: Buffer.alloc(0) };
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let count = 0;
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            count += value.length;
            if (count > limit)
              fail('SKILL_PACKAGE_TOO_LARGE', `The downloaded resource exceeds ${limit} bytes.`);
            chunks.push(value);
          }
        } catch (error) {
          await reader.cancel().catch(() => {});
          throw error;
        } finally {
          reader.releaseLock();
        }
        return { response, bytes: Buffer.concat(chunks) };
      }
      fail('SKILL_DOWNLOAD_FAILED', 'Too many Skill source redirects.');
    } catch (error) {
      if (error instanceof CrossnodeError) throw error;
      fail(
        'SKILL_DOWNLOAD_FAILED',
        controller.signal.aborted
          ? 'The Skill download timed out.'
          : 'Could not reach the Skill source.',
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

async function publicFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = sourceUrl(input instanceof Request ? input.url : String(input));
  // Check the actual address selected for this socket, not a separate preflight lookup.
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        method: init?.method ?? 'GET',
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        signal: init?.signal ?? undefined,
        lookup(host, options, callback) {
          lookup(host, { all: true, verbatim: true }, (error, addresses) => {
            if (error) return callback(error, '', 0);
            if (!addresses.length || addresses.some((entry) => !publicAddress(entry.address)))
              return callback(new Error('Skill sources must resolve to public addresses.'), '', 0);
            const selected = addresses.filter(
              (entry) => !options.family || entry.family === options.family,
            );
            if (!selected.length)
              return callback(new Error('No compatible public address.'), '', 0);
            if (options.all) callback(null, selected);
            else callback(null, selected[0].address, selected[0].family);
          });
        },
      },
      (response) => {
        const headers = new Headers();
        for (const [key, value] of Object.entries(response.headers)) {
          if (value !== undefined)
            headers.set(key, Array.isArray(value) ? value.join(', ') : value);
        }
        resolve(
          new Response(
            [204, 205, 304].includes(response.statusCode ?? 200)
              ? null
              : (Readable.toWeb(response) as ReadableStream<Uint8Array>),
            { status: response.statusCode, headers },
          ),
        );
      },
    );
    req.on('error', reject);
    req.setTimeout(30_000, () => req.destroy(new Error('Skill source connection timed out.')));
    if (init?.body) req.write(init.body);
    req.end();
  });
}

function publicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168)) ||
      (a === 192 && b === 88 && c === 99) ||
      (a === 198 && [18, 19].includes(b)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  if (isIP(address) !== 6 || address.includes('%') || address.includes('.')) return false;
  const [head, tail] = address.toLowerCase().split('::');
  const left = head ? head.split(':') : [],
    right = tail ? tail.split(':') : [];
  const words = (
    tail === undefined
      ? left
      : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
  ).map((x) => parseInt(x, 16));
  return (
    words.length === 8 &&
    words[0] >= 0x2000 &&
    words[0] < 0x4000 &&
    !(words[0] === 0x2001 && (words[1] < 0x0200 || words[1] === 0x0db8)) &&
    words[0] !== 0x2002 &&
    words[0] !== 0x3fff
  );
}

function sourceUrl(source: string): URL {
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    fail('SKILL_SOURCE_INVALID', 'Enter a Skill source URL.');
  }
  const host = url.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (
    source.length > 4096 ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    (!host.includes('.') && !isIP(host)) ||
    (isIP(host) && !publicAddress(host))
  )
    fail(
      'SKILL_SOURCE_INVALID',
      'Skill imports require a public HTTPS URL without embedded credentials.',
    );
  url.hash = '';
  return url;
}

function skillrySlug(url: URL): string | null {
  if (!['skillry.dev', 'www.skillry.dev'].includes(url.hostname)) return null;
  const match = /^\/(?:[a-z]{2}(?:-[A-Z]{2})?\/)?skills\/([a-z0-9-]+)(?:\/install\.md)?\/?$/.exec(
    url.pathname,
  );
  if (!match || match[1].length > 64 || !SLUG.test(match[1]))
    fail('SKILL_SOURCE_UNSUPPORTED', 'Use the selected Skillry Skill page or its install.md link.');
  return match[1];
}

function boundedNumber(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.ceil(value)))
    : fallback;
}
function stringField(body: Record<string, any>, ...names: string[]): string | undefined {
  for (const name of names)
    if (typeof body[name] === 'string' && body[name].trim()) return body[name];
  return undefined;
}
function requireSuccess(response: Response, message: string): void {
  if (!response.ok)
    fail(
      response.status === 404 ? 'SKILL_NOT_FOUND' : 'SKILL_DOWNLOAD_FAILED',
      `${message} (HTTP ${response.status})`,
    );
}
function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    fail('SKILL_SOURCE_INVALID', 'The Skill service returned invalid JSON.');
  }
}
function jsonObject(bytes: Buffer): Record<string, any> {
  const value = parseJson(bytes);
  if (!value || typeof value !== 'object' || Array.isArray(value))
    fail('SKILL_SOURCE_INVALID', 'The Skill service returned an invalid object.');
  return value;
}
function utf8(bytes: Buffer, filename: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    fail('SKILL_SOURCE_INVALID', `${filename} must be valid UTF-8 text.`);
  }
}
function validatePath(name: string): void {
  if (!skillFileSchema.safeParse({ path: name, encoding: 'utf8', content: '' }).success)
    fail(
      'SKILL_RESOURCE_PATH_INVALID',
      'The Skill contains an unsafe, credential, or unsupported resource path.',
    );
}
function resourceFile(name: string, bytes: Buffer): SkillFile {
  validatePath(name);
  if (bytes.length > MAX_SKILL_FILE_BYTES)
    fail('SKILL_PACKAGE_TOO_LARGE', 'A Skill resource exceeds 256 KiB.');
  try {
    const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!content.includes('\0')) return { path: name, encoding: 'utf8', content };
  } catch {
    /* Binary resources remain lossless base64. */
  }
  if (name === 'SKILL.md') fail('SKILL_SOURCE_INVALID', 'SKILL.md must be valid UTF-8 text.');
  return { path: name, encoding: 'base64', content: bytes.toString('base64') };
}
function assertPackageSize(files: SkillFile[]): void {
  if (
    files.length > MAX_SKILL_FILES ||
    files.reduce((total, file) => total + Buffer.byteLength(file.content, file.encoding), 0) >
      MAX_SKILL_BYTES
  )
    fail(
      'SKILL_PACKAGE_TOO_LARGE',
      'The complete Skill exceeds 128 files or 1 MiB. No resources were omitted or imported.',
    );
}
async function ready(
  files: SkillFile[],
  source: string,
  fallbackName: string,
  version?: string,
): Promise<SkillDownloadReady> {
  assertPackageSize(files);
  const document = files.find((file) => file.path === 'SKILL.md' && file.encoding === 'utf8');
  if (!document?.content.trim())
    fail(
      'SKILL_SOURCE_INVALID',
      'The selected package must contain a nonempty UTF-8 SKILL.md at its root.',
    );
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(document.content);
  let metadata: Record<string, any> = {};
  if (frontmatter) {
    try {
      const { parse: parseYaml } = await import('yaml');
      const value = parseYaml(frontmatter[1], { maxAliasCount: 20 });
      if (value && typeof value === 'object' && !Array.isArray(value)) metadata = value;
    } catch {
      fail('SKILL_SOURCE_INVALID', 'SKILL.md contains invalid YAML frontmatter.');
    }
  }
  const digest = createHash('sha256').update(JSON.stringify(files)).digest('hex');
  const name = String(metadata.name || fallbackName).trim();
  const id =
    (name
      .replace(/[^A-Za-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 90) || 'skill') + (/[A-Za-z0-9]/.test(name) ? '' : '-' + digest.slice(0, 8));
  const declaredVersion = metadata.version ?? metadata.metadata?.version;
  const definition = skillDefinitionSchema.safeParse({
    id,
    kind: 'skill',
    enabled: true,
    metadata: {
      name: name.slice(0, 200),
      description:
        typeof metadata.description === 'string' && metadata.description.trim()
          ? metadata.description.trim().slice(0, 4000)
          : `Imported Skill: ${fallbackName}`,
      version:
        version ??
        (typeof declaredVersion === 'string' &&
        /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/.test(declaredVersion)
          ? declaredVersion
          : `import-${digest.slice(0, 12)}`),
      providers: ['claude', 'codex', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok', 'hermes'],
      required_mcp_ids: [],
    },
    files,
  });
  if (!definition.success)
    fail(
      'SKILL_PACKAGE_INVALID',
      'The Skill package does not meet Crossnode resource requirements: ' +
        definition.error.issues
          .map((issue) => issue.message)
          .join('; ')
          .slice(0, 1000),
    );
  const warnings: string[] = [];
  if (
    files.some(
      (file) => /^\.claude-plugin\//.test(file.path) || /(^|\/)hooks\.json$/.test(file.path),
    )
  )
    warnings.push(
      'This package includes native plugin or hook configuration. Crossnode imports its Skill resources only; native plugin behavior is not activated.',
    );
  return { status: 'ready', definition: definition.data, source_url: source, warnings };
}

/** Read ZIP data in memory; never extract paths or execute package code. */
export function unpackSkillZip(bytes: Buffer, expectedRoot?: string): SkillFile[] {
  const invalid = () =>
    fail(
      'SKILL_ARCHIVE_INVALID',
      'The Skill ZIP is invalid or uses an unsupported archive feature.',
    );
  if (bytes.length > ARCHIVE_LIMIT || bytes.length < 22) invalid();
  let end = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 65557); at--) {
    if (
      bytes.readUInt32LE(at) === 0x06054b50 &&
      at + 22 + bytes.readUInt16LE(at + 20) === bytes.length
    ) {
      end = at;
      break;
    }
  }
  if (end < 0) invalid();
  const count = bytes.readUInt16LE(end + 10),
    centralSize = bytes.readUInt32LE(end + 12),
    centralOffset = bytes.readUInt32LE(end + 16);
  if (
    bytes.readUInt16LE(end + 4) ||
    bytes.readUInt16LE(end + 6) ||
    bytes.readUInt16LE(end + 8) !== count ||
    count > MAX_SKILL_FILES * 4 ||
    centralOffset + centralSize !== end
  )
    invalid();
  const entries: { name: string; bytes: Buffer }[] = [];
  const seen = new Set<string>();
  let at = centralOffset,
    total = 0;
  for (let index = 0; index < count; index++) {
    if (at + 46 > end || bytes.readUInt32LE(at) !== 0x02014b50) invalid();
    const flags = bytes.readUInt16LE(at + 8),
      method = bytes.readUInt16LE(at + 10);
    const crc = bytes.readUInt32LE(at + 16),
      compressed = bytes.readUInt32LE(at + 20),
      size = bytes.readUInt32LE(at + 24);
    const nameLength = bytes.readUInt16LE(at + 28),
      extraLength = bytes.readUInt16LE(at + 30),
      commentLength = bytes.readUInt16LE(at + 32);
    const external = bytes.readUInt32LE(at + 38),
      local = bytes.readUInt32LE(at + 42);
    if (
      at + 46 + nameLength + extraLength + commentLength > end ||
      flags & 1 ||
      ![0, 8].includes(method) ||
      bytes.readUInt16LE(at + 34) ||
      ((external >>> 16) & 0xf000) === 0xa000 ||
      local + 30 > centralOffset
    )
      invalid();
    const name = utf8(bytes.subarray(at + 46, at + 46 + nameLength), 'ZIP entry');
    const directory = name.endsWith('/');
    validatePath(directory ? name.slice(0, -1) : name);
    const folded = name.replace(/\/$/, '').normalize('NFKC').toLowerCase();
    if (seen.has(folded)) invalid();
    seen.add(folded);
    if (
      bytes.readUInt32LE(local) !== 0x04034b50 ||
      bytes.readUInt16LE(local + 6) !== flags ||
      bytes.readUInt16LE(local + 8) !== method
    )
      invalid();
    const localNameLength = bytes.readUInt16LE(local + 26),
      localExtraLength = bytes.readUInt16LE(local + 28);
    const start = local + 30 + localNameLength + localExtraLength;
    if (
      start + compressed > centralOffset ||
      !bytes
        .subarray(local + 30, local + 30 + localNameLength)
        .equals(bytes.subarray(at + 46, at + 46 + nameLength))
    )
      invalid();
    if (
      !(flags & 8) &&
      (bytes.readUInt32LE(local + 14) !== crc ||
        bytes.readUInt32LE(local + 18) !== compressed ||
        bytes.readUInt32LE(local + 22) !== size)
    )
      invalid();
    if (!directory) {
      total += size;
      if (
        size > MAX_SKILL_FILE_BYTES ||
        total > MAX_SKILL_BYTES ||
        entries.length >= MAX_SKILL_FILES
      )
        fail(
          'SKILL_PACKAGE_TOO_LARGE',
          'The complete Skill exceeds 256 KiB per file, 128 files or 1 MiB. Nothing was imported.',
        );
      let data: Buffer;
      try {
        data =
          method === 0
            ? bytes.subarray(start, start + compressed)
            : inflateRawSync(bytes.subarray(start, start + compressed), {
                maxOutputLength: Math.max(1, size),
              });
      } catch {
        return invalid();
      }
      if (data.length !== size || crc32(data) !== crc) invalid();
      entries.push({ name, bytes: data });
    } else if (size) invalid();
    at += 46 + nameLength + extraLength + commentLength;
  }
  if (at !== end || !entries.length) invalid();
  const prefix = entries[0].name.split('/')[0] + '/';
  const strip =
    entries.every((entry) => entry.name.startsWith(prefix)) &&
    entries.some((entry) => entry.name === prefix + 'SKILL.md');
  if (strip && expectedRoot && prefix !== expectedRoot + '/')
    fail('SKILL_INTEGRITY_FAILED', 'The Skill ZIP root differs from the selected Skill.');
  const files = entries.map((entry) =>
    resourceFile(strip ? entry.name.slice(prefix.length) : entry.name, entry.bytes),
  );
  const paths = new Set(files.map((file) => file.path.normalize('NFKC').toLowerCase()));
  for (const filename of paths) {
    const segments = filename.split('/');
    if (segments.slice(0, -1).some((_, index) => paths.has(segments.slice(0, index + 1).join('/'))))
      invalid();
  }
  return files;
}
