import { useSyncExternalStore } from 'react';

/** An `@Agent` token: atomic like a quote, but it reads (and sends) as inline `@Name` text. */
export interface ComposerMention {
  profileId: string;
  provider: string;
  name: string;
  model?: string | null;
  modelProvider?: string | null;
  effort?: string | null;
}

export interface ComposerQuoteItem {
  id: string;
  text: string;
  sourceTurnId?: string;
  sourceRole?: 'user' | 'assistant';
  /** Set for inline `@Agent` tokens; `text` is then `@Name`. */
  mention?: ComposerMention;
}

export function isMentionQuote(quote: ComposerQuoteItem): boolean {
  return !!quote.mention;
}

export function mentionQuoteItem(id: string, mention: ComposerMention): ComposerQuoteItem {
  return { id, text: '@' + mention.name, mention };
}

export interface SelectionQuoteCapture {
  text: string;
  turnId?: string;
  role?: 'user' | 'assistant';
}

export type ComposerSegment =
  | { type: 'text'; text: string }
  | { type: 'quote'; quote: ComposerQuoteItem };

export type ParsedUserMessageSegment =
  | { type: 'text'; text: string }
  | { type: 'quote'; text: string };

export interface ComposerSelectionRange {
  start: number;
  end: number;
}

export const MAX_COMPOSER_QUOTES = 12;
export const MAX_QUOTE_TEXT_CHARS = 12000;
export const COMPOSER_SEGMENTS_MIME = 'application/x-crossnode-composer-segments';

export const QUOTE_AND_SIDE_QUESTION_PROVIDERS = new Set([
  'antigravity',
  'claude',
  'codex',
  'dsh',
  'minimax',
  'zcode',
  'grok',
  'hermes',
]);

/** Enabled for all primary Crossnode Agent providers (Antigravity, Claude, Codex, DeepSeek, MiniMax, ZCode, Grok, Hermes). */
export function supportsQuoteAndSideQuestion(provider: string | null | undefined): boolean {
  return Boolean(provider && QUOTE_AND_SIDE_QUESTION_PROVIDERS.has(provider));
}

/** Backwards-compatible alias for `supportsQuoteAndSideQuestion`. */
export function supportsAgcQuoteAndSideQuestion(provider: string | null | undefined): boolean {
  return supportsQuoteAndSideQuestion(provider);
}

export function normalizeQuoteText(raw: string, maxChars = MAX_QUOTE_TEXT_CHARS): string {
  const normalized = raw
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!normalized) return '';
  return normalized.length <= maxChars ? normalized : normalized.slice(0, maxChars).trimEnd() + '…';
}

export function quoteSingleLinePreview(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Truncates a single-line quote preview to a compact inline display width (counting wide/CJK
 * glyphs as 2 units and narrow glyphs as 1) so inline quote tokens hug their ellipsis cleanly
 * with zero trailing dead space while CSS max-width handles even narrower containers.
 */
export function quoteInlinePreview(text: string, maxUnits = 50): string {
  const single = quoteSingleLinePreview(text);
  let units = 0;
  let out = '';
  for (const ch of single) {
    const cp = ch.codePointAt(0) ?? 0;
    const weight = cp > 0x2e80 ? 2 : 1;
    if (units + weight > maxUnits) {
      return out.trimEnd() + '…';
    }
    out += ch;
    units += weight;
  }
  return single;
}

export function quoteHasMultiLineOrLongText(text: string, threshold = 48): boolean {
  return text.includes('\n') || quoteSingleLinePreview(text).length > threshold;
}

function formatBlockquote(text: string): string {
  return text
    .split('\n')
    .map((line) => (line.length > 0 ? `> ${line}` : '>'))
    .join('\n');
}

/**
 * Formats one or more composer quotes + user message into a clean Markdown blockquote prefix.
 * Blank lines inside a single quote become bare `>` lines so multiple quotes stay distinct.
 */
export function formatQuotedMessage(
  quotes: readonly Pick<ComposerQuoteItem, 'text'>[],
  message: string,
): string {
  const blocks = quotes
    .map((item) => normalizeQuoteText(item.text))
    .filter((text) => text.length > 0)
    .map(formatBlockquote);
  const trimmedMessage = message.trim();
  if (!blocks.length) return trimmedMessage;
  const prefix = blocks.join('\n\n');
  return trimmedMessage ? `${prefix}\n\n${trimmedMessage}` : prefix;
}

/**
 * Normalizes an inline composer document: converts CRLF/CR to LF, strips empty text runs,
 * merges adjacent text runs, and drops empty quotes.
 */
export function normalizeComposerSegments(segments: readonly ComposerSegment[]): ComposerSegment[] {
  const out: ComposerSegment[] = [];
  for (const seg of segments) {
    if (seg.type === 'text') {
      const text = seg.text.replace(/\r\n?/g, '\n');
      if (!text) continue;
      const prev = out.at(-1);
      if (prev?.type === 'text') {
        prev.text += text;
      } else {
        out.push({ type: 'text', text });
      }
    } else {
      const text = normalizeQuoteText(seg.quote.text);
      if (!text) continue;
      out.push({
        type: 'quote',
        quote: text === seg.quote.text ? seg.quote : { ...seg.quote, text },
      });
    }
  }
  return out;
}

export function composerSegmentsEqual(
  a: readonly ComposerSegment[],
  b: readonly ComposerSegment[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (left.type !== right.type) return false;
    if (left.type === 'text' && right.type === 'text') {
      if (left.text !== right.text) return false;
    } else if (left.type === 'quote' && right.type === 'quote') {
      if (left.quote.id !== right.quote.id || left.quote.text !== right.quote.text) return false;
      const lm = left.quote.mention;
      const rm = right.quote.mention;
      if (Boolean(lm) !== Boolean(rm)) return false;
      if (
        lm &&
        rm &&
        (lm.profileId !== rm.profileId ||
          lm.provider !== rm.provider ||
          lm.name !== rm.name ||
          (lm.model ?? null) !== (rm.model ?? null) ||
          (lm.modelProvider ?? null) !== (rm.modelProvider ?? null) ||
          (lm.effort ?? null) !== (rm.effort ?? null))
      ) {
        return false;
      }
    }
  }
  return true;
}

/** Model length where each text UTF-16 code unit counts as 1 and each atomic quote counts as 1. */
export function composerSegmentsLength(segments: readonly ComposerSegment[]): number {
  let total = 0;
  for (const seg of segments) {
    total += seg.type === 'text' ? seg.text.length : 1;
  }
  return total;
}

/** Real quotes only; inline `@Agent` mentions are text-like and excluded. */
export function composerSegmentsQuotes(segments: readonly ComposerSegment[]): ComposerQuoteItem[] {
  const out: ComposerQuoteItem[] = [];
  for (const seg of segments) {
    if (seg.type === 'quote' && !seg.quote.mention) out.push(seg.quote);
  }
  return out;
}

/** Every atomic item (quotes and `@Agent` mentions), e.g. to resolve DOM tokens back to items. */
export function composerSegmentsAtoms(segments: readonly ComposerSegment[]): ComposerQuoteItem[] {
  const out: ComposerQuoteItem[] = [];
  for (const seg of segments) {
    if (seg.type === 'quote') out.push(seg.quote);
  }
  return out;
}

/** Inline `@Agent` mentions in document order, preserving any user-chosen model/effort overrides. */
export function composerSegmentsMentions(segments: readonly ComposerSegment[]): ComposerMention[] {
  const out: ComposerMention[] = [];
  for (const seg of segments) {
    if (seg.type === 'quote' && seg.quote.mention) out.push(seg.quote.mention);
  }
  return out;
}

/** Prose as read: text runs plus `@Name` for mentions; quotes are omitted. */
export function composerSegmentsPlainText(segments: readonly ComposerSegment[]): string {
  let out = '';
  for (const seg of segments) {
    if (seg.type === 'text') out += seg.text;
    else if (seg.quote.mention) out += seg.quote.text;
  }
  return out;
}

/** Text aligned with model offsets: every atomic item is one U+FFFC character. */
export function composerSegmentsModelText(segments: readonly ComposerSegment[]): string {
  let out = '';
  for (const seg of segments) out += seg.type === 'text' ? seg.text : '￼';
  return out;
}

/** Mentions become plain `@Name` text so only real quotes keep block semantics. */
function mentionsAsText(segments: readonly ComposerSegment[]): ComposerSegment[] {
  return segments.map((seg) =>
    seg.type === 'quote' && seg.quote.mention ? { type: 'text' as const, text: seg.quote.text } : seg,
  );
}

export function composerSegmentsHasContent(segments: readonly ComposerSegment[]): boolean {
  return segments.some((seg) => seg.type === 'quote' || seg.text.trim().length > 0);
}

export function composerSegmentsHasRawContent(segments: readonly ComposerSegment[]): boolean {
  return segments.some((seg) => seg.type === 'quote' || seg.text.length > 0);
}

/** Returns the quote immediately at model offset `offset` (i.e. occupying [offset, offset + 1)), if any. */
export function quoteAtModelOffset(
  segments: readonly ComposerSegment[],
  offset: number,
): ComposerQuoteItem | null {
  if (offset < 0) return null;
  let pos = 0;
  for (const seg of segments) {
    if (seg.type === 'quote') {
      if (offset === pos) return seg.quote;
      pos += 1;
    } else {
      if (offset < pos + seg.text.length) return null;
      pos += seg.text.length;
    }
  }
  return null;
}

/** Slices a sub-range [start, end) of an inline composer document in model offsets. */
export function sliceComposerSegments(
  segments: readonly ComposerSegment[],
  start: number,
  end: number,
): ComposerSegment[] {
  const len = composerSegmentsLength(segments);
  const from = Math.max(0, Math.min(start, len));
  const to = Math.max(from, Math.min(end, len));
  if (from === to) return [];

  const out: ComposerSegment[] = [];
  let pos = 0;
  for (const seg of segments) {
    const segLen = seg.type === 'text' ? seg.text.length : 1;
    const segStart = pos;
    const segEnd = pos + segLen;
    pos = segEnd;
    if (segEnd <= from) continue;
    if (segStart >= to) break;
    if (seg.type === 'quote') {
      out.push(seg);
    } else {
      const sliceFrom = Math.max(0, from - segStart);
      const sliceTo = Math.min(seg.text.length, to - segStart);
      if (sliceTo > sliceFrom) {
        out.push({ type: 'text', text: seg.text.slice(sliceFrom, sliceTo) });
      }
    }
  }
  return normalizeComposerSegments(out);
}

function clampQuotesInSegments(
  segments: readonly ComposerSegment[],
  maxQuotes: number,
  caret: number,
): { segments: ComposerSegment[]; caret: number } {
  const quoteIndices: number[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg.type === 'quote' && !seg.quote.mention) quoteIndices.push(i);
  }
  if (quoteIndices.length <= maxQuotes) {
    return { segments: normalizeComposerSegments(segments), caret };
  }
  const dropCount = quoteIndices.length - maxQuotes;
  const dropSet = new Set(quoteIndices.slice(0, dropCount));
  let pos = 0;
  let adjustedCaret = caret;
  const kept: ComposerSegment[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const segLen = seg.type === 'text' ? seg.text.length : 1;
    if (dropSet.has(i)) {
      if (pos < caret) adjustedCaret = Math.max(0, adjustedCaret - segLen);
    } else {
      kept.push(seg);
    }
    pos += segLen;
  }
  return { segments: normalizeComposerSegments(kept), caret: adjustedCaret };
}

/** Replaces model range [start, end) with `inserted` segments and returns the updated document + caret. */
export function insertSegmentsAtRange(
  segments: readonly ComposerSegment[],
  inserted: readonly ComposerSegment[],
  range?: ComposerSelectionRange | null,
  options?: { maxLength?: number; maxQuotes?: number },
): { segments: ComposerSegment[]; caret: number } {
  const total = composerSegmentsLength(segments);
  const rawStart = range ? Math.max(0, Math.min(range.start, total)) : total;
  const rawEnd = range ? Math.max(rawStart, Math.min(range.end, total)) : rawStart;
  const before = sliceComposerSegments(segments, 0, rawStart);
  const after = sliceComposerSegments(segments, rawEnd, total);

  let cleanInserted = normalizeComposerSegments(inserted);
  if (options?.maxLength !== undefined) {
    const keptTextLen =
      composerSegmentsPlainText(before).length + composerSegmentsPlainText(after).length;
    let remaining = Math.max(0, options.maxLength - keptTextLen);
    const trimmed: ComposerSegment[] = [];
    for (const seg of cleanInserted) {
      if (seg.type === 'quote') {
        trimmed.push(seg);
      } else if (remaining > 0) {
        const piece = seg.text.slice(0, remaining);
        if (piece) trimmed.push({ type: 'text', text: piece });
        remaining -= piece.length;
      }
    }
    cleanInserted = normalizeComposerSegments(trimmed);
  }

  const insertedLen = composerSegmentsLength(cleanInserted);
  const combined = normalizeComposerSegments([...before, ...cleanInserted, ...after]);
  const nextCaret = rawStart + insertedLen;
  if (options?.maxQuotes !== undefined) {
    return clampQuotesInSegments(combined, options.maxQuotes, nextCaret);
  }
  return { segments: combined, caret: nextCaret };
}

/** Inserts an inline quote at `range` (or at the end when omitted), allowing duplicate quotes at distinct positions. */
export function insertQuoteIntoSegments(
  segments: readonly ComposerSegment[],
  quote: ComposerQuoteItem,
  range?: ComposerSelectionRange | null,
  maxQuotes = MAX_COMPOSER_QUOTES,
): { segments: ComposerSegment[]; caret: number } {
  const text = normalizeQuoteText(quote.text);
  if (!text) {
    const total = composerSegmentsLength(segments);
    return {
      segments: normalizeComposerSegments(segments),
      caret: range ? Math.max(0, Math.min(range.end, total)) : total,
    };
  }
  const normalizedQuote: ComposerQuoteItem =
    text === quote.text ? quote : { ...quote, text };
  return insertSegmentsAtRange(segments, [{ type: 'quote', quote: normalizedQuote }], range, {
    maxQuotes,
  });
}

/** Removes a specific quote by ID and returns the updated document + caret position where it stood. */
export function removeQuoteFromSegments(
  segments: readonly ComposerSegment[],
  quoteId: string,
): { segments: ComposerSegment[]; caret: number | null } {
  let pos = 0;
  let removedAt: number | null = null;
  const next: ComposerSegment[] = [];
  for (const seg of segments) {
    if (seg.type === 'quote' && seg.quote.id === quoteId && removedAt === null) {
      removedAt = pos;
      continue;
    }
    next.push(seg);
    pos += seg.type === 'text' ? seg.text.length : 1;
  }
  return { segments: normalizeComposerSegments(next), caret: removedAt };
}

/**
 * Serializes an inline composer document into clean Markdown for sending/storage.
 * Text and quotes stay in their exact narrative order; each quote becomes a clean
 * Markdown blockquote block (`> ...`) separated from surrounding prose by blank lines.
 */
export function formatComposerSegments(segments: readonly ComposerSegment[]): string {
  const normalized = normalizeComposerSegments(mentionsAsText(segments));
  const hasQuote = normalized.some((seg) => seg.type === 'quote');
  if (!hasQuote) {
    return composerSegmentsPlainText(normalized).trim();
  }

  const parts: string[] = [];
  for (let i = 0; i < normalized.length; i++) {
    const seg = normalized[i]!;
    if (seg.type === 'quote') {
      const text = normalizeQuoteText(seg.quote.text);
      if (text) parts.push(formatBlockquote(text));
    } else {
      const prevIsQuote = i > 0 && normalized[i - 1]!.type === 'quote';
      const nextIsQuote = i + 1 < normalized.length && normalized[i + 1]!.type === 'quote';
      let chunk = seg.text;
      if (prevIsQuote || i === 0) chunk = chunk.replace(/^[ \t\n]+/, '');
      if (nextIsQuote || i === normalized.length - 1) chunk = chunk.replace(/[ \t\n]+$/, '');
      if (chunk.trim().length > 0) parts.push(chunk);
    }
  }
  return parts.join('\n\n');
}

/**
 * Extracts leading blockquote segments from a user message while keeping normal plain messages untouched.
 */
export function parseQuotedUserMessage(text: string): { quotes: string[]; body: string } {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (!normalized.startsWith('>')) return { quotes: [], body: text };

  const lines = normalized.split('\n');
  const quotes: string[] = [];
  let index = 0;

  while (index < lines.length && lines[index]!.startsWith('>')) {
    const chunk: string[] = [];
    while (index < lines.length && lines[index]!.startsWith('>')) {
      const line = lines[index]!;
      chunk.push(line.startsWith('> ') ? line.slice(2) : line.slice(1));
      index++;
    }
    const content = chunk.join('\n').trim();
    if (content) quotes.push(content);

    // Consume blank separator lines between quote blocks or before the body.
    let blankCount = 0;
    while (index < lines.length && lines[index]!.trim() === '') {
      blankCount++;
      index++;
    }
    if (blankCount === 0) break;
  }

  if (!quotes.length) return { quotes: [], body: text };
  return { quotes, body: lines.slice(index).join('\n').trim() };
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;

/**
 * Parses a sent user message into ordered text and blockquote segments while respecting fenced code
 * blocks. Standalone blockquote blocks (at start of message or after a blank line) become quote
 * segments so interleaved quotes render in their exact narrative position.
 */
export function parseQuotedMessageSegments(text: string): ParsedUserMessageSegment[] {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (!normalized.includes('>')) return [{ type: 'text', text }];

  const lines = normalized.split('\n');
  const segments: ParsedUserMessageSegment[] = [];
  let textLines: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let hasQuote = false;
  let index = 0;

  const flushText = (trimTrailingBlank: boolean) => {
    while (textLines.length && textLines[0]!.trim() === '' && segments.length > 0) {
      textLines.shift();
    }
    if (trimTrailingBlank) {
      while (textLines.length && textLines.at(-1)!.trim() === '') {
        textLines.pop();
      }
    }
    const joined = textLines.join('\n');
    textLines = [];
    if (joined) segments.push({ type: 'text', text: joined });
  };

  while (index < lines.length) {
    const line = lines[index]!;
    if (fenceChar) {
      textLines.push(line);
      const closeMatch = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      index++;
      continue;
    }

    const fenceMatch = line.match(FENCE_OPEN);
    if (fenceMatch) {
      fenceChar = fenceMatch[1]![0] as '`' | '~';
      fenceLen = fenceMatch[1]!.length;
      textLines.push(line);
      index++;
      continue;
    }

    const prevWasBoundary =
      index === 0 ||
      lines[index - 1]!.trim() === '' ||
      (segments.length > 0 && textLines.length === 0);

    if (prevWasBoundary && line.startsWith('>')) {
      const startIndex = index;
      const chunk: string[] = [];
      while (index < lines.length && lines[index]!.startsWith('>')) {
        const current = lines[index]!;
        chunk.push(current.startsWith('> ') ? current.slice(2) : current.slice(1));
        index++;
      }
      const nextIsBoundary = index === lines.length || lines[index]!.trim() === '';
      const content = chunk.join('\n').trim();
      if (content && nextIsBoundary) {
        flushText(true);
        segments.push({ type: 'quote', text: content });
        hasQuote = true;
        while (index < lines.length && lines[index]!.trim() === '') index++;
        continue;
      }
      // Not a clean standalone blockquote: keep original lines as plain text.
      for (let k = startIndex; k < index; k++) textLines.push(lines[k]!);
      continue;
    }

    textLines.push(line);
    index++;
  }

  flushText(false);
  if (!hasQuote) return [{ type: 'text', text }];
  return segments;
}

/**
 * Converts plain text or previously formatted quoted Markdown back into inline composer segments.
 * Used when restoring rewound messages or seeding drafts with quoted text.
 */
export function segmentsFromTextOrMarkdown(
  text: string,
  createQuoteId: () => string,
): ComposerSegment[] {
  if (!text) return [];
  const parsed = parseQuotedMessageSegments(text);
  const hasQuote = parsed.some((seg) => seg.type === 'quote');
  if (!hasQuote) return [{ type: 'text', text: text.replace(/\r\n?/g, '\n') }];
  const out: ComposerSegment[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const seg = parsed[i]!;
    if (seg.type === 'quote') {
      if (i > 0 && parsed[i - 1]!.type === 'text') {
        out.push({ type: 'text', text: ' ' });
      }
      out.push({ type: 'quote', quote: { id: createQuoteId(), text: seg.text } });
      if (i + 1 < parsed.length) {
        out.push({ type: 'text', text: parsed[i + 1]!.type === 'quote' ? ' ' : ' ' });
      }
    } else {
      out.push({ type: 'text', text: seg.text });
    }
  }
  return normalizeComposerSegments(out);
}

const EMPTY_DOC: readonly ComposerSegment[] = [];
const composerDocs = new Map<string, ComposerSegment[]>();

export function hasComposerDoc(key: string | null): boolean {
  return !!key && composerDocs.has(key);
}

export function readComposerDoc(key: string | null): readonly ComposerSegment[] {
  if (!key) return EMPTY_DOC;
  return composerDocs.get(key) ?? EMPTY_DOC;
}

export function writeComposerDoc(key: string | null, segments: readonly ComposerSegment[]): void {
  if (!key) return;
  const normalized = normalizeComposerSegments(segments);
  if (normalized.length) composerDocs.set(key, normalized);
  else composerDocs.delete(key);
}

export function clearComposerDoc(key: string | null): void {
  if (!key) return;
  composerDocs.delete(key);
}

/** Serializes structured inline composer segments (quotes + `@Agent` mention pills & model/effort overrides) for durable draft storage. */
export function serializeComposerDoc(segments: readonly ComposerSegment[]): string | null {
  const normalized = normalizeComposerSegments(segments);
  if (!normalized.some((seg) => seg.type === 'quote')) return null;
  return JSON.stringify(normalized);
}

/** Parses and validates a persisted composer document; returns `null` if missing or malformed. */
export function parseComposerDoc(raw: string | null | undefined): ComposerSegment[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const out: ComposerSegment[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') return null;
      const item = entry as Record<string, unknown>;
      if (item.type === 'text') {
        if (typeof item.text !== 'string') return null;
        out.push({ type: 'text', text: item.text });
        continue;
      }
      if (item.type === 'quote') {
        const q = item.quote;
        if (!q || typeof q !== 'object') return null;
        const qObj = q as Record<string, unknown>;
        if (typeof qObj.id !== 'string' || !qObj.id || typeof qObj.text !== 'string') return null;
        const quote: ComposerQuoteItem = {
          id: qObj.id,
          text: qObj.text,
          ...(typeof qObj.sourceTurnId === 'string' && qObj.sourceTurnId
            ? { sourceTurnId: qObj.sourceTurnId }
            : {}),
          ...(qObj.sourceRole === 'user' || qObj.sourceRole === 'assistant'
            ? { sourceRole: qObj.sourceRole }
            : {}),
        };
        if (qObj.mention !== undefined) {
          if (!qObj.mention || typeof qObj.mention !== 'object') return null;
          const m = qObj.mention as Record<string, unknown>;
          if (
            typeof m.profileId !== 'string' ||
            !m.profileId ||
            typeof m.provider !== 'string' ||
            !m.provider ||
            typeof m.name !== 'string' ||
            !m.name
          ) {
            return null;
          }
          quote.mention = {
            profileId: m.profileId,
            provider: m.provider,
            name: m.name,
            ...(typeof m.model === 'string' || m.model === null ? { model: m.model } : {}),
            ...(typeof m.modelProvider === 'string' || m.modelProvider === null
              ? { modelProvider: m.modelProvider }
              : {}),
            ...(typeof m.effort === 'string' || m.effort === null ? { effort: m.effort } : {}),
          };
        }
        out.push({ type: 'quote', quote });
        continue;
      }
      return null;
    }
    const normalized = normalizeComposerSegments(out);
    return normalized.length ? normalized : null;
  } catch {
    return null;
  }
}

const EMPTY_QUOTES: readonly ComposerQuoteItem[] = [];
const quoteDrafts = new Map<string, ComposerQuoteItem[]>();
const quoteListeners = new Map<string, Set<() => void>>();

function notifyQuoteListeners(key: string) {
  for (const listener of quoteListeners.get(key) ?? []) listener();
}

export function composerQuoteDraftKey(projectId: string, draftKey: string): string {
  return `${projectId}:${draftKey}`;
}

export function readComposerQuotes(key: string | null): readonly ComposerQuoteItem[] {
  if (!key) return EMPTY_QUOTES;
  return quoteDrafts.get(key) ?? EMPTY_QUOTES;
}

export function addComposerQuote(
  key: string,
  capture: SelectionQuoteCapture,
  id: string,
): ComposerQuoteItem | null {
  const text = normalizeQuoteText(capture.text);
  if (!text) return null;
  const current = quoteDrafts.get(key) ?? [];
  // Deduplicate identical quote text by promoting the latest entry.
  const deduped = current.filter((item) => item.text !== text);
  const item: ComposerQuoteItem = {
    id,
    text,
    ...(capture.turnId ? { sourceTurnId: capture.turnId } : {}),
    ...(capture.role ? { sourceRole: capture.role } : {}),
  };
  const next = [...deduped, item].slice(-MAX_COMPOSER_QUOTES);
  quoteDrafts.set(key, next);
  notifyQuoteListeners(key);
  return item;
}

export function removeComposerQuote(key: string, id: string): void {
  const current = quoteDrafts.get(key);
  if (!current?.length) return;
  const next = current.filter((item) => item.id !== id);
  if (next.length === current.length) return;
  if (next.length) quoteDrafts.set(key, next);
  else quoteDrafts.delete(key);
  notifyQuoteListeners(key);
}

export function clearComposerQuotes(key: string): void {
  if (!quoteDrafts.has(key)) return;
  quoteDrafts.delete(key);
  notifyQuoteListeners(key);
}

export function useComposerQuotes(key: string | null): readonly ComposerQuoteItem[] {
  return useSyncExternalStore(
    (onStoreChange) => {
      if (!key) return () => {};
      const listeners = quoteListeners.get(key) ?? new Set();
      listeners.add(onStoreChange);
      quoteListeners.set(key, listeners);
      return () => {
        listeners.delete(onStoreChange);
        if (!listeners.size) quoteListeners.delete(key);
      };
    },
    () => readComposerQuotes(key),
    () => EMPTY_QUOTES,
  );
}
