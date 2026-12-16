import test from 'node:test';
import assert from 'node:assert/strict';
import { byteLength, extractSessionPointer, splitMarkdownBytes, splitMessage } from '../dist/host/bridge/format.js';
import { createOutbox } from '../dist/host/bridge/outbox.js';
import { sessionNoticeFooter } from '../dist/host/bridge/notices.js';
import { memoryJournal, settle } from './helpers.js';

const stripMarker = (part) => part.slice(part.indexOf('\n') + 1);

test('splitMessage leaves a short message unchanged', () => {
  const short = 'hello 你好';
  assert.deepEqual(splitMessage(short, 100), [short]);
});

test('splitMessage splits paragraphs within the byte budget and preserves the content', () => {
  const original = '这是一个很长的中文段落，用来测试分条发送。\n'.repeat(400);
  const parts = splitMessage(original, 3500);
  assert.ok(parts.length > 1);
  for (const [index, part] of parts.entries()) {
    assert.ok(byteLength(part) <= 3500);
    assert.ok(part.startsWith(`（${index + 1}/${parts.length}）\n`));
    assert.ok(part.endsWith('\n'));
  }
  assert.equal(parts.map(stripMarker).join(''), original);
});

test('splitMessage closes and reopens fenced code blocks across chunks', () => {
  const code = [
    'Intro paragraph.', '',
    '```js',
    ...Array.from({ length: 80 }, (_, index) => `const value${index} = "这是一行代码 ${index}";`),
    '```', '',
    'Tail paragraph.',
  ].join('\n');
  const parts = splitMessage(code, 500);
  assert.ok(parts.length > 1);
  for (const part of parts) {
    assert.ok(byteLength(part) <= 500);
    const fences = part.split('\n').filter(line => line.trimStart().startsWith('```')).length;
    assert.equal(fences % 2, 0);
  }
  const restored = parts.map(stripMarker).join('\n');
  assert.ok(restored.includes('const value0'));
  assert.ok(restored.includes('const value79'));
  assert.ok(restored.includes('Tail paragraph.'));
});

test('splitMessage splits an overlong line by code point without losing content', () => {
  const line = ('😀汉字abc' + 'x'.repeat(7)).repeat(600);
  const parts = splitMessage(line, 700);
  assert.ok(parts.length > 1);
  for (const part of parts) assert.ok(byteLength(part) <= 700);
  assert.equal(parts.map(stripMarker).join(''), line);
});

test('splitMarkdownBytes respects the raw budget without adding markers', () => {
  const text = 'a\n'.repeat(1000);
  const parts = splitMarkdownBytes(text, 256);
  assert.ok(parts.length > 1);
  for (const part of parts) assert.ok(byteLength(part) <= 256);
  assert.equal(parts.join(''), text);
});

test('outbox splits a plain notice, keeps its order and leaves cards unsplit', async () => {
  const sent = [];
  const client = { async sendMessage(chat, body) { sent.push({ chat, body }); return { errcode: 0 }; } };
  const noop = () => {};
  const outbox = createOutbox({
    client,
    journal: memoryJournal(),
    log: { warn: noop, info: noop, error: noop },
    status: { count: noop },
  });
  const original = '这是一个很长的中文段落，用来测试分条发送。\n'.repeat(400);
  outbox.enqueue({
    chat: 'u1', text: original, kind: 'turn-complete',
    sessionId: 'session-9f3a1c7b2d4e', sessionTitle: '修复登录 Bug',
  });
  outbox.setOnline(true);
  await settle();
  const footer = sessionNoticeFooter('session-9f3a1c7b2d4e', '修复登录 Bug');
  const expected = splitMessage(original, 3500 - byteLength(footer) - 2).map(part => `${part}\n\n${footer}`);
  assert.equal(sent.length, expected.length);
  assert.ok(sent.length > 1);
  for (const [index, { body }] of sent.entries()) {
    assert.equal(body.msgtype, 'markdown');
    assert.equal(body.markdown.content, expected[index]);
    assert.ok(byteLength(body.markdown.content) <= 3500);
    assert.ok(body.markdown.content.includes('《修复登录 Bug》'), 'each chunk names its Session');
    assert.ok(body.markdown.content.includes('会话 #9f3a1c7b'), 'each chunk carries the short Session code');
    assert.equal(extractSessionPointer(body.markdown.content), 'session-9f3a1c7b', 'any chunk can be quoted to continue');
  }
  assert.equal(sent.map(({ body }) => stripMarker(body.markdown.content).replace(/\n\n> .*$/, '')).join(''), original);

  sent.length = 0;
  outbox.enqueue({ chat: 'u1', text: 'x'.repeat(5000), kind: 'approval', card: { task_id: 't1' } });
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.msgtype, 'template_card');
  assert.equal(sent[0].body.template_card.task_id, 't1');
});
