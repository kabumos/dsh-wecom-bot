import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkFileSafety, detectFileKind, downloadInboundFile, FileInputError, formatFileSize, safeFileName, uploadFileToDsh,
} from '../dist/host/bridge/files.js';

const PDF = Buffer.from('%PDF-1.7\nhello');
const PE = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64)]);
const OLE = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(16)]);
const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(16)]);

test('common file containers are recognized from their magic bytes', () => {
  assert.equal(detectFileKind(PDF), 'pdf');
  assert.equal(detectFileKind(PE), 'pe');
  assert.equal(detectFileKind(OLE), 'ole');
  assert.equal(detectFileKind(ZIP), 'zip');
  assert.equal(detectFileKind(Buffer.from('hello')), 'unknown');
});

test('the static check stays quiet for a normal file and flags obvious risks', () => {
  assert.deepEqual(checkFileSafety(PDF, 'report.pdf'), []);
  assert.match(checkFileSafety(PE, 'tool.exe').join(' '), /可执行文件或脚本类型/);
  assert.match(checkFileSafety(PE, 'invoice.pdf').join(' '), /实际内容是可执行程序/);
  assert.match(checkFileSafety(OLE, 'macro.docm').join(' '), /可启用宏/);
  assert.match(checkFileSafety(ZIP, 'bundle.zip').join(' '), /压缩包/);
  assert.match(checkFileSafety(PDF, 'report.exe.pdf').join(' '), /可执行扩展名片段/);
  assert.match(checkFileSafety(PDF, 'safe\u202Efdp.pdf').join(' '), /文本方向控制字符/);
  assert.match(checkFileSafety(Buffer.from('hello'), '').join(' '), /没有扩展名/);
});

test('remote file names are reduced to a safe display name', () => {
  assert.equal(safeFileName('..\\..\\evil.exe'), 'evil.exe');
  assert.equal(safeFileName('folder/report.pdf'), 'report.pdf');
  assert.equal(safeFileName('\u202Efdp.exe'), 'fdp.exe');
  assert.equal(safeFileName('', 'wecom-file'), 'wecom-file');
  assert.equal(safeFileName('CON.txt'), 'wecom-CON.txt');
  const long = `${'a'.repeat(300)}.pdf`;
  const cleaned = safeFileName(long);
  assert.equal(cleaned.length <= 120, true);
  assert.equal(cleaned.endsWith('.pdf'), true);
});

test('downloads respect the byte limit and keep check results', async () => {
  const client = { downloadFile: async () => ({ buffer: PE, filename: 'tool.exe' }) };
  const file = await downloadInboundFile(client, { url: 'https://files.example/tool' });
  assert.equal(file.name, 'tool.exe');
  assert.equal(file.bytes, PE.length);
  assert.equal(file.risks.some(risk => risk.includes('可执行')), true);

  await assert.rejects(downloadInboundFile(client, { url: 'https://files.example/tool' }, 3),
    error => error instanceof FileInputError && /超过大小上限/.test(error.userMessage));
  await assert.rejects(downloadInboundFile({ downloadFile: async () => ({ buffer: Buffer.alloc(0) }) }, { url: 'https://x' }),
    error => error instanceof FileInputError && /内容为空/.test(error.userMessage));
  await assert.rejects(downloadInboundFile({ downloadFile: async () => { throw new Error('expired'); } }, { url: 'https://x' }),
    error => error instanceof FileInputError && /文件下载失败/.test(error.userMessage));
  await assert.rejects(downloadInboundFile({}, { url: 'https://x' }),
    error => error instanceof FileInputError && /不支持下载文件/.test(error.userMessage));
  assert.equal(formatFileSize(20 * 1024 * 1024), '20.0 MB');
});

test('staging streams the bytes and returns a DSH file prompt part', async () => {
  const calls = [];
  const uploads = {
    async uploadStream(request) {
      const chunks = [];
      for await (const chunk of request.data) chunks.push(Buffer.from(chunk));
      calls.push({ sessionId: request.sessionId, name: request.name, bytes: Buffer.concat(chunks).length });
      return { receiptId: 'receipt-1' };
    },
  };
  const file = { name: 'report.pdf', buffer: PDF, bytes: PDF.length, risks: [] };
  assert.deepEqual(await uploadFileToDsh(uploads, 'session-1', file), { type: 'file', receiptId: 'receipt-1' });
  assert.deepEqual(calls, [{ sessionId: 'session-1', name: 'report.pdf', bytes: PDF.length }]);
  await assert.rejects(uploadFileToDsh(undefined, 'session-1', file),
    error => error instanceof FileInputError && /不支持文件上传/.test(error.userMessage));
  await assert.rejects(uploadFileToDsh({ uploadStream: async () => { throw new Error('disk'); } }, 'session-1', file),
    error => error instanceof FileInputError && /提交给 DSH 失败/.test(error.userMessage));
});
