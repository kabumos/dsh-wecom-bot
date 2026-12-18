/** Text helpers shared by bridge replies and notifications. */

const encoder = new TextEncoder();

export const MAX_INBOUND_BYTES = 6000;
export const MAX_NOTICE_BYTES = 3500;
export const MAX_REPLY_BYTES = 4000;

export function byteLength(text: string): number {
  return encoder.encode(text).length;
}

/** Longest prefix within `maxBytes` UTF-8 bytes, never splitting a code point. */
export function limitBytes(text: string, maxBytes: number): string {
  if (byteLength(text) <= maxBytes) return text;
  const marker = '…';
  const budget = Math.max(0, maxBytes - byteLength(marker));
  let used = 0;
  let result = '';
  for (const char of text) {
    const size = byteLength(char);
    if (used + size > budget) break;
    used += size;
    result += char;
  }
  return result + marker;
}

/** Split text into UTF-8 byte-bounded chunks at safe Markdown boundaries.
 * Fenced code blocks are closed/reopened with the same fence; tables repeat
 * their header row; blockquotes and list items keep their container prefix;
 * overlong lines are only broken outside inline code/links/emphasis (code
 * lines are the exception and may break at any code point). */
export function splitMarkdownBytes(text: string, maxBytes: number): string[] {
  if (byteLength(text) <= maxBytes) return [text];
  const lines = splitMarkdownLines(text);
  const chunks: string[] = [];
  let chunk = '';
  let fence: FenceState | null = null;
  let table: TableState | null = null;
  let activeQuote: { depth: number; lazy: boolean } | null = null;
  let listItem: { depth: number; contentIndent: number } | null = null;

  const flush = () => {
    if (!chunk) return;
    let out = chunk;
    if (fence) out = out.replace(/(?:\r?\n)+$/, '') + fence.closeText;
    chunks.push(out);
    chunk = fence ? fence.opener : table ? table.header + table.separator : '';
  };

  const emitRawLine = (line: TextLine, startPrefix: string) => {
    const raw = line.text + line.newline;
    const full = () => (chunk === '' ? startPrefix + raw : raw);
    if (byteLength(chunk) + byteLength(full()) <= maxBytes) {
      chunk += full();
      return;
    }
    if (chunk) flush();
    if (byteLength(chunk) + byteLength(full()) <= maxBytes) {
      chunk += full();
      return;
    }
    // Overlong line: split at inline-safe boundaries.
    const budget = Math.max(1, maxBytes - byteLength(chunk === '' ? startPrefix : ''));
    const parts = splitInlineLine(line.text, budget);
    for (let index = 0; index < parts.length; index++) {
      const piece = parts[index] + (index === parts.length - 1 ? line.newline : '');
      if (byteLength(chunk) + byteLength((chunk === '' ? startPrefix : '') + piece) > maxBytes && chunk) flush();
      chunk += (chunk === '' ? startPrefix : '') + piece;
    }
  };

  const emitFenceLine = (line: TextLine) => {
    const active = fence!;
    const raw = line.text + line.newline;
    const tail = byteLength(active.closeText);
    if (byteLength(chunk) + byteLength(raw) + tail <= maxBytes) {
      chunk += raw;
      return;
    }
    if (chunk) flush();
    if (byteLength(chunk) + byteLength(raw) + tail <= maxBytes) {
      chunk += raw;
      return;
    }
    // A code line longer than a chunk: break at code points (allowed for code).
    const budget = Math.max(1, maxBytes - byteLength(active.opener) - tail);
    const parts = splitCodePoints(line.text, budget);
    for (let index = 0; index < parts.length; index++) {
      const piece = parts[index] + (index === parts.length - 1 ? line.newline : '');
      if (byteLength(chunk) + byteLength(piece) + tail > maxBytes && chunk && chunk !== active.opener) flush();
      chunk += piece;
    }
  };

  const emitTableRow = (line: TextLine) => {
    const raw = line.text + line.newline;
    if (byteLength(chunk) + byteLength(raw) <= maxBytes) {
      chunk += raw;
      return;
    }
    // A chunk that only carries the repeated table header should take at least
    // part of this row instead of being flushed empty.
    const headerOnly = table !== null && chunk === table.header + table.separator;
    if (chunk && !headerOnly) flush();
    if (byteLength(chunk) + byteLength(raw) <= maxBytes) {
      chunk += raw;
      return;
    }
    // The row alone (with its repeated header) exceeds a whole chunk: split it
    // into extra rows, padding the other columns with empty cells.
    const subs = splitTableRowLine(line, maxBytes - byteLength(chunk));
    if (!subs) {
      // Pathological: the row cannot be expressed within the budget. Drop the
      // table framing for this line rather than emitting a header-only chunk.
      const headerChunk = chunk === table!.header + table!.separator;
      table = null;
      if (headerChunk) chunk = '';
      else if (chunk) flush();
      emitRawLine(line, '');
      return;
    }
    for (const sub of subs) {
      if (byteLength(chunk) + byteLength(sub) > maxBytes && chunk) flush();
      chunk += sub;
    }
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];

    if (fence) {
      const current = fence;
      const stripped = stripQuotePrefix(line.text, current.quoteDepth);
      if (stripped === null) {
        fence = null;
        activeQuote = null;
        listItem = null;
      } else if (isClosingFence(stripped, current.char, current.len, current.openIndent + 3)) {
        const closeRaw = line.text + line.newline;
        if (byteLength(chunk) + byteLength(closeRaw) > maxBytes && chunk) flush();
        chunk += closeRaw;
        fence = null;
        activeQuote = current.quoteDepth > 0 ? { depth: current.quoteDepth, lazy: false } : null;
        continue;
      } else {
        emitFenceLine(line);
        continue;
      }
    }

    if (table) {
      const info = lineInfo(line.text);
      if (isTableRowLine(info, table.quoteDepth)) {
        emitTableRow(line);
        continue;
      }
      const depth = table.quoteDepth;
      table = null;
      if (depth > 0) {
        activeQuote = null;
        listItem = null;
      }
    }

    const info = lineInfo(line.text);
    const blank = info.content.trim() === '';

    if (info.quoteDepth > 0) {
      activeQuote = { depth: info.quoteDepth, lazy: !blank && !startsBlockLine(info) };
    } else if (activeQuote) {
      if (blank || !activeQuote.lazy || startsBlockLine(info)) activeQuote = null;
    }

    const marker = listMarkerOf(info);
    const effectiveDepth = activeQuote ? activeQuote.depth : 0;
    if (marker) {
      listItem = { depth: effectiveDepth, contentIndent: marker.contentIndent };
    } else if (listItem) {
      const current = listItem;
      if (effectiveDepth < current.depth) listItem = null;
      else if (blank) { /* blank lines may continue an item */ }
      else if (info.indent >= current.contentIndent) { /* nested content continues */ }
      else if (startsBlockLine(info)) listItem = null;
      else if (effectiveDepth !== current.depth) listItem = null;
    }

    let startPrefix = '';
    if (activeQuote && info.quoteDepth === 0) startPrefix += '> '.repeat(activeQuote.depth);
    if (listItem && !marker && !blank && info.indent < listItem.contentIndent) {
      startPrefix += ' '.repeat(listItem.contentIndent - info.indent);
    }

    const opener = fenceOpenerOf(info.content);
    if (opener) {
      const raw = line.text + line.newline;
      const closeOf = (prefix: string) => '\n' + prefix + info.rawPrefix + opener.char.repeat(opener.len);
      if (chunk && byteLength(chunk) + byteLength((startPrefix + raw)) + byteLength(closeOf(startPrefix)) > maxBytes) flush();
      const prefix = chunk === '' ? startPrefix : '';
      const openerText = prefix + raw;
      chunk += openerText;
      fence = {
        opener: openerText,
        closeText: closeOf(prefix),
        char: opener.char,
        len: opener.len,
        quoteDepth: info.quoteDepth,
        openIndent: info.indent,
      };
      activeQuote = info.quoteDepth > 0 ? { depth: info.quoteDepth, lazy: false } : null;
      continue;
    }

    if (index + 1 < lines.length && hasPipe(info.content) && !startsBlockLine(info)) {
      const nextLine = lines[index + 1];
      const nextInfo = lineInfo(nextLine.text);
      if (nextInfo.quoteDepth === info.quoteDepth && isTableDelimiter(nextInfo.content)) {
        const headerPiece = line.text + line.newline;
        const separatorPiece = nextLine.text + nextLine.newline;
        const headerBytes = byteLength(headerPiece) + byteLength(separatorPiece);
        if (headerBytes < maxBytes) {
          // Keep header, separator and the first row together when they fit
          // in one fresh chunk; otherwise start the table in a fresh chunk.
          let firstRowBytes = 0;
          if (index + 2 < lines.length && isTableRowLine(lineInfo(lines[index + 2].text), info.quoteDepth)) {
            firstRowBytes = byteLength(lines[index + 2].text + lines[index + 2].newline);
          }
          if (chunk && byteLength(chunk) + headerBytes + firstRowBytes > maxBytes) flush();
          if (byteLength(chunk) + headerBytes > maxBytes && chunk) flush();
          chunk += headerPiece + separatorPiece;
          table = { header: headerPiece, separator: separatorPiece, quoteDepth: info.quoteDepth };
          index += 1;
          continue;
        }
      }
    }

    if (marker) {
      const itemBytes = measureListItemBytes(lines, index, info, marker.contentIndent);
      if (itemBytes <= maxBytes && chunk && byteLength(chunk) + itemBytes > maxBytes) flush();
    }

    emitRawLine(line, startPrefix);
  }

  if (chunk) {
    if (fence) chunk = chunk.replace(/(?:\r?\n)+$/, '') + fence.closeText;
    chunks.push(chunk);
  }
  return chunks;
}

interface TextLine {
  readonly text: string;
  readonly newline: string;
}

interface LineInfo {
  readonly rawPrefix: string;
  readonly quoteDepth: number;
  readonly indent: number;
  readonly content: string;
}

interface FenceState {
  readonly opener: string;
  readonly closeText: string;
  readonly char: string;
  readonly len: number;
  readonly quoteDepth: number;
  readonly openIndent: number;
}

interface TableState {
  readonly header: string;
  readonly separator: string;
  readonly quoteDepth: number;
}

const LIST_ITEM_RE = /^([-*+]|\d{1,9}[.)])([ \t]+)/;
const THEMATIC_BREAK_RE = /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/;

function splitMarkdownLines(text: string): TextLine[] {
  const parts = text.split('\n');
  return parts.map((part, index) => {
    if (index >= parts.length - 1) return { text: part, newline: '' };
    if (part.endsWith('\r')) return { text: part.slice(0, -1), newline: '\r\n' };
    return { text: part, newline: '\n' };
  });
}

function lineInfo(text: string): LineInfo {
  let rest = text;
  let quoteDepth = 0;
  for (;;) {
    const quote = /^ {0,3}> ?/.exec(rest);
    if (!quote) break;
    rest = rest.slice(quote[0].length);
    quoteDepth++;
  }
  const indent = /^[ \t]*/.exec(rest)![0].length;
  const content = rest.slice(indent);
  return {
    rawPrefix: text.slice(0, text.length - content.length),
    quoteDepth,
    indent,
    content,
  };
}

function stripQuotePrefix(text: string, depth: number): string | null {
  let rest = text;
  for (let count = 0; count < depth; count++) {
    const quote = /^ {0,3}> ?/.exec(rest);
    if (!quote) return null;
    rest = rest.slice(quote[0].length);
  }
  return rest;
}

function fenceOpenerOf(content: string): { char: string; len: number } | null {
  const match = /^(`{3,}|~{3,})(.*)$/.exec(content);
  if (!match) return null;
  if (match[1][0] === '`' && match[2].includes('`')) return null;
  return { char: match[1][0], len: match[1].length };
}

function isClosingFence(text: string, char: string, len: number, maxIndent: number): boolean {
  const match = /^([ \t]*)(`{3,}|~{3,})[ \t]*$/.exec(text);
  if (!match) return false;
  return match[2][0] === char && match[2].length >= len && match[1].length <= maxIndent;
}

function listMarkerOf(info: LineInfo): { contentIndent: number } | null {
  const trimmed = info.content.trimEnd();
  if (THEMATIC_BREAK_RE.test(trimmed)) return null;
  const match = LIST_ITEM_RE.exec(info.content);
  if (!match) return null;
  const spaces = match[2].length > 4 ? 1 : match[2].length;
  return { contentIndent: info.indent + match[1].length + spaces };
}

function startsBlockLine(info: LineInfo): boolean {
  const content = info.content;
  const trimmed = content.trim();
  if (!trimmed) return false;
  if (/^#{1,6}(?:[ \t]|$)/.test(content)) return true;
  if (THEMATIC_BREAK_RE.test(trimmed)) return true;
  if (LIST_ITEM_RE.test(content)) return true;
  if (fenceOpenerOf(content)) return true;
  return false;
}

function isTableDelimiter(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed.includes('|')) return false;
  return /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?$/.test(trimmed);
}

function hasPipe(text: string): boolean {
  let index = 0;
  const length = text.length;
  while (index < length) {
    const char = text[index];
    if (char === '\\') { index += 2; continue; }
    if (char === '`') {
      let end = index;
      while (end < length && text[end] === '`') end++;
      const run = end - index;
      let scan = end;
      let close = -1;
      while (scan < length) {
        if (text[scan] !== '`') { scan++; continue; }
        let next = scan;
        while (next < length && text[next] === '`') next++;
        if (next - scan === run) { close = next; break; }
        scan = next;
      }
      if (close < 0) return false;
      index = close;
      continue;
    }
    if (char === '|') return true;
    index++;
  }
  return false;
}

function isTableRowLine(info: LineInfo, quoteDepth: number): boolean {
  if (info.quoteDepth !== quoteDepth) return false;
  if (!info.content.trim()) return false;
  if (startsBlockLine(info)) return false;
  return hasPipe(info.content);
}

function measureListItemBytes(
  lines: readonly TextLine[],
  start: number,
  startInfo: LineInfo,
  contentIndent: number,
): number {
  let bytes = byteLength(lines[start].text + lines[start].newline);
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index];
    const info = lineInfo(line.text);
    if (info.quoteDepth < startInfo.quoteDepth) break;
    if (info.content.trim() === '') {
      let next = index + 1;
      while (next < lines.length && lineInfo(lines[next].text).content.trim() === '') next++;
      if (next >= lines.length) break;
      const nextInfo = lineInfo(lines[next].text);
      const nextMarker = listMarkerOf(nextInfo);
      if (nextMarker) {
        if (nextInfo.quoteDepth === startInfo.quoteDepth && nextInfo.indent <= startInfo.indent) break;
      } else if (nextInfo.quoteDepth === startInfo.quoteDepth && nextInfo.indent < contentIndent) {
        break;
      }
      bytes += byteLength(line.text + line.newline);
      continue;
    }
    const marker = listMarkerOf(info);
    if (marker) {
      if (info.quoteDepth === startInfo.quoteDepth && info.indent <= startInfo.indent) break;
      bytes += byteLength(line.text + line.newline);
      continue;
    }
    if (info.indent >= contentIndent) {
      bytes += byteLength(line.text + line.newline);
      continue;
    }
    if (info.quoteDepth === startInfo.quoteDepth && !startsBlockLine(info)) {
      bytes += byteLength(line.text + line.newline);
      continue;
    }
    break;
  }
  return bytes;
}

function splitCodePoints(text: string, maxBytes: number): string[] {
  const parts: string[] = [];
  let current = '';
  for (const char of text) {
    if (current && byteLength(current) + byteLength(char) > maxBytes) {
      parts.push(current);
      current = '';
    }
    current += char;
  }
  if (current || parts.length === 0) parts.push(current);
  return parts;
}

/** Ranges that must not be broken apart when splitting one long line. */
function protectedSpans(line: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const length = line.length;
  for (let index = 0; index < length;) {
    if (line[index] !== '`') { index++; continue; }
    let end = index;
    while (end < length && line[end] === '`') end++;
    const run = end - index;
    let scan = end;
    let close = -1;
    while (scan < length) {
      if (line[scan] !== '`') { scan++; continue; }
      let next = scan;
      while (next < length && line[next] === '`') next++;
      if (next - scan === run) { close = next; break; }
      scan = next;
    }
    spans.push([index, close >= 0 ? close : length]);
    index = close >= 0 ? close : length;
  }
  const patterns = [
    /!?\[[^\]]*\]\([^)]*\)/g,
    /\*\*[^*\n]+\*\*/g,
    /__[^_\n]+__/g,
    /~~[^~\n]+~~/g,
    /(?<![\w*])\*[^*\n]+\*(?!\*)/g,
    /(?<![\w_])_[^_\n]+_(?![\w_])/g,
  ];
  for (const pattern of patterns) {
    for (const match of line.matchAll(pattern)) {
      const start = match.index ?? 0;
      spans.push([start, start + match[0].length]);
    }
  }
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push([span[0], span[1]]);
  }
  return merged;
}

function splitInlineLine(text: string, maxBytes: number): string[] {
  const spans = protectedSpans(text);
  const tokens: string[] = [];
  const pushGap = (gap: string) => {
    for (const match of gap.matchAll(/\S+[ \t]*|[ \t]+/g)) tokens.push(match[0]);
  };
  let position = 0;
  for (const [start, end] of spans) {
    if (start > position) pushGap(text.slice(position, start));
    tokens.push(text.slice(start, end));
    position = end;
  }
  if (position < text.length) pushGap(text.slice(position));
  const parts: string[] = [];
  let current = '';
  const flush = () => {
    if (current) { parts.push(current); current = ''; }
  };
  for (const token of tokens) {
    if (byteLength(current) + byteLength(token) <= maxBytes) {
      current += token;
      continue;
    }
    flush();
    if (byteLength(token) <= maxBytes) {
      current = token;
      continue;
    }
    // A single protected/atomic token larger than a chunk: fall back to code points.
    for (const char of token) {
      if (current && byteLength(current) + byteLength(char) > maxBytes) flush();
      current += char;
    }
  }
  flush();
  return parts;
}

function parseRowCells(content: string): string[] | null {
  const cells: string[] = [];
  let current = '';
  let index = 0;
  const length = content.length;
  while (index < length) {
    const char = content[index];
    if (char === '\\' && index + 1 < length) {
      current += content.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (char === '`') {
      let end = index;
      while (end < length && content[end] === '`') end++;
      const run = end - index;
      let scan = end;
      let close = -1;
      while (scan < length) {
        if (content[scan] !== '`') { scan++; continue; }
        let next = scan;
        while (next < length && content[next] === '`') next++;
        if (next - scan === run) { close = next; break; }
        scan = next;
      }
      if (close >= 0) { current += content.slice(index, close); index = close; }
      else { current += content.slice(index, end); index = end; }
      continue;
    }
    if (char === '|') {
      cells.push(current);
      current = '';
      index++;
      continue;
    }
    current += char;
    index++;
  }
  cells.push(current);
  if (content.trimStart().startsWith('|')) cells.shift();
  const endTrim = content.trimEnd();
  if (endTrim.endsWith('|')) {
    let backslashes = 0;
    for (let scan = endTrim.length - 2; scan >= 0 && endTrim[scan] === '\\'; scan--) backslashes++;
    if (backslashes % 2 === 0) cells.pop();
  }
  if (cells.length === 0) return null;
  return cells;
}

/** Re-flow one table row that cannot fit with the repeated header: cells are
 * split into extra rows, keeping the column count (empty cells as padding). */
function splitTableRowLine(line: TextLine, available: number): string[] | null {
  const info = lineInfo(line.text);
  const cells = parseRowCells(info.content);
  if (!cells) return null;
  const columns = cells.length;
  const newline = line.newline || '\n';
  const newlineBytes = byteLength(newline);
  const render = (row: readonly string[]) => `${info.rawPrefix}| ${row.join(' | ')} |`;
  const empty = new Array<string>(columns).fill('');
  const base = byteLength(render(empty));
  if (base + newlineBytes > available) return null;
  const fits = (row: readonly string[]) => byteLength(render(row)) + newlineBytes <= available;
  const rows: string[][] = [];
  let current = new Array<string>(columns).fill('');
  for (let column = 0; column < columns; column++) {
    const cell = cells[column].trim();
    const trial = [...current];
    trial[column] = cell;
    if (fits(trial)) { current = trial; continue; }
    if (current.some(value => value !== '')) {
      rows.push(current);
      current = new Array<string>(columns).fill('');
    }
    current[column] = cell;
    if (fits(current)) continue;
    current[column] = '';
    const budget = available - newlineBytes - base;
    if (budget < 1) return null;
    for (const piece of splitInlineLine(cell, budget)) {
      const row = new Array<string>(columns).fill('');
      row[column] = piece;
      if (byteLength(render(row)) + newlineBytes > available) return null;
      rows.push(row);
    }
  }
  if (current.some(value => value !== '')) rows.push(current);
  return rows.map((row, index) => render(row) + (index < rows.length - 1 ? newline : line.newline));
}

/** Cut `text` into pieces of at most `budget` UTF-8 bytes on code-point boundaries, ignoring Markdown. */
function hardSplitBytes(text: string, budget: number): string[] {
  const pieces: string[] = [];
  let current = '';
  let bytes = 0;
  for (const char of text) {
    const size = byteLength(char);
    if (bytes + size > budget) {
      pieces.push(current);
      current = '';
      bytes = 0;
    }
    current += char;
    bytes += size;
  }
  if (current) pieces.push(current);
  return pieces;
}

/** Split one outgoing message into several WeCom messages. Each chunk carries
 * a `（i/n）` prefix; a message that already fits is returned unchanged. */
export function splitMessage(text: string, maxBytes: number): string[] {
  if (byteLength(text) <= maxBytes) return [text];
  const budget = Math.max(128, maxBytes - 16);
  // Pathological input (e.g. a 200 kB run of backticks or deeply nested quote
  // markers) can defeat the Markdown-aware split; never emit an oversized chunk.
  const parts = splitMarkdownBytes(text, budget).flatMap(part => byteLength(part) > budget ? hardSplitBytes(part, budget) : [part]);
  if (parts.length <= 1) return parts;
  return parts.map((part, index) => `（${index + 1}/${parts.length}）\n${part}`);
}

/** Escape Markdown so untrusted text renders literally in WeCom. */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}\[\]()#+.!>|~-]/g, '\\$&');
}

/** A Markdown-safe, length-bounded fragment of untrusted text. */
export function plain(text: string, maxBytes = MAX_NOTICE_BYTES): string {
  return limitBytes(escapeMarkdown(text), maxBytes);
}

export function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').trim();
}

/** DSH Session ids all share this marker, so a naive `slice(0, N)` shows the
 * same characters for every Session — both helpers below skip it first. */
const SESSION_ID_PREFIX = 'session-';

function splitSessionId(id: string): { readonly prefix: string; readonly rest: string } {
  return id.startsWith(SESSION_ID_PREFIX)
    ? { prefix: SESSION_ID_PREFIX, rest: id.slice(SESSION_ID_PREFIX.length) }
    : { prefix: '', rest: id };
}

/** A short, ellipsis-trimmed fragment for display (`/session` rows). Not
 * guaranteed to be a valid {@link SessionDirectory.resolve} prefix. */
export function shortId(id: string): string {
  const { prefix, rest } = splitSessionId(id);
  return `${prefix}${rest.length > 10 ? `${rest.slice(0, 10)}…` : rest}`;
}

/** Short display code derived from the Session UUID: the first characters of
 * the suffix after the shared `session-` marker. DSH creates Session ids as
 * `session-<UUID>`, so this is the first 8 hex digits — like a short Git hash. */
export function sessionCode(id: string, visibleChars = 8): string {
  const { rest } = splitSessionId(id);
  return rest.slice(0, visibleChars);
}

/** A plain (no ellipsis) Session id prefix long enough to resolve uniquely
 * through {@link SessionDirectory.resolve} (≥ 6 chars past a shared marker) —
 * safe to paste after `/session`, and what {@link extractSessionPointer} looks
 * for inside a WeCom "quote" (reply-to) reference. The default stays short
 * and is the same prefix shown as the 8-character {@link sessionCode}. */
export function sessionToken(id: string, visibleChars = 8): string {
  const { prefix, rest } = splitSessionId(id);
  return `${prefix}${rest.slice(0, visibleChars)}`;
}

// Session ids use only ASCII letters, digits, "-" and "_"; the class below
// stops at the first other character (Chinese punctuation included — `\S`
// alone would swallow it, since it matches any non-whitespace character).
// The legacy `/use` form is still parsed: notices sent before the rename stay
// quotable across an upgrade, even though `/use` itself is retired.
const SESSION_POINTER_RE = /(?:定位码|\/use)\s+([\w-]{1,80})/;

/** Recovers the {@link sessionToken} embedded in a notice's "quote this
 * message to jump back here" hint, from the quoted text WeCom echoes back
 * on a reply. `undefined` when the quoted text carries no such hint. */
export function extractSessionPointer(quotedText: string): string | undefined {
  return SESSION_POINTER_RE.exec(quotedText)?.[1];
}

export const UNTITLED_SESSION = '未命名会话';

export function displayTitle(title: string | null | undefined): string {
  return title?.trim() ? oneLine(title) : UNTITLED_SESSION;
}

/** Bounded identifier without control characters, as WeCom IDs are. */
export function validIdentifier(value: unknown, maxBytes = 256): value is string {
  return typeof value === 'string' && Boolean(value.trim())
    && byteLength(value) <= maxBytes && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
}

/** Shorten a home-directory prefix for display: /Users/me/x → ~/x. */
export function displayPath(path: string | undefined): string {
  return (path ?? '').replace(/^(\/Users|\/home)\/[^/]+(?=\/|$)/, '~').replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/, '~');
}

/** Compact token count: 812, 12.3k, 200k, 1.2M. */
export function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '0';
  if (value < 1000) return String(Math.round(value));
  if (value < 100_000) return `${(value / 1000).toFixed(1)}k`;
  if (value < 1_000_000) return `${Math.round(value / 1000)}k`;
  return `${(value / 1_000_000).toFixed(1)}M`;
}

/** `12.3k / 200k（6%）`, or the bare used count when no window is known. */
export function formatContext(used: number, window: number | undefined): string {
  const tokens = formatTokens(used);
  if (!window) return tokens;
  return `${tokens} / ${formatTokens(window)}（${Math.round((used / window) * 100)}%）`;
}

export function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}
