import type { PromptContentPart } from '../dsh.js';
import type { InboundFile } from './inbound.js';

/**
 * WeCom file messages arrive as an encrypted `url` and per-link `aeskey`.
 * The SDK downloads and decrypts them; this module enforces the bridge's own
 * size budget, cleans the display name, performs a small static safety check,
 * and stages the bytes with DSH's `fileUploads` service so the prompt only
 * carries the returned receipt.
 */

/** The bridge caps a single inbound file well below WeCom's 100 MB callback limit. */
export const MAX_INBOUND_FILE_BYTES = 20 * 1024 * 1024;

const MAX_FILE_NAME_CHARS = 120;
const CONTEXT_FILE_KINDS = ['pe', 'elf', 'macho'] as const;

export interface FileDownloadClient {
  downloadFile?(url: string, aesKey?: string): Promise<{ readonly buffer?: unknown; readonly filename?: unknown }>;
}

export interface FileUploadsService {
  uploadStream?(request: {
    readonly sessionId: string;
    readonly data: AsyncIterable<Uint8Array>;
    readonly name?: string;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly receiptId?: unknown }>;
}

export type FileKind =
  | 'pe' | 'elf' | 'macho' | 'ole' | 'pdf' | 'zip' | 'rar' | '7z' | 'gzip'
  | 'png' | 'jpeg' | 'gif' | 'webp' | 'unknown';

const KIND_LABEL: Record<FileKind, string> = {
  pe: 'PE 可执行程序（Windows）',
  elf: 'ELF 可执行程序',
  macho: 'Mach-O 可执行程序',
  ole: 'OLE 复合文档（旧版 Office/安装包）',
  pdf: 'PDF 文档',
  zip: 'ZIP 压缩包',
  rar: 'RAR 压缩包',
  '7z': '7-Zip 压缩包',
  gzip: 'GZIP 压缩包',
  png: 'PNG 图片',
  jpeg: 'JPEG 图片',
  gif: 'GIF 图片',
  webp: 'WebP 图片',
  unknown: '未知类型',
};

const KINDS_BY_EXTENSION: Readonly<Record<string, readonly FileKind[]>> = {
  pdf: ['pdf'], png: ['png'], jpg: ['jpeg'], jpeg: ['jpeg'], gif: ['gif'], webp: ['webp'],
  zip: ['zip'], docx: ['zip'], xlsx: ['zip'], pptx: ['zip'], odt: ['zip'], ods: ['zip'], odp: ['zip'],
  jar: ['zip'], apk: ['zip'], epub: ['zip'],
  rar: ['rar'], '7z': ['7z'], gz: ['gzip'], tgz: ['gzip'],
  doc: ['ole'], xls: ['ole'], ppt: ['ole'], msg: ['ole'], msi: ['ole'], vsd: ['ole'], pub: ['ole'],
  exe: ['pe'], dll: ['pe'], sys: ['pe'], scr: ['pe'], com: ['pe'], cpl: ['pe'], ocx: ['pe'],
  so: ['elf'], elf: ['elf'], dylib: ['macho'],
};

const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'json', 'jsonl', 'csv', 'tsv', 'xml', 'yaml', 'yml', 'log', 'ini', 'conf', 'cfg',
  'toml', 'rtf', 'css', 'html', 'htm', 'xhtml', 'svg',
]);

const EXECUTABLE_EXTENSIONS = new Set([
  'exe', 'dll', 'sys', 'scr', 'com', 'cpl', 'ocx', 'msi', 'msp', 'mst', 'lnk', 'reg', 'inf',
  'bat', 'cmd', 'pif', 'ps1', 'psm1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'hta',
  'jar', 'apk', 'dmg', 'app', 'sh', 'bash', 'zsh', 'ksh', 'py', 'pyw', 'pl', 'rb', 'php', 'cgi',
]);

const ACTIVE_CONTENT_EXTENSIONS = new Set(['html', 'htm', 'xhtml', 'svg']);
const MACRO_EXTENSIONS = new Set(['docm', 'xlsm', 'pptm', 'xlam', 'dotm', 'xlsb', 'xltm', 'ppam', 'sldm']);
const LEGACY_OFFICE_EXTENSIONS = new Set(['doc', 'xls', 'ppt', 'dot', 'xlt', 'pot']);
const ARCHIVE_EXTENSIONS = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'cab', 'iso']);

export class FileInputError extends Error {
  constructor(readonly userMessage: string) {
    super(userMessage);
    this.name = 'FileInputError';
  }
}

export interface DownloadedFile {
  readonly name: string;
  readonly buffer: Buffer;
  readonly bytes: number;
  /** Static-check warnings; empty when nothing obvious was found. */
  readonly risks: readonly string[];
}

function startsWith(buffer: Buffer, bytes: readonly number[]): boolean {
  if (buffer.length < bytes.length) return false;
  for (let index = 0; index < bytes.length; index++) if (buffer[index] !== bytes[index]) return false;
  return true;
}

function ascii(buffer: Buffer, offset: number, text: string): boolean {
  return buffer.length >= offset + text.length
    && buffer.subarray(offset, offset + text.length).toString('ascii') === text;
}

/** Identify a few common container formats from magic bytes. */
export function detectFileKind(buffer: Buffer): FileKind {
  if (buffer.length >= 2 && buffer[0] === 0x4d && buffer[1] === 0x5a) return 'pe';
  if (startsWith(buffer, [0x7f, 0x45, 0x4c, 0x46])) return 'elf';
  if (startsWith(buffer, [0xfe, 0xed, 0xfa, 0xce]) || startsWith(buffer, [0xfe, 0xed, 0xfa, 0xcf])
    || startsWith(buffer, [0xce, 0xfa, 0xed, 0xfe]) || startsWith(buffer, [0xcf, 0xfa, 0xed, 0xfe])
    || startsWith(buffer, [0xca, 0xfe, 0xba, 0xbe]) || startsWith(buffer, [0xbe, 0xba, 0xfe, 0xca])) return 'macho';
  if (startsWith(buffer, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return 'ole';
  if (ascii(buffer, 0, '%PDF-')) return 'pdf';
  if (startsWith(buffer, [0x50, 0x4b, 0x03, 0x04]) || startsWith(buffer, [0x50, 0x4b, 0x05, 0x06])
    || startsWith(buffer, [0x50, 0x4b, 0x07, 0x08])) return 'zip';
  if (startsWith(buffer, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07])) return 'rar';
  if (startsWith(buffer, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return '7z';
  if (startsWith(buffer, [0x1f, 0x8b])) return 'gzip';
  if (startsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (startsWith(buffer, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (ascii(buffer, 0, 'GIF87a') || ascii(buffer, 0, 'GIF89a')) return 'gif';
  if (ascii(buffer, 0, 'RIFF') && ascii(buffer, 8, 'WEBP')) return 'webp';
  return 'unknown';
}

function leafName(value: string): string {
  return value.replace(/\\/g, '/').split('/').pop() ?? '';
}

function withoutExtension(value: string): string {
  const dot = value.lastIndexOf('.');
  return dot > 0 ? value.slice(0, dot) : value;
}

function extensionOf(name: string): string {
  const base = leafName(name);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

const UNSAFE_NAME_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

/** Clean a remote display name for DSH's content-addressed file alias. */
export function safeFileName(value: string, fallback = 'wecom-file'): string {
  let name = leafName(value).replace(new RegExp(UNSAFE_NAME_RE, 'g'), '').trim();
  name = name.replace(/[. ]+$/g, '');
  if (!name || name === '.' || name === '..') name = fallback;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) name = `wecom-${name}`;
  const chars = Array.from(name);
  if (chars.length > MAX_FILE_NAME_CHARS) {
    const dot = name.lastIndexOf('.');
    const extension = dot > 0 ? Array.from(name.slice(dot)).slice(0, 20) : [];
    const head = Array.from(dot > 0 ? name.slice(0, dot) : name).slice(0, MAX_FILE_NAME_CHARS - extension.length).join('');
    name = `${head}${extension.join('')}`;
  }
  return name || fallback;
}

function fallbackNameFor(kind: FileKind): string {
  const extension: Partial<Record<FileKind, string>> = {
    pdf: 'pdf', png: 'png', jpeg: 'jpg', gif: 'gif', webp: 'webp', zip: 'zip', rar: 'rar', '7z': '7z',
    gzip: 'gz', pe: 'exe', elf: 'bin', macho: 'bin', ole: 'bin',
  };
  const suffix = extension[kind];
  return suffix ? `wecom-file.${suffix}` : 'wecom-file';
}

/**
 * Cheap, deterministic safety hints. This is not an antivirus scan: it only
 * catches obvious executable or active-content types, a few macro/archive
 * cases, magic-byte mismatches and invisible filename tricks. A risky file is
 * warned about and still submitted; the model is told to read it, not run it.
 */
export function checkFileSafety(buffer: Buffer, fileName: string): string[] {
  const risks: string[] = [];
  const base = leafName(fileName);
  const extension = extensionOf(base);
  const kind = detectFileKind(buffer);
  const lower = base.toLowerCase();

  if (UNSAFE_NAME_RE.test(base)) risks.push('文件名包含隐藏的控制字符或文本方向控制字符。');

  if (extension && EXECUTABLE_EXTENSIONS.has(extension)) {
    risks.push(`可执行文件或脚本类型（.${extension}），请不要直接在本机运行。`);
  }
  if (extension && ACTIVE_CONTENT_EXTENSIONS.has(extension)) {
    risks.push(`网页或矢量图文件可能包含可执行脚本（.${extension}）。`);
  }
  if (extension && MACRO_EXTENSIONS.has(extension)) {
    risks.push(`可启用宏的 Office 文档（.${extension}），打开前请确认来源。`);
  } else if (extension && LEGACY_OFFICE_EXTENSIONS.has(extension)) {
    risks.push(`旧版 Office 文档可能包含宏（.${extension}），打开前请确认来源。`);
  }
  if (extension && ARCHIVE_EXTENSIONS.has(extension)) {
    risks.push(`压缩包（.${extension}）可能包含可执行文件，程序不会自动解压或运行。`);
  }

  const segments = lower.split('.');
  const earlierDangerous = segments.slice(1, -1).find(segment => EXECUTABLE_EXTENSIONS.has(segment));
  if (earlierDangerous) {
    risks.push(`文件名包含可执行扩展名片段（.${earlierDangerous}），但最终扩展名是 .${extension || '无'}。`);
  }

  const expected = extension ? KINDS_BY_EXTENSION[extension] : undefined;
  const executableKind = (CONTEXT_FILE_KINDS as readonly string[]).includes(kind);
  if (executableKind && !(extension && EXECUTABLE_EXTENSIONS.has(extension))) {
    risks.push(`文件实际内容是可执行程序（${KIND_LABEL[kind]}），却使用了 .${extension || '无'} 扩展名。`);
  } else if (expected && kind !== 'unknown' && !expected.includes(kind)) {
    risks.push(`文件内容与扩展名不符：扩展名 .${extension}，实际内容为 ${KIND_LABEL[kind]}。`);
  } else if ((expected || !TEXT_EXTENSIONS.has(extension)) && kind === 'unknown') {
    if (extension) risks.push(`无法从文件内容确认 .${extension} 格式，请确认来源。`);
    else risks.push('文件没有扩展名，且无法识别内容类型，请确认来源。');
  } else if (!extension && kind !== 'unknown') {
    risks.push(`文件没有扩展名，检测到内容为 ${KIND_LABEL[kind]}。`);
  }

  return [...new Set(risks)];
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Download and validate the one file carried by a WeCom callback. */
export async function downloadInboundFile(
  client: FileDownloadClient,
  ref: InboundFile,
  maxBytes = MAX_INBOUND_FILE_BYTES,
): Promise<DownloadedFile> {
  if (typeof client.downloadFile !== 'function') throw new FileInputError('当前连接不支持下载文件。');
  let downloaded: { readonly buffer?: unknown; readonly filename?: unknown };
  try {
    downloaded = await client.downloadFile(ref.url, ref.aeskey);
  } catch {
    throw new FileInputError('文件下载失败，链接可能已过期，请重新发送。');
  }
  const buffer = downloaded?.buffer;
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new FileInputError('文件内容为空或下载失败。');
  if (buffer.length > maxBytes) {
    throw new FileInputError(`文件超过大小上限（${formatFileSize(maxBytes)}）。`);
  }
  const kind = detectFileKind(buffer);
  const rawName = typeof downloaded.filename === 'string' ? leafName(downloaded.filename) : '';
  const name = safeFileName(rawName, fallbackNameFor(kind));
  const risks = checkFileSafety(buffer, rawName || name);
  return { name, buffer, bytes: buffer.length, risks };
}

/** Stage a downloaded file with DSH and return the prompt part that cites its receipt. */
export async function uploadFileToDsh(
  uploads: FileUploadsService | undefined,
  sessionId: string,
  file: DownloadedFile,
  signal?: AbortSignal,
): Promise<Extract<PromptContentPart, { readonly type: 'file' }>> {
  if (!uploads || typeof uploads.uploadStream !== 'function') {
    throw new FileInputError('当前 DSH 不支持文件上传。');
  }
  async function* chunks(): AsyncGenerator<Uint8Array> {
    yield file.buffer;
  }
  let result: { readonly receiptId?: unknown };
  try {
    result = await uploads.uploadStream({
      sessionId,
      name: file.name,
      data: chunks(),
      ...(signal ? { signal } : {}),
    });
  } catch {
    throw new FileInputError('文件提交给 DSH 失败，请稍后重试。');
  }
  const receiptId = result?.receiptId;
  if (typeof receiptId !== 'string' || !receiptId) {
    throw new FileInputError('文件提交给 DSH 失败，请稍后重试。');
  }
  return { type: 'file', receiptId };
}
