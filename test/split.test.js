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

test('splitMarkdownBytes closes and reopens tilde and long fences with the same fence', () => {
  for (const [char, len] of [['~', 3], ['`', 4]]) {
    const fence = char.repeat(len);
    const text = ['intro', `${fence}js`, ...Array.from({ length: 12 }, (_, i) => `line${i}`), fence, 'tail'].join('\n');
    const parts = splitMarkdownBytes(text, 44);
    assert.ok(parts.length > 1, `${char} fence splits`);
    for (const part of parts) {
      const opening = part.split('\n').filter(line => line === `${fence}js`).length;
      const closing = part.split('\n').filter(line => line === fence).length;
      assert.equal(opening, closing, `${part} has balanced ${char} fences`);
      assert.ok(byteLength(part) <= 44);
    }
    assert.ok(parts.some(part => part.trimEnd().endsWith(fence)));
    assert.ok(parts.join('\n').includes('line11'));
    assert.ok(parts.join('\n').includes('tail'));
  }
});

test('splitMarkdownBytes keeps a pseudo closing fence inside a code block', () => {
  const text = ['intro', '```js', 'line0', 'line1', '```js', 'after-pseudo', '```', 'tail'].join('\n');
  const parts = splitMarkdownBytes(text, 36);
  assert.ok(parts.length > 1);
  for (const part of parts) {
    const lines = part.split('\n');
    assert.ok(lines.includes('```js'), `${part} opens a fenced block`);
    assert.ok(lines.includes('```'), `${part} closes a fenced block`);
  }
  assert.ok(parts.some(part => part.includes('after-pseudo')));
  assert.ok(parts.join('\n').includes('tail'));
});

test('splitMarkdownBytes repeats table header and delimiter in every chunk', () => {
  const rows = Array.from({ length: 12 }, (_, i) => `| 值${i} | 数据${i} |`);
  const text = ['intro', '', '| 列A | 列B |', '| --- | :---: |', ...rows, '', 'tail'].join('\n');
  const parts = splitMarkdownBytes(text, 90);
  assert.ok(parts.length > 2);
  for (const part of parts) {
    const lines = part.split('\n');
    const header = lines.indexOf('| 列A | 列B |');
    assert.ok(header >= 0, `table header present in: ${part}`);
    assert.equal(lines[header + 1], '| --- | :---: |');
    assert.ok(byteLength(part) <= 90);
  }
  const dataRows = parts.flatMap(part => part.split('\n').filter(line => /^\| 值/.test(line)));
  assert.deepEqual(dataRows, rows);
});

test('splitMarkdownBytes keeps blockquote prefixes on repeated table headers and fences', () => {
  const text = [
    '> intro', '>', '> ```js',
    ...Array.from({ length: 10 }, (_, i) => `> const q${i} = ${i};`),
    '> ```', '>', '> | h1 | h2 |', '> | --- | --- |',
    ...Array.from({ length: 4 }, (_, i) => `> | r${i} | v${i} |`),
  ].join('\n');
  const parts = splitMarkdownBytes(text, 62);
  assert.ok(parts.length > 2);
  for (const part of parts) {
    const lines = part.split('\n');
    assert.ok(lines.every(line => line.length === 0 || line.startsWith('>')), `quoted in: ${part}`);
    const fences = lines.filter(line => line === '> ```js' || line === '> ```');
    assert.equal(fences.length % 2, 0, `balanced quoted fences in: ${part}`);
    if (part.includes('| h1 | h2 |')) assert.ok(part.includes('> | --- | --- |'));
  }
});

test('splitMarkdownBytes preserves ordered list numbers and lazy quote continuation', () => {
  const list = Array.from({ length: 10 }, (_, i) => `${i + 1}. item number ${i + 1} with padding text`).join('\n');
  const parts = splitMarkdownBytes(list, 62);
  assert.ok(parts.length > 1);
  const numbers = parts.flatMap(part => part.split('\n').map(line => /^(\d+)\. /.exec(line)?.[1]).filter(Boolean));
  assert.deepEqual(numbers, Array.from({ length: 10 }, (_, i) => String(i + 1)));

  const lazy = ['> quoted first line here ok', 'lazy continuation one', 'lazy continuation two'].join('\n');
  const quoted = splitMarkdownBytes(lazy, 30);
  assert.ok(quoted.length > 1);
  for (const part of quoted.slice(1)) assert.ok(part.startsWith('> '), `continuation keeps quote: ${part}`);
});

test('splitMarkdownBytes breaks a long line only outside inline code, links and emphasis', () => {
  const line = `${'word '.repeat(14)}**bold text** \`inline code\` [link](https://example.com/path) tail`;
  const parts = splitMarkdownBytes(line, 60);
  assert.ok(parts.length > 1);
  for (const part of parts) assert.ok(byteLength(part) <= 60);
  const joined = parts.join('');
  assert.ok(joined.includes('**bold text**'));
  assert.ok(joined.includes('`inline code`'));
  assert.ok(joined.includes('[link](https://example.com/path)'));
  assert.equal(joined.replace(/\s/g, ''), line.replace(/\s/g, ''));
});

test('splitMarkdownBytes breaks an overlong code line at code points inside the fence', () => {
  const text = ['```js', 'x'.repeat(150), '```'].join('\n');
  const parts = splitMarkdownBytes(text, 50);
  assert.ok(parts.length > 2);
  const body = [];
  for (const part of parts) {
    assert.ok(byteLength(part) <= 50);
    const lines = part.split('\n');
    assert.equal(lines[0], '```js');
    assert.equal(lines[lines.length - 1], '```');
    body.push(...lines.slice(1, -1));
  }
  assert.equal(body.join(''), 'x'.repeat(150));
});

test('splitMarkdownBytes reflows an oversized table row into rows that keep the header', () => {
  const text = ['| a | b |', '| --- | --- |', `| ${'x'.repeat(160)} | 值 |`].join('\n');
  const parts = splitMarkdownBytes(text, 70);
  assert.ok(parts.length > 1);
  for (const part of parts) {
    assert.ok(byteLength(part) <= 70);
    const lines = part.split('\n').filter(Boolean);
    assert.equal(lines[0], '| a | b |');
    assert.equal(lines[1], '| --- | --- |');
    for (const row of lines.slice(2)) assert.ok(/^\| .* \| .* \|$/.test(row), `row keeps two cells: ${row}`);
  }
  const dataCells = parts
    .flatMap(part => part.split('\n').filter(Boolean).slice(2))
    .flatMap(row => row.split('|').map(cell => cell.trim()).filter(Boolean));
  assert.equal(dataCells.join(''), `${'x'.repeat(160)}值`);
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

test('pathological Markdown can never produce an oversized chunk', () => {
  for (const text of ['`'.repeat(50_000), '> '.repeat(1500) + 'x\n'.repeat(300)]) {
    const parts = splitMessage(text, 3485);
    assert.ok(parts.length > 1);
    for (const part of parts) assert.ok(byteLength(part) <= 3485, `chunk of ${byteLength(part)} bytes`);
  }
});
