import test from 'node:test';
import assert from 'node:assert/strict';
import { parseInbound } from '../dist/host/bridge/inbound.js';
import { detectImageMediaType, downloadImages, ImageInputError } from '../dist/host/bridge/images.js';

const botId = 'bot123';
const frame = body => ({
  cmd: 'aibot_msg_callback',
  headers: { req_id: 'req1' },
  body: { aibotid: botId, msgid: 'msg1', chattype: 'single', from: { userid: 'u1' }, ...body },
});

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]);
const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(16)]);
const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP'), Buffer.alloc(8)]);

test('text messages keep their shape and carry no images', () => {
  const message = parseInbound(frame({ msgtype: 'text', text: { content: ' /help ' } }), botId);
  assert.equal(message.text, ' /help ');
  assert.equal(message.images, undefined);
});

test('an image callback yields its URL and optional aeskey', () => {
  const message = parseInbound(frame({ msgtype: 'image', image: { url: 'https://img.example/a.jpg', aeskey: 'key==' } }), botId);
  assert.equal(message.msgtype, 'image');
  assert.deepEqual(message.images, [{ url: 'https://img.example/a.jpg', aeskey: 'key==' }]);
  assert.equal(message.text, undefined);
});

test('mixed messages preserve text and images in order; groups lose a leading mention', () => {
  const message = parseInbound(frame({
    chattype: 'group', chatid: 'g1', msgtype: 'mixed',
    mixed: { msg_item: [
      { msgtype: 'text', text: { content: '@Bot 看看这张图' } },
      { msgtype: 'image', image: { url: 'https://img.example/1.png', aeskey: 'k1' } },
      { msgtype: 'text', text: { content: '这是什么？' } },
      { msgtype: 'image', image: { url: 'https://img.example/2.webp' } },
    ] },
  }), botId);
  assert.equal(message.chat, 'g1');
  assert.equal(message.text, '看看这张图\n这是什么？');
  assert.deepEqual(message.images, [
    { url: 'https://img.example/1.png', aeskey: 'k1' },
    { url: 'https://img.example/2.webp' },
  ]);
});

test('only https image references are accepted', () => {
  for (const url of ['http://img.example/a.png', 'file:///etc/passwd', 'not a url', 'data:image/png;base64,AAAA']) {
    const message = parseInbound(frame({ msgtype: 'image', image: { url, aeskey: 'x' } }), botId);
    assert.equal(message.images, undefined, url);
  }
});

test('image media types are verified from magic bytes', () => {
  assert.equal(detectImageMediaType(png), 'image/png');
  assert.equal(detectImageMediaType(jpg), 'image/jpeg');
  assert.equal(detectImageMediaType(gif), 'image/gif');
  assert.equal(detectImageMediaType(webp), 'image/webp');
  assert.equal(detectImageMediaType(Buffer.from('hello world nothing')), undefined);
  assert.equal(detectImageMediaType(Buffer.alloc(4)), undefined);
});

test('images download in order and become base64 prompt parts', async () => {
  const calls = [];
  const client = {
    async downloadFile(url, aesKey) {
      calls.push({ url, aesKey });
      return { buffer: url.endsWith('1.png') ? png : jpg };
    },
  };
  const parts = await downloadImages(client, [
    { url: 'https://x/1.png', aeskey: 'a' },
    { url: 'https://x/2.jpg', aeskey: 'b' },
  ], { maxImagesPerMessage: 4, maxImageBytes: 1024, maxMessageImageBytes: 2048 });
  assert.deepEqual(calls, [
    { url: 'https://x/1.png', aesKey: 'a' },
    { url: 'https://x/2.jpg', aesKey: 'b' },
  ]);
  assert.deepEqual(parts, [
    { type: 'image', mediaType: 'image/png', data: png.toString('base64'), name: 'wecom-image-1.png' },
    { type: 'image', mediaType: 'image/jpeg', data: jpg.toString('base64'), name: 'wecom-image-2.jpg' },
  ]);
});

test('bad counts, sizes, formats and missing clients are refused as ImageInputError', async () => {
  const client = { async downloadFile(url) { return { buffer: url.endsWith('bad.jpg') ? Buffer.from('not an image at all') : png }; } };
  const reject = (promise, pattern) => assert.rejects(promise, error => error instanceof ImageInputError && pattern.test(error.userMessage));
  await reject(downloadImages(client, [{ url: 'https://x/1.png' }, { url: 'https://x/2.png' }], { maxImagesPerMessage: 1 }), /一次最多发送 1 张/);
  await reject(downloadImages(client, [{ url: 'https://x/1.png' }], { maxImageBytes: 4 }), /超过大小上限/);
  await reject(downloadImages(client, [{ url: 'https://x/1.png' }, { url: 'https://x/2.png' }], { maxMessageImageBytes: 30 }), /总大小超过上限/);
  await reject(downloadImages(client, [{ url: 'https://x/1.png' }], { mediaTypes: ['image/jpeg'] }), /格式不支持/);
  await reject(downloadImages(client, [{ url: 'https://x/bad.jpg' }]), /格式不支持/);
  await reject(downloadImages({}, [{ url: 'https://x/1.png' }]), /不支持下载图片/);
});
