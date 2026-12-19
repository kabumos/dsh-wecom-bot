import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createBridge } from '../dist/host/bridge/index.js';
import { createCatalogService } from '../dist/host/catalog.js';
import { byteLength, extractSessionPointer, MAX_REPLY_BYTES } from '../dist/host/bridge/format.js';
import { createModelService } from '../dist/host/models.js';
import { createObservationStore } from '../dist/host/observation.js';
import { createRoundTracker } from '../dist/host/rounds.js';
import { createRouter } from '../dist/host/routing.js';
import { createStore } from '../dist/host/store.js';
import { createSessionOperations } from '../dist/host/session-ops.js';
import { createSessionProvisioner } from '../dist/host/sessions.js';
import { createSessionTitler } from '../dist/host/session-title.js';
import { summarizeTurn } from '../dist/host/turns.js';
import { createWorkspaceService } from '../dist/host/workspaces.js';
import {
  approvalNonce, baseSettings, cardClick, cardSubmit, cardSubmitDropdowns, fakeClient, fakeHost, finishedSession, frame, memoryJournal,
  scratchDirectory, scratchRoot, settle, until, TEST_WORKSPACE_PATH,
} from './helpers.js';

const silent = { warn() {}, error() {}, info() {} };
const TEST_PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16),
]);
const TEST_PDF = Buffer.from('%PDF-1.7\nhello');

/**
 * The whole Host stack below the socket: store → router → provisioner → bridge.
 *
 * `members` are the principals the settings page would have authorized before
 * the Bot ever received a message; `alice` (a private chat) is the default.
 * `group` overrides the default group's Workspace/model, which is what the
 * 「用户分组」 card edits.
 */
async function harness(settings = {}, hostOptions = {}, extra = {}) {
  const ctx = fakeHost({ workspaces: [], ...hostOptions });
  const client = fakeClient();
  const journal = memoryJournal();
  const observations = extra.observations ?? createObservationStore();
  const rounds = createRoundTracker({ journal });
  const catalogs = createCatalogService({
    list: async signal => (await ctx.sessionController.list({}, signal)).items,
    registry: () => ctx.registry,
  }, { ttlMs: 0 });
  const store = createStore({ directory: extra.directory ?? scratchDirectory(), onError: () => {} });
  const workspaces = createWorkspaceService({
    registry: () => ctx.registry,
    defaultPath: TEST_WORKSPACE_PATH,
    log: silent,
  });
  const models = createModelService({
    sessionController: ctx.sessionController,
    defaults: () => ctx.defaultModelService,
    ttlMs: 0,
    log: silent,
  });
  const titles = createSessionTitler({ ctx, journal });
  const provisioner = createSessionProvisioner({
    sessionController: ctx.sessionController, models, workspaces, catalogs, bindings: store,
    bindingKey: binding => `${binding.kind}:${binding.id}`, journal, log: silent,
  });
  const resolved = { ...baseSettings, ...settings };
  const router = createRouter({ store, provisioner, log: silent });
  const ops = createSessionOperations({ ctx, workspaces, catalogs, journal });

  await store.load();
  if (extra.group) await store.updateGroup('default', extra.group);
  for (const [kind, id, options] of extra.members ?? [['user', 'alice']]) {
    await store.create(kind, id, {
      groupId: options?.groupId ?? 'default',
      ...(options?.label ? { label: options.label } : {}),
    });
  }

  const bridge = createBridge({
    ctx, client, settings: resolved, router, journal, observations, rounds, catalogs, log: silent,
    ops, workspaces, titles,
  });
  const stop = bridge.start();
  // `emit` is fire-and-forget, exactly like the socket in production — so wait
  // for the per-chat queue to drain before asserting, then give the outbox the
  // couple of turns it needs to deliver the reply.
  const send = async (content, options) => {
    client.emit('message', frame(content, options));
    await bridge.whenIdle();
    await settle();
  };
  const endTurn = async (sessionId, options = {}) => {
    const { session, end } = finishedSession(sessionId, options);
    const chats = await bridge.onTurnEnd(session, end, () => summarizeTurn(session, end));
    rounds.onTurnEnd(summarizeTurn(session, end), chats);
    await settle();
    return chats;
  };
  return {
    ctx, client, journal, bridge, stop, send, endTurn, rounds, observations,
    store, workspaces, models, provisioner, router, settings: resolved,
    /** Authorize a principal the way the settings page does, after start. */
    authorize: (kind, id, options = {}) => store.create(kind, id, {
      groupId: options.groupId ?? 'default', ...(options.label ? { label: options.label } : {}),
    }),
    addGroup: name => store.createGroup(name),
    setGroup: (patch, id = 'default') => store.updateGroup(id, patch),
  };
}

const lastReply = h => h.client.replies.at(-1)?.content ?? '';
/** The last card WeCom would show, whether it was the passive reply or a push. */
const lastCard = h => h.client.cards.at(-1)?.card;
const sentChats = h => h.client.sends.map(send => send.chat);

test('an authorized member gets a Session in their group Workspace on first contact', async () => {
  const h = await harness();
  await h.send('你好');
  assert.equal(h.ctx.creates.length, 1, 'exactly one DSH Session was created');
  const workspace = h.ctx.registry.list()[0];
  assert.equal(workspace.path, TEST_WORKSPACE_PATH, 'created in the plugin Workspace directory');
  assert.equal(workspace.title, '企业微信');
  assert.equal(h.ctx.creates[0].workspaceId, workspace.id, 'attached by Workspace id');
  assert.equal(h.ctx.prompts.at(-1).sessionId, 'session-created-1');
  assert.deepEqual(h.ctx.prompts.at(-1).content, [{ type: 'text', text: '你好' }]);

  const member = h.store.get('user:alice');
  assert.equal(member.kind, 'user');
  assert.equal(member.id, 'alice');
  assert.equal(member.groupId, 'default');
  assert.equal(member.sessionId, 'session-created-1');
  assert.match(lastReply(h), /已提交给 DSH/);
  assert.equal(h.journal.find('binding.session.created').length, 1);

  // Membership is durable: a second message reuses the same Session.
  await h.send('继续');
  assert.equal(h.ctx.creates.length, 1);
  assert.equal(h.ctx.prompts.at(-1).sessionId, 'session-created-1');
  await h.store.flush();
  const file = JSON.parse(await readFile(h.store.file, 'utf8'));
  assert.equal(file.version, '0.5');
  assert.equal(file.bindings[0].sessionId, 'session-created-1');
  h.stop();
});

test('a member note marks the DSH Session locally without entering its title or WeCom output', async () => {
  const h = await harness({}, {}, { members: [['user', 'alice', { label: '小胖' }]] });
  await h.send('你好');
  assert.equal(h.ctx.prompts.at(-1).sessionId, 'session-created-1');
  assert.deepEqual(h.ctx.prompts.at(-1).content, [{ type: 'text', text: '你好' }],
    'the operator note is display-only and never joins the prompt');
  assert.equal(h.ctx.renames.length, 0, 'the Session title is still owned by DSH');
  assert.equal(JSON.stringify({ replies: h.client.replies, sends: h.client.sends, cards: h.client.cards }).includes('小胖'), false,
    'the note is not echoed back to WeCom');
  assert.equal(JSON.stringify(h.journal.records).includes('小胖'), false, 'the note never enters the journal');
  h.stop();
});

test('two messages typed in a row share one Session instead of racing for it', async () => {
  const h = await harness();
  // No settle between them: this is what the socket does when someone types
  // fast. Before messages were serialized per chat, both saw a member with no
  // Session and each created one, so the two messages landed in two different
  // conversations and the first Session was left unbound.
  h.client.emit('message', frame('第一条'));
  h.client.emit('message', frame('第二条'));
  await h.bridge.whenIdle();
  await settle();
  assert.equal(h.ctx.creates.length, 1, 'the Session is created once, not once per message');
  assert.deepEqual(h.ctx.prompts.map(prompt => prompt.sessionId),
    ['session-created-1', 'session-created-1'], 'both messages arrive in order, in that Session');
  assert.equal(h.store.get('user:alice').sessionId, 'session-created-1');
  h.stop();
});

test('plain messages follow DSH\'s busy-send preference, read again for every message', async () => {
  let busyEnter = 'steer';
  const h = await harness();
  const get = h.ctx.get;
  h.ctx.get = name => name === 'settings'
    ? { describe: () => [{ ns: 'ui-conversation', value: { busyEnter } }] }
    : get(name);

  await h.send('第一条');
  await h.send('第二条');
  assert.deepEqual(h.ctx.prompts.map(prompt => prompt.mode), ['steer', 'steer']);
  assert.equal(new Set(h.ctx.prompts.map(prompt => prompt.sessionId)).size, 1, 'both go to the same Session');
  assert.equal(h.journal.find('dsh.prompt').at(-1).request.mode, 'steer', 'the journal records how the prompt was delivered');
  await h.endTurn('session-created-1', { promptIds: h.ctx.prompts.map(prompt => prompt.requestId) });
  assert.deepEqual(
    h.journal.find('round.complete').filter(round => round.outcome === 'turn-ended').map(round => round.requestId),
    h.ctx.prompts.map(prompt => prompt.requestId),
    'both steered messages are accounted for when their shared turn ends',
  );

  busyEnter = 'queue';
  await h.send('第三条');
  assert.equal(h.ctx.prompts.at(-1).mode, 'queue', 'a settings change applies without rebuilding the bridge');
  h.stop();
});

test('prompt delivery falls back to Queue when DSH settings cannot be read', async () => {
  const h = await harness();
  const get = h.ctx.get;
  h.ctx.get = name => name === 'settings'
    ? { describe() { throw new Error('settings unavailable'); } }
    : get(name);
  await h.send('你好');
  assert.equal(h.ctx.prompts.at(-1).mode, 'queue');
  h.stop();
});

test('an image message is downloaded and submitted to DSH as an image part', async () => {
  const h = await harness();
  await h.send('', { msgtype: 'image', imageUrl: 'https://img.example/a.png' });
  assert.deepEqual(h.client.downloads, [{ url: 'https://img.example/a.png', aesKey: 'k' }]);
  assert.deepEqual(h.ctx.prompts.at(-1).content, [{
    type: 'image', mediaType: 'image/png', data: TEST_PNG.toString('base64'), name: 'wecom-image-1.png',
  }]);
  assert.match(lastReply(h), /已提交给 DSH.*含 1 张图片/);
  const logged = h.journal.find('dsh.prompt').at(-1).request;
  assert.deepEqual(logged.content, [{ type: 'image', mediaType: 'image/png', name: 'wecom-image-1.png', bytes: TEST_PNG.length }],
    'the journal keeps image metadata instead of the base64 bytes');
  assert.equal(JSON.stringify(logged).includes(TEST_PNG.toString('base64')), false);
  h.stop();
});

test('a mixed message keeps its text and all images; an image message never runs as a command', async () => {
  const h = await harness();
  await h.send('', {
    msgtype: 'mixed',
    mixed: { msg_item: [
      { msgtype: 'text', text: { content: '/new' } },
      { msgtype: 'image', image: { url: 'https://img.example/one.png', aeskey: 'a' } },
      { msgtype: 'image', image: { url: 'https://img.example/two.png', aeskey: 'b' } },
    ] },
  });
  assert.equal(h.ctx.creates.length, 1, 'only the normal Session creation happened');
  assert.equal(lastReply(h).includes('已提交给 DSH'), true, 'the text beside an image was prompted, not parsed as /new');
  assert.deepEqual(h.ctx.prompts.at(-1).content.map(part => part.type), ['text', 'image', 'image']);
  assert.equal(h.ctx.prompts.at(-1).content[0].text, '/new');
  assert.deepEqual(h.ctx.prompts.at(-1).content.slice(1).map(part => part.name),
    ['wecom-image-1.png', 'wecom-image-2.png']);
  h.stop();
});

test('an unreadable image is refused before any prompt is submitted', async () => {
  const h = await harness();
  h.client.downloadFile = async () => { throw new Error('image URL expired'); };
  await h.send('', { msgtype: 'image' });
  assert.match(lastReply(h), /无法提交图片/);
  assert.match(lastReply(h), /请重发图片/);
  assert.equal(h.ctx.prompts.length, 0);
  const failed = h.journal.find('wecom.image.failed').at(-1);
  assert.equal(failed.level, 'warn');
  const round = h.journal.find('round.complete').at(-1);
  assert.equal(round.outcome, 'blocked');
  assert.equal(round.response.reason, 'image-failed');
  h.stop();
});

test('a file message is downloaded, staged with DSH and submitted as a file part with an upload card', async () => {
  const h = await harness();
  h.client.downloadFile = async (url, aesKey) => {
    h.client.downloads.push({ url, aesKey });
    return { buffer: TEST_PDF, filename: 'report.pdf' };
  };
  await h.send('', { msgtype: 'file', fileUrl: 'https://files.example/report' });
  assert.deepEqual(h.client.downloads, [{ url: 'https://files.example/report', aesKey: 'k' }]);
  assert.deepEqual(h.ctx.uploadedFiles, [{ sessionId: 'session-created-1', name: 'report.pdf', bytes: TEST_PDF.length }]);
  assert.deepEqual(h.ctx.prompts.at(-1).content, [{ type: 'file', receiptId: 'receipt-1' }]);
  const card = lastCard(h);
  assert.equal(card.card_type, 'text_notice');
  assert.match(card.main_title.title, /收到文件/);
  assert.equal(card.horizontal_content_list.find(row => row.keyname === '文件').value, 'report.pdf');
  assert.match(card.horizontal_content_list.find(row => row.keyname === '上传限制').value, /20 MB/);
  assert.equal(h.client.sends.length, 0, 'the card is the passive reply, not a second push');
  const logged = h.journal.find('dsh.prompt').at(-1).request.content;
  assert.deepEqual(logged, [{ type: 'file', name: 'report.pdf', bytes: TEST_PDF.length }],
    'the journal keeps file metadata, not the upload receipt or bytes');
  assert.equal(JSON.stringify(logged).includes('receipt-1'), false);
  h.stop();
});

test('a file sent in a group chat is refused: files are single-chat only and nothing is downloaded', async () => {
  const h = await harness();
  await h.authorize('group', 'group-1');
  h.client.downloadFile = async (url, aesKey) => {
    h.client.downloads.push({ url, aesKey });
    return { buffer: TEST_PDF, filename: 'report.pdf' };
  };
  await h.send('', { chat: 'group-1', user: 'alice', msgtype: 'file', fileUrl: 'https://files.example/report' });
  assert.deepEqual(h.client.downloads, [], 'no download for a group file');
  assert.deepEqual(h.ctx.uploadedFiles, []);
  assert.equal(h.ctx.prompts.length, 0, 'nothing reaches DSH');
  const card = lastCard(h);
  assert.match(card.main_title.desc + card.sub_title_text, /单聊/);
  h.stop();
});

test('a risky file is still submitted, but both the card and text warning say why', async () => {
  const h = await harness();
  h.client.downloadFile = async () => ({ buffer: Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64)]), filename: 'invoice.pdf' });
  await h.send('', { msgtype: 'file' });
  const card = lastCard(h);
  assert.match(card.main_title.title, /有风险提示/);
  assert.match(card.sub_title_text, /可执行程序|扩展名/);
  assert.match(card.main_title.desc, /不要让 AI 或本机执行文件/);
  assert.equal(h.ctx.prompts.length, 1, 'the warning does not silently block the analysis');
  h.stop();

  const plain = await harness({ fileUploadCardEnabled: false });
  plain.client.downloadFile = async () => ({ buffer: Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64)]), filename: 'invoice.pdf' });
  await plain.send('', { msgtype: 'file' });
  assert.equal(plain.client.cards.length, 0, 'the administrator turned the card off');
  assert.match(lastReply(plain), /已提交给 DSH/);
  assert.match(lastReply(plain), /安全提示/);
  assert.match(lastReply(plain), /可执行程序/);
  plain.stop();
});

test('the file upload card can be switched off while the short submitted notice remains', async () => {
  const h = await harness({ fileUploadCardEnabled: false });
  h.client.downloadFile = async () => ({ buffer: TEST_PDF, filename: 'report.pdf' });
  await h.send('', { msgtype: 'file' });
  assert.equal(h.client.cards.length, 0);
  assert.match(lastReply(h), /已提交给 DSH/);
  assert.match(lastReply(h), /含 1 个文件：report\.pdf/);
  assert.deepEqual(h.ctx.prompts.at(-1).content, [{ type: 'file', receiptId: 'receipt-1' }]);
  h.stop();
});

test('a file that DSH cannot stage is refused before any prompt is submitted', async () => {
  const h = await harness({}, { fileUploads: false });
  h.client.downloadFile = async () => ({ buffer: TEST_PDF, filename: 'report.pdf' });
  await h.send('', { msgtype: 'file' });
  const card = lastCard(h);
  assert.match(card.main_title.title, /无法提交文件/);
  assert.match(card.main_title.desc, /当前 DSH 不支持文件上传/);
  assert.equal(card.horizontal_content_list.find(row => row.keyname === '文件').value, 'report.pdf');
  assert.equal(h.ctx.prompts.length, 0);
  const failed = h.journal.find('wecom.file.failed').at(-1);
  assert.equal(failed.stage, 'upload');
  assert.equal(failed.level, 'warn');
  assert.equal(h.journal.find('round.complete').at(-1).response.reason, 'file-upload-failed');
  h.stop();
});

test('an unreadable file is refused before any upload or prompt is submitted', async () => {
  const h = await harness();
  h.client.downloadFile = async () => { throw new Error('file URL expired'); };
  await h.send('', { msgtype: 'file' });
  assert.match(lastCard(h).main_title.title, /无法提交文件/);
  assert.match(lastCard(h).main_title.desc, /文件下载失败/);
  assert.match(lastCard(h).horizontal_content_list.find(row => row.keyname === '上传限制').value, /20 MB/);
  assert.equal(h.ctx.uploadedFiles.length, 0);
  assert.equal(h.ctx.prompts.length, 0);
  assert.equal(h.journal.find('wecom.file.failed').at(-1).stage, 'download');
  h.stop();
});

test('with the upload card off, a refused file gets the plain reason instead', async () => {
  const h = await harness({ fileUploadCardEnabled: false });
  h.client.downloadFile = async () => { throw new Error('file URL expired'); };
  await h.send('', { msgtype: 'file' });
  assert.equal(h.client.cards.length, 0);
  assert.match(lastReply(h), /无法提交文件/);
  assert.match(lastReply(h), /文件下载失败/);
  h.stop();
});

test('voice messages still are not supported', async () => {
  const h = await harness();
  await h.send('', { msgtype: 'voice' });
  assert.match(lastReply(h), /目前只支持文本、图片和文件消息/);
  assert.match(lastReply(h), /语音暂时无法/);
  assert.equal(h.ctx.prompts.length, 0);
  h.stop();
});

test('a message queued behind a stopped bridge is dropped, not routed', async () => {
  const h = await harness();
  h.client.emit('message', frame('第一条'));
  h.stop();
  h.client.emit('message', frame('第二条'));
  await h.bridge.whenIdle();
  await settle();
  assert.equal(h.ctx.creates.length, 0, 'nothing is submitted after stop()');
  assert.equal(h.client.replies.length, 0);
});

test('private chats are per user; one group shares a single Session for all its members', async () => {
  const h = await harness({}, {}, { members: [['user', 'alice'], ['user', 'bob'], ['group', 'group-1']] });
  await h.send('hi', { chat: 'alice', user: 'alice' });
  await h.send('hi', { chat: 'bob', user: 'bob' });
  await h.send('hi', { chat: 'group-1', user: 'alice' });
  await h.send('hi again', { chat: 'group-1', user: 'carol' });
  assert.deepEqual(h.ctx.prompts.map(prompt => prompt.sessionId),
    ['session-created-1', 'session-created-2', 'session-created-3', 'session-created-3']);
  assert.deepEqual(h.store.bindings().map(binding => `${binding.kind}:${binding.id}`),
    ['user:alice', 'user:bob', 'group:group-1']);
  h.stop();
});

test('a sender in no group is refused with one reply and gets no member and no Session', async () => {
  const h = await harness({}, {}, { members: [] });
  await h.send('hello', { chat: 'mallory', user: 'mallory' });
  assert.equal(h.client.replies.length, 1, 'the sender is told to ask an operator');
  assert.match(lastReply(h), /用户未授权/);
  assert.match(lastReply(h), /请联系管理员/);
  assert.equal(h.ctx.prompts.length, 0);
  assert.equal(h.ctx.creates.length, 0, 'no Session is created for an unauthorized sender');
  assert.deepEqual(h.store.bindings(), []);
  assert.equal(h.journal.find('round.complete').at(-1).outcome, 'rejected');
  assert.equal(h.journal.find('round.complete').at(-1).response.reason, 'unauthorized');
  h.stop();
});

test('a refused sender is listed with the message it sent, and authorizing it clears the row', async () => {
  const h = await harness({}, {}, { members: [] });
  await h.send('帮我改登录', { chat: 'mallory', user: 'mallory' });
  const rows = h.observations.rejected(key => Boolean(h.store.get(key)));
  assert.deepEqual(rows.map(row => [row.key, row.chatType, row.text]), [['user:mallory', 'single', '帮我改登录']]);

  // What the page does: assign the refused sender to a group.
  await h.authorize('user', 'mallory', { label: '市场部小李' });
  assert.deepEqual(h.observations.rejected(key => Boolean(h.store.get(key))), []);
  await h.send('现在可以了吗', { chat: 'mallory', user: 'mallory' });
  assert.equal(h.ctx.prompts.at(-1).sessionId, 'session-created-1');
  assert.equal(h.store.label('user:mallory'), '市场部小李');
  h.stop();
});

test('a group chat is refused until the group itself is added to a group', async () => {
  const h = await harness({}, {}, { members: [['user', 'alice']] });
  await h.send('大家好', { chat: 'group-1', user: 'alice' });
  assert.equal(h.client.replies.length, 1);
  assert.match(lastReply(h), /用户未授权/);
  assert.equal(h.ctx.prompts.length, 0);
  assert.deepEqual(h.observations.rejected(() => false).map(row => [row.key, row.chatType]),
    [['group:group-1', 'group']]);
  await h.authorize('group', 'group-1');
  await h.send('再试一次', { chat: 'group-1', user: 'bob' });
  assert.equal(h.ctx.prompts.at(-1).sessionId, 'session-created-1');
  h.stop();
});

test('an administrator can use commands without implicit group membership', async () => {
  const h = await harness({ adminUserIds: ['root'] }, {}, { members: [] });
  for (const text of ['/help', '/whoami', '/status', '在吗']) {
    await h.send(text, { chat: 'root', user: 'root' });
    assert.equal(h.store.get('user:root'), undefined, text);
  }
  assert.match(lastReply(h), /尚未加入分组或选择会话/);
  assert.equal(h.ctx.creates.length, 0);
  assert.equal(h.ctx.prompts.length, 0);
  await h.send('/new', { chat: 'root', user: 'root' });
  await h.send('开始', { chat: 'root', user: 'root' });
  assert.equal(h.ctx.prompts.at(-1).sessionId, 'session-created-1');
  assert.equal(h.store.get('user:root'), undefined, '/new selects a Session, never membership');
  await h.send('/reset', { chat: 'root', user: 'root' });
  await h.send('重试', { chat: 'root', user: 'root' });
  assert.equal(h.ctx.creates.length, 1, 'reset cannot silently create a default-group Session');
  h.stop();
});

test('a settings edit reaches the running bridge immediately, administrator commands included', async () => {
  const alpha = join(scratchRoot, 'settings-edit-alpha');
  mkdirSync(alpha, { recursive: true });
  const h = await harness({}, {
    workspaces: [{ id: 'w1', path: alpha, title: 'Alpha', sessionIds: ['s1'] }],
  }, { members: [['user', 'newcomer']] });
  await h.send('/whoami', { chat: 'newcomer', user: 'newcomer' });
  assert.match(lastReply(h), /\*\*管理员\*\*：否/);
  await h.send('/new', { chat: 'newcomer', user: 'newcomer' });
  assert.match(lastReply(h), /需要管理员权限/);
  const created = h.ctx.creates.length;

  // What the page writes: the same bridge object, no restart and no reconnect.
  h.bridge.updateSettings({ ...h.settings, adminUserIds: ['newcomer'] });
  await h.send('/whoami', { chat: 'newcomer', user: 'newcomer' });
  assert.match(lastReply(h), /\*\*管理员\*\*：是/);
  await h.send('/new', { chat: 'newcomer', user: 'newcomer' });
  assert.match(lastReply(h), /已创建并切换到新会话/);
  assert.equal(h.ctx.creates.length, created + 1);

  // Demotion is the same path in reverse: the command layer must not keep the
  // snapshot it was built with either.
  h.bridge.updateSettings({ ...h.settings, adminUserIds: [] });
  await h.send('/whoami', { chat: 'newcomer', user: 'newcomer' });
  assert.match(lastReply(h), /\*\*管理员\*\*：否/);
  await h.send('/new', { chat: 'newcomer', user: 'newcomer' });
  assert.match(lastReply(h), /需要管理员权限/);
  h.stop();
});

test('a Workspace scope edit reaches the running directory too', async () => {
  const h = await harness({ adminUserIds: ['root'], adminWorkspaces: [] }, {
    workspaces: [{ id: 'w1', path: '/w/alpha', title: 'Alpha', sessionIds: ['s1'] }],
  }, { members: [] });
  assert.equal(await h.bridge.directory.permitted('s1'), true);
  h.bridge.updateSettings({ ...h.settings, adminWorkspaces: ['/w/beta'] });
  assert.equal(await h.bridge.directory.permitted('s1'), false);
  h.stop();
});

test('turn completion is delivered to the conversation bound to that Session', async () => {
  const h = await harness({}, { workspaces: [{ id: 'w1', path: '/w/alpha', title: 'Alpha', sessionIds: ['s1'] }] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  await h.authorize('group', 'group-9');
  await h.send('hi', { chat: 'group-9', user: 'bob' });
  const aliceSession = h.ctx.prompts[0].sessionId;
  const groupSession = h.ctx.prompts[1].sessionId;
  assert.deepEqual(await h.endTurn(aliceSession, { text: '完成啦' }), ['alice']);
  assert.deepEqual(await h.endTurn(groupSession, { text: '群里的' }), ['group-9']);
  assert.deepEqual(sentChats(h), ['alice', 'group-9']);
  assert.match(h.client.sends[0].body.markdown.content, /完成啦/);
  h.stop();
});

test('a Session nobody is bound to logs a warning instead of silently skipping its notice', async () => {
  const h = await harness({}, { workspaces: [{ id: 'w1', path: '/w/alpha', title: 'Alpha', sessionIds: ['s1'] }] });
  assert.deepEqual(await h.endTurn('s1', { text: '完成' }), []);
  const warning = h.journal.find('wecom.notify.skipped').at(-1);
  assert.equal(warning.level, 'warn');
  assert.equal(warning.sessionId, 's1');
  assert.equal(warning.reason, 'turn-complete');
  h.stop();
});

test('administrators receive notifications for their Workspace scope only', async () => {
  const everywhere = await harness({ adminUserIds: ['root'] });
  everywhere.client.emit('authenticated');
  await everywhere.send('hi');
  assert.deepEqual(await everywhere.endTurn('session-created-1', { text: '完成' }), ['alice', 'root']);
  assert.deepEqual(sentChats(everywhere), ['alice', 'root'], 'the admin is notified in their private chat');
  everywhere.stop();

  const scoped = await harness({ adminUserIds: ['root'], adminWorkspaces: ['/somewhere/else'] });
  scoped.client.emit('authenticated');
  await scoped.send('hi');
  assert.deepEqual(await scoped.endTurn('session-created-1', { text: '完成' }), ['alice'],
    'a Workspace outside the admin scope is not fanned out');
  scoped.stop();
});

test('an administrator who turns off broadcasts stops receiving other Sessions notices', async () => {
  const h = await harness({ adminUserIds: ['root', 'boss'], adminBroadcastMuted: ['root'] }, {}, {
    members: [['user', 'root'], ['user', 'alice'], ['user', 'boss']],
  });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const chats = await h.endTurn('session-created-1', { text: '别人的结果' });
  assert.deepEqual(chats, ['alice', 'boss'], 'muted root is excluded, boss is not');
  assert.deepEqual(sentChats(h), ['alice', 'boss']);
  assert.equal(h.client.sends.some(send => send.chat === 'root'), false);

  // Turning the broadcast back on reaches the next notice, without a reconnect.
  h.bridge.updateSettings({ ...h.settings, adminBroadcastMuted: [] });
  const again = await h.endTurn('session-created-1', { text: '别人的又一条结果' });
  assert.deepEqual(again, ['alice', 'root', 'boss']);
  h.stop();
});

test('every person decides their own notices: 完全不接收 silences own session and broadcasts, manual share still works', async () => {
  const h = await harness({ adminUserIds: ['root'] }, {}, { members: [['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const first = await h.endTurn('session-created-1', { text: '默认的结果' });
  assert.deepEqual(first, ['alice', 'root'], '默认全部接收：绑定成员与广播管理员都收到');

  await h.store.setNotifyMode('alice', 'none');
  const onlyRoot = await h.endTurn('session-created-1', { text: '成员静音后的结果' });
  assert.deepEqual(onlyRoot, ['root'], 'alice 设为完全不接收后，连自己绑定的会话结果也不收');

  await h.store.setNotifyMode('root', 'none');
  const none = await h.endTurn('session-created-1', { text: '管理员也静音后的结果' });
  assert.deepEqual(none, [], '管理员设为完全不接收后，不再收广播');

  const share = await h.bridge.shareReply('session-created-1', '手动分享');
  assert.deepEqual(share, { ok: true, sentTo: 'alice' });
  await settle();
  assert.equal(sentChats(h).at(-1), 'alice', '手动分享不受个人通知偏好限制');
  assert.ok(h.client.sends.at(-1).body.markdown.content.includes('手动分享'));
  h.stop();
});

test('部分接收 keeps questions and approvals (even own bound session), drops results and errors', async () => {
  const h = await harness({ adminUserIds: ['root'] }, {}, { members: [['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  await h.store.setNotifyMode('alice', 'interactive');
  await h.store.setNotifyMode('root', 'interactive');
  assert.deepEqual(await h.endTurn('session-created-1', { text: '结果' }), [], '本轮结果不推');
  assert.deepEqual(await h.bridge.onSessionError('session-created-1'), [], '会话错误不推');
  assert.deepEqual(sentChats(h), []);

  let delegated = 0;
  const ask = h.bridge.onQuestion({
    agent: { id: 'session-created-1' },
    questions: [{ id: 'choice', question: '继续吗？', options: [{ label: '是' }, { label: '否' }] }],
  }, async () => { delegated++; return { answers: [] }; });
  await settle();
  const questions = h.client.sends.filter(send => send.body.template_card?.task_id?.startsWith('qst_'));
  assert.deepEqual(questions.map(send => send.chat).sort(), ['alice', 'root'], '问答卡片仍发给双方');

  let fallback = 0;
  const pending = h.bridge.onApproval({ agent: { id: 'session-created-1' }, toolName: 'bash' }, async () => {
    fallback++;
    return 'unavailable';
  });
  await settle();
  const approval = h.client.sends.find(send => send.body.template_card?.task_id?.startsWith('apv_'));
  assert.ok(approval, '审批卡片仍然发送');
  assert.equal(approval.chat, 'root');
  assert.ok(h.client.sends.some(send => send.chat === 'alice' && /权限请求|等待管理员/.test(send.body.markdown?.content ?? ''))
    || h.client.sends.some(send => send.chat === 'alice' && send.body.template_card), '成员收到审批提示或卡片');

  h.stop();
  await ask;
  assert.equal(await pending, 'unavailable');
  assert.equal(delegated, 1, 'the unanswered question falls back to DSH once');
  assert.equal(fallback, 1, 'the unanswered approval falls back to DSH once');
});

test('/notify shows a card in a private chat and saves the chosen mode, text fallback works', async () => {
  const h = await harness({ adminUserIds: ['root'] }, {}, { members: [['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('/notify', { chat: 'alice', user: 'alice' });
  const card = lastCard(h);
  assert.ok(card, '/notify replies with a preference card');
  assert.match(card.task_id, /^ntf_/);
  assert.match(card.main_title.title, /通知偏好/);
  assert.match(card.main_title.desc, /全部接收/, 'shows the current default');
  assert.deepEqual(card.button_list.map(button => button.text), ['全部接收', '部分接收', '完全不接收', '取消']);
  h.client.emit('event.template_card_event', cardClick(card.task_id, 'opt_1', { chat: 'root', user: 'root' }));
  await settle();
  assert.equal(h.store.notifyMode('alice'), 'all', 'a tap from someone else does not change alice');
  h.client.emit('event.template_card_event', cardClick(card.task_id, 'opt_1', { chat: 'alice', user: 'alice' }));
  await until(() => h.store.notifyMode('alice') === 'interactive');
  await until(() => h.client.cardUpdates.some(update => /已设为/.test(update.card.main_title.title)));
  await h.send('/notify 2', { chat: 'alice', user: 'alice' });
  assert.equal(h.store.notifyMode('alice'), 'interactive');
  assert.match(lastReply(h), /部分接收/);
  await h.send('/notify 3', { chat: 'alice', user: 'alice' });
  assert.equal(h.store.notifyMode('alice'), 'none');
  await h.send('/notify 1', { chat: 'alice', user: 'alice' });
  assert.equal(h.store.notifyMode('alice'), 'all', 'all is the default and removes the stored entry');

  // A group chat has no personal preference.
  await h.authorize('group', 'group-1');
  await h.send('/notify', { chat: 'group-1', user: 'alice' });
  assert.match(lastReply(h), /请在单聊设置通知偏好/);
  assert.equal(h.store.notifyMode('alice'), 'all');
  h.stop();
});

test('a share chooses one recipient: bound owner directly, a picker for several bindings or none', async () => {
  const h = await harness({ adminUserIds: ['root', 'boss'] }, {
    workspaces: [{ id: 'w1', path: '/w/alpha', title: 'Alpha', sessionIds: ['s1'] }],
  }, { members: [
    ['user', 'alice', { label: '爱丽丝' }],
    ['user', 'bob', { label: '鲍勃' }],
    ['user', 'root', { label: '管理员甲' }],
    ['group', 'group-1'],
  ] });
  h.client.emit('authenticated');

  // No binding: every authorized principal plus every administrator, admins marked.
  const unbound = await h.bridge.shareReply('s1', '网页回复');
  assert.deepEqual(unbound, {
    ok: false, needsRecipient: true,
    candidates: [
      { kind: 'user', id: 'alice', label: '爱丽丝', admin: false },
      { kind: 'user', id: 'bob', label: '鲍勃', admin: false },
      { kind: 'user', id: 'root', label: '管理员甲', admin: true },
      { kind: 'user', id: 'boss', label: 'boss', admin: true },
      { kind: 'group', id: 'group-1', label: 'group-1', admin: false },
    ],
  });
  assert.deepEqual(sentChats(h), [], 'nothing is sent before a recipient is chosen');

  const toBob = await h.bridge.shareReply('s1', '网页回复', { kind: 'user', id: 'bob' });
  assert.deepEqual(toBob, { ok: true, sentTo: '鲍勃' });
  await settle();
  assert.deepEqual(sentChats(h), ['bob'], 'only the chosen member receives it');
  const memberText = h.client.sends[0].body.markdown.content;
  assert.ok(memberText.includes('网页回复'));
  assert.equal(memberText.includes('定位码'), false, 'a member gets no quote pointer or footer');
  assert.equal(memberText.includes('引用'), false);

  const toAdmin = await h.bridge.shareReply('s1', '给管理员', { kind: 'user', id: 'root' });
  assert.deepEqual(toAdmin, { ok: true, sentTo: '管理员甲' });
  await settle();
  assert.equal(sentChats(h).at(-1), 'root');
  assert.ok(h.client.sends.at(-1).body.markdown.content.includes('定位码'),
    'an administrator can still quote the share to continue the Session');

  const stranger = await h.bridge.shareReply('s1', '不该发出', { kind: 'user', id: 'mallory' });
  assert.deepEqual(stranger, { ok: false, error: '这个收件人不能接收该会话的分享，请重新选择。' });
  await settle();
  assert.equal(sentChats(h).includes('mallory'), false);

  // One bound owner: direct send, no picker and no broadcast to administrators.
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const direct = await h.bridge.shareReply('session-created-1', '直接给绑定人');
  assert.deepEqual(direct, { ok: true, sentTo: '爱丽丝' });
  await settle();
  assert.equal(sentChats(h).at(-1), 'alice', 'only the bound owner receives the share');
  assert.equal(h.client.sends.at(-1).body.markdown.content.includes('定位码'), false);

  // Several bindings on one Session: choose one of the bound chats only.
  await h.store.update('user:bob', { sessionId: 'session-created-1' });
  const several = await h.bridge.shareReply('session-created-1', '多人绑定');
  assert.equal(several.ok, false);
  assert.equal(several.needsRecipient, true);
  assert.deepEqual(several.candidates.map(candidate => candidate.id), ['alice', 'bob']);
  const toBoundBob = await h.bridge.shareReply('session-created-1', '给鲍勃', { kind: 'user', id: 'bob' });
  assert.deepEqual(toBoundBob, { ok: true, sentTo: '鲍勃' });
  await settle();
  assert.equal(sentChats(h).at(-1), 'bob');

  // A group chat bound to the Session receives it directly.
  await h.store.update('group:group-1', { sessionId: 's-group' });
  const toGroup = await h.bridge.shareReply('s-group', '群里分享');
  assert.deepEqual(toGroup, { ok: true, sentTo: 'group-1' });
  await settle();
  assert.equal(sentChats(h).at(-1), 'group-1');
  h.stop();
});

test('a share with only one person in the settings goes straight to that person, never offering group chats', async () => {
  const h = await harness({ adminUserIds: ['root'] }, {
    workspaces: [{ id: 'w1', path: '/w/alpha', title: 'Alpha', sessionIds: ['s1'] }],
  }, { members: [['group', 'group-1', { label: '他的群' }]] });
  h.client.emit('authenticated');
  const direct = await h.bridge.shareReply('s1', '本地单人分享');
  assert.deepEqual(direct, { ok: true, sentTo: 'root' },
    'one person and a group binding: the person is chosen directly, no picker');
  await settle();
  assert.deepEqual(sentChats(h), ['root']);
  assert.equal(h.client.sends[0].body.markdown.content.includes('他的群'), false);

  const refused = await h.bridge.shareReply('s1', '不该发给群', { kind: 'group', id: 'group-1' });
  assert.deepEqual(refused, { ok: false, error: '这个收件人不能接收该会话的分享，请重新选择。' });
  await settle();
  assert.equal(sentChats(h).includes('group-1'), false);
  h.stop();
});

test('a muted administrator still receives their own Session, selected Session and system notices', async () => {
  const h = await harness({ adminUserIds: ['root'], adminBroadcastMuted: ['root'] }, {
    workspaces: [{ id: 'w1', path: '/w/alpha', title: 'Alpha', sessionIds: ['s1'] }],
  }, { members: [['user', 'root'], ['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('我的问题', { chat: 'root', user: 'root' });
  const own = await h.endTurn('session-created-1', { text: '我的结果' });
  assert.ok(own.includes('root'), 'own bound Session is still delivered');

  await h.send('/session s1', { chat: 'root', user: 'root' });
  const selected = await h.endTurn('s1', { text: '选中的结果' });
  assert.ok(selected.includes('root'), 'the currently selected Session is still delivered');

  h.bridge.notify('root', '授权成功', 'authorized');
  await settle();
  assert.ok(h.client.sends.some(send => send.chat === 'root' && send.body.markdown.content.includes('授权成功')),
    'system notices are not Session broadcasts');
  h.stop();
});

test('only administrators may list or switch Sessions; everyone else stays on their own', async () => {
  const h = await harness({}, { workspaces: [{ id: 'w1', path: '/w/alpha', title: 'Alpha', sessionIds: ['s1', 's2'] }] });
  await h.send('/session');
  assert.match(lastReply(h), /只有插件配置里列出的管理员/);
  await h.send('/session s1');
  assert.match(lastReply(h), /只有插件配置里列出的管理员/);
  await h.send('/use s1');
  assert.match(lastReply(h), /命令已更新/);
  await h.send('继续自己的工作');
  assert.equal(h.ctx.prompts.at(-1).sessionId, 'session-created-1', 'still the personal Session');
  const quoted = '> 引用（回复）这条消息即可继续该会话（定位码 s1）。';
  await h.send('看看这个', { quote: quoted });
  assert.equal(h.ctx.prompts.at(-1).sessionId, 'session-created-1', 'a quote cannot move a non-admin');
  assert.equal(h.journal.find('wecom.quote').at(-1).outcome, 'not-admin');
  h.stop();
});

test('an administrator command is refused in a group chat, whoever sends it', async () => {
  const alpha = join(scratchRoot, 'group-refusal-alpha');
  mkdirSync(alpha, { recursive: true });
  const h = await harness({ adminUserIds: ['root'] }, {
    workspaces: [{ id: 'w1', path: alpha, title: 'Alpha', sessionIds: ['s1'] }],
  }, { members: [['user', 'root'], ['user', 'alice'], ['group', 'group-1']] });
  await h.send('大家好', { chat: 'group-1', user: 'root' });
  const created = h.ctx.creates.length;
  // The Session in a group chat is shared, so these commands are not run there
  // — not even for the administrator who would be allowed in a single chat.
  for (const command of ['/new', '/session', '/reset']) {
    await h.send(command, { chat: 'group-1', user: 'root' });
    assert.match(lastReply(h), /管理员命令只能在单聊中使用/, command);
  }
  assert.equal(h.ctx.creates.length, created, 'no Session is created from a group');

  // A member hears the rank reason, and nothing runs either.
  await h.send('/new', { chat: 'group-1', user: 'alice' });
  assert.match(lastReply(h), /需要管理员权限/);
  assert.equal(h.ctx.creates.length, created);

  // In a single chat the same administrator command goes through: it first
  // asks which Workspace on a card, and the numbered fallback completes the choice.
  await h.send('/new', { chat: 'root', user: 'root' });
  const picker = lastCard(h);
  assert.match(picker.main_title.title, /选择 Workspace/);
  assert.match(picker.horizontal_content_list.map(row => row.value).join('\n'), /Alpha/);
  await h.send('/new 1', { chat: 'root', user: 'root' });
  assert.match(lastReply(h), /已创建并切换到新会话/);
  assert.equal(h.ctx.creates.length, created + 1);
  h.stop();
});

test('an administrator can switch Sessions, and /reset returns to their own membership', async () => {
  const h = await harness({ adminUserIds: ['root'] }, {
    workspaces: [{ id: 'w1', path: '/w/alpha', title: 'Alpha', sessionIds: ['s1', 's2'] }],
  }, { members: [['user', 'root']] });
  await h.send('/session', { chat: 'root', user: 'root' });
  const sessionPicker = lastCard(h);
  assert.equal(sessionPicker.main_title.title, '🗂 选择会话');
  assert.match(sessionPicker.horizontal_content_list.map(row => row.value).join('\n'), /Alpha 任务/);
  await h.send('/session s1', { chat: 'root', user: 'root' });
  assert.match(lastReply(h), /已切换到《Alpha 任务》/);
  await h.send('操作别人的会话', { chat: 'root', user: 'root' });
  assert.equal(h.ctx.prompts.at(-1).sessionId, 's1');
  assert.equal(h.store.get('user:root').sessionId, '', 'their own row has no Session yet: the switch took precedence');
  assert.equal(h.ctx.creates.length, 0, 'no Session was created while they were switched elsewhere');
  await h.send('/reset', { chat: 'root', user: 'root' });
  assert.match(lastReply(h), /已放弃切换/);
  await h.send('回自己的会话', { chat: 'root', user: 'root' });
  assert.equal(h.ctx.prompts.at(-1).sessionId, 'session-created-1');
  assert.equal(h.store.get('user:root').sessionId, 'session-created-1');
  h.stop();
});

test('an administrator may quote a notice to jump to that Session; a bad quote changes nothing', async () => {
  const h = await harness({ adminUserIds: ['root'] }, {
    workspaces: [{ id: 'w1', path: '/w/alpha', title: 'Alpha', sessionIds: ['s1', 's2'] }],
  }, { members: [] });
  await h.send('/session s2', { chat: 'root', user: 'root' });
  assert.match(lastReply(h), /已切换到《Beta 任务》/);
  await h.send('继续', { chat: 'root', user: 'root' });
  assert.equal(h.ctx.prompts.at(-1).sessionId, 's2');
  await h.send('继续', { chat: 'root', user: 'root', quote: '> 引用（回复）这条消息即可继续该会话（定位码 zzzzzz999999）。' });
  assert.equal(h.ctx.prompts.at(-1).sessionId, 's2', 'an unresolvable quote keeps the selection');
  assert.equal(h.journal.find('wecom.quote').at(-1).outcome, 'not-found');
  h.stop();
});

test('/new is administrator-only, creates a Session and switches to it', async () => {
  // A member cannot create arbitrary Sessions: that is what the operator commands are for.
  const member = await harness({}, {}, { members: [['user', 'alice']] });
  await member.send('/new');
  assert.match(lastReply(member), /需要管理员权限/);
  assert.equal(member.ctx.creates.length, 0);
  member.stop();

  const h = await harness({ adminUserIds: ['root'] }, {}, { members: [['user', 'alice']] });
  await h.send('/new', { chat: 'root', user: 'root' });
  assert.match(lastReply(h), /已创建并切换到新会话/);
  assert.equal(h.ctx.creates.length, 1);
  assert.equal(h.ctx.creates[0].workspaceId, h.ctx.registry.list()[0].id, 'created in the plugin Workspace');
  // The switch is what makes the next message continue the new Session.
  await h.send('开始吧', { chat: 'root', user: 'root' });
  assert.equal(h.ctx.prompts.at(-1).sessionId, 'session-created-1');
  h.stop();
});

test('the group model is installed on a new Session and the DSH default is restored', async () => {
  const h = await harness({}, {}, {
    group: { provider: 'deepseek-account', model: 'deepseek-reasoner', reasoningEffort: 'low' },
  });
  await h.send('你好');
  assert.deepEqual(h.ctx.selections, [{
    sessionId: 'session-created-1',
    provider: 'deepseek-account', model: 'deepseek-reasoner', reasoningEffort: 'low',
  }]);
  assert.deepEqual(h.ctx.defaultSaves, [{ provider: 'deepseek-account', model: 'deepseek-chat' }],
    'the operator\'s own DSH default model is put back');
  h.stop();
});

test('a group preset composes the Session it creates, once', async () => {
  const h = await harness({}, {}, { group: { preset: 'ptc' } });
  await h.send('你好');
  assert.equal(h.ctx.creates.length, 1);
  assert.equal(h.ctx.creates[0].agentPreset, 'ptc', 'the Session is created with the group preset');
  assert.equal(h.journal.find('binding.session.created')[0].preset, 'ptc');
  await h.send('继续');
  assert.equal(h.ctx.creates.length, 1, 'a preset is a creation fact: the same Session is reused');
  h.stop();
});

test('a group without a preset lets DSH compose its default', async () => {
  const h = await harness();
  await h.send('你好');
  assert.equal('agentPreset' in h.ctx.creates[0], false);
  assert.equal(h.journal.find('binding.session.created')[0].preset, null);
  h.stop();
});

test('every member of a group shares its Workspace and model', async () => {
  const h = await harness({}, {}, {
    group: { workspace: TEST_WORKSPACE_PATH, provider: 'deepseek-account', model: 'deepseek-reasoner' },
    members: [['user', 'alice'], ['user', 'bob']],
  });
  await h.send('你好');
  await h.send('你好', { chat: 'bob', user: 'bob' });
  assert.deepEqual(h.ctx.selections.map(selection => selection.model), ['deepseek-reasoner', 'deepseek-reasoner']);
  assert.deepEqual(h.ctx.creates.map(create => create.workspaceId), ['w1', 'w1']);

  // A later model change is applied to the Sessions the group already owns.
  await h.setGroup({ model: 'deepseek-chat' });
  await h.send('再来');
  assert.equal(h.ctx.selections.at(-1).model, 'deepseek-chat');
  assert.equal(h.ctx.selections.at(-1).sessionId, 'session-created-1');
  h.stop();
});

test('a group with no model leaves the DSH default alone', async () => {
  const h = await harness();
  await h.send('你好');
  assert.deepEqual(h.ctx.selections, []);
  assert.deepEqual(h.ctx.defaultSaves, []);
  h.stop();
});

test('a leading @mention in a group message is stripped before routing and prompting', async () => {
  const h = await harness({}, {}, { members: [['group', 'group-1']] });
  await h.send('@DSH 继续工作吧', { chat: 'group-1', user: 'alice' });
  assert.deepEqual(h.ctx.prompts.at(-1).content, [{ type: 'text', text: '继续工作吧' }]);
  await h.send('@DSH /status', { chat: 'group-1', user: 'alice' });
  assert.match(lastReply(h), /当前状态/);
  h.stop();
});

test('a group message that is only a mention has nothing left after stripping', async () => {
  const h = await harness({}, {}, { members: [['group', 'group-1']] });
  await h.send('@DSH', { chat: 'group-1', user: 'alice' });
  assert.match(lastReply(h), /消息内容为空/);
  h.stop();
});

test('a single question is answered from the bound chat with the short code', async () => {
  const h = await harness();
  h.client.emit('authenticated');
  await h.send('hi');
  let delegated = 0;
  const ask = h.bridge.onQuestion({
    agent: { id: 'session-created-1' },
    questions: [{ id: 'choice', question: 'Pick one?', options: [{ label: 'yes' }, { label: 'no' }] }],
  }, async () => { delegated++; return { answers: [] }; });
  await settle();
  // A single-choice question is a card; its typed form works with the same code.
  const card = h.client.sends.at(-1).body.template_card;
  const code = card.task_id.replace('qst_', '');
  assert.match(code, /^[a-z0-9]{6}$/);
  await h.send(`/answer ${code} 2`);
  assert.deepEqual(await ask, { answers: [{ id: 'choice', selected: ['no'] }] });
  assert.equal(delegated, 0);
  h.stop();
});

test('several questions stay a typed reply that names its code, ids and examples', async () => {
  const h = await harness({ answerTimeoutMs: 1_800_000 });
  h.client.emit('authenticated');
  await h.send('hi');
  const ask = h.bridge.onQuestion({
    agent: { id: 'session-created-1' },
    questions: [
      { id: 'tools', question: 'Which?', multiSelect: true, options: [{ label: 'a' }, { label: 'b' }, { label: 'c' }] },
      { id: 'why', question: 'Why?' },
    ],
  }, async () => ({ answers: [] }));
  await settle();
  const notice = h.client.sends.at(-1).body.markdown.content;
  const code = notice.match(/\/answer ([a-z0-9]{6}) /)?.[1];
  assert.ok(code, notice);
  assert.match(notice, /`tools`/, 'each question shows the id the reply must name');
  assert.match(notice, /`why`/);
  assert.match(notice, /30 分钟内有效/);
  await h.send(`/answer ${code} tools 1,3`);
  await h.send(`/answer ${code} why 因为需要`);
  assert.deepEqual(await ask, { answers: [{ id: 'tools', selected: ['a', 'c'] }, { id: 'why', selected: [], custom: '因为需要' }] });
  h.stop();
});

test('an unanswered question falls back to the DSH page', async () => {
  const h = await harness({ answerTimeoutMs: 20 });
  await h.send('hi');
  const result = await h.bridge.onQuestion({
    agent: { id: 'session-created-1' }, questions: [{ id: 'q', question: 'Q?' }],
  }, async () => ({ answers: [{ id: 'q', selected: [], custom: 'DSH' }] }));
  assert.equal(result.answers[0].custom, 'DSH');
  h.stop();
});

test('a question-timeout edit reaches the running bridge for the next question', async () => {
  // The bridge started with a minute; the ⑤ card now says 20ms. The next
  // question must use the new value, not a snapshot taken at construction.
  const h = await harness({ answerTimeoutMs: 60_000 });
  await h.send('hi');
  h.bridge.updateSettings({ ...h.settings, answerTimeoutMs: 20 });
  const result = await h.bridge.onQuestion({
    agent: { id: 'session-created-1' }, questions: [{ id: 'q', question: 'Q?' }],
  }, async () => ({ answers: [{ id: 'q', selected: [], custom: 'DSH' }] }));
  assert.equal(result.answers[0].custom, 'DSH');
  h.stop();
});

test('a stale code can never answer a newer question with the same id', async () => {
  const h = await harness();
  h.client.emit('authenticated');
  await h.send('hi');
  const request = { agent: { id: 'session-created-1' }, questions: [{ id: 'same', question: 'Again?' }] };
  const first = h.bridge.onQuestion(request, async () => ({ answers: [] }));
  await settle();
  const firstCode = h.client.sends.at(-1).body.markdown.content.match(/\/answer ([a-z0-9]{6})/)[1];
  await h.send(`/answer ${firstCode} first answer`);
  assert.equal((await first).answers[0].custom, 'first answer');
  const second = h.bridge.onQuestion(request, async () => ({ answers: [] }));
  await settle();
  const secondCode = h.client.sends.at(-1).body.markdown.content.match(/\/answer ([a-z0-9]{6})/)[1];
  assert.notEqual(secondCode, firstCode);
  await h.send(`/answer ${firstCode} stale`);
  assert.match(lastReply(h), /该请求已处理或已结束/);
  await h.send(`/answer ${secondCode} fresh`);
  assert.equal((await second).answers[0].custom, 'fresh');
  h.stop();
});

test('plan reviews and hidden details stay in DSH and are only announced', async () => {
  const h = await harness();
  h.client.emit('authenticated');
  await h.send('hi');
  const result = await h.bridge.onQuestion({ agent: { id: 'session-created-1' },
    questions: [{ id: 'plan', question: 'Approve?', intent: { kind: 'plan-review', approve: 'yes' }, detail: 'secret plan content' }] },
  async () => ({ answers: [{ id: 'plan', selected: ['DSH'] }] }));
  assert.deepEqual(result.answers, [{ id: 'plan', selected: ['DSH'] }]);
  await settle();
  assert.match(h.client.sends.at(-1).body.markdown.content, /DSH 页面/);
  assert.doesNotMatch(h.client.sends.at(-1).body.markdown.content, /secret plan/);
  h.stop();
});

test('a request with no administrator immediately delegates and never grants approval to a group', async () => {
  const off = await harness();
  await off.send('hi');
  assert.equal(await off.bridge.onApproval({ agent: { id: 'session-created-1' }, toolName: 'bash' }, async () => 'rejected'), 'rejected');
  off.stop();

  const group = await harness({ remoteApprovals: true }, {}, { members: [['group', 'group-1']] });
  await group.send('hi', { chat: 'group-1', user: 'alice' });
  assert.equal(await group.bridge.onApproval(
    { agent: { id: 'session-created-1' }, toolName: 'bash' }, async () => 'unavailable',
  ), 'unavailable', 'a group is only told about the request');
  group.stop();
});

test('each remote approval has a fresh code; an old code cannot approve a later call', async () => {
  const h = await harness({ remoteApprovals: true, adminUserIds: ['root'] }, {}, {
    members: [['user', 'root'], ['user', 'alice'], ['group', 'group-1']],
  });
  h.client.emit('authenticated');
  await h.send('hi');
  const first = h.bridge.onApproval({ agent: { id: 'session-created-1' }, toolName: 'bash', callId: 'first' }, async () => 'unavailable');
  await settle();
  const firstCode = approvalNonce(h.client.sends.at(-1));
  await h.send(`/deny ${firstCode}`, { chat: 'root', user: 'root' });
  assert.equal(await first, 'rejected');
  const second = h.bridge.onApproval({ agent: { id: 'session-created-1' }, toolName: 'bash', callId: 'second' }, async () => 'unavailable');
  await settle();
  const secondCode = approvalNonce(h.client.sends.at(-1));
  assert.notEqual(secondCode, firstCode);
  await h.send(`/approve ${firstCode}`, { chat: 'root', user: 'root' });
  assert.match(lastReply(h), /该请求已处理或已结束/);
  await h.send(`/approve ${secondCode}`, { chat: 'group-1', user: 'alice' });
  assert.match(lastReply(h), /需要管理员权限/, 'a group chat never answers an approval');
  await h.send(`/approve ${secondCode}`, { chat: 'root', user: 'root' });
  assert.equal(await second, 'allowed-once');
  h.stop();
});

test('every per-Session notice carries a locator code that resolves back to it', async () => {
  const h = await harness({ adminUserIds: ['root'] }, {
    workspaces: [{ id: 'w1', path: '/w/alpha', title: 'Alpha', sessionIds: ['s2'] }],
  });
  h.client.emit('authenticated');
  await h.endTurn('s2', { text: '完成' });
  const text = h.client.sends.at(-1).body.markdown.content;
  const token = extractSessionPointer(text);
  assert.ok(token, 'the notice carries a locator code');
  assert.match(text, /定位码/);
  assert.notEqual(token, 'session-');
  h.stop();
});

test('a prompt round records the request, the reply, the DSH response and the turn metadata', async () => {
  const h = await harness();
  h.client.emit('authenticated');
  await h.send('请修复登录');
  const requestId = h.ctx.prompts[0].requestId;
  assert.equal(h.rounds.hasPending('session-created-1'), true);
  await h.endTurn('session-created-1', { text: '已修复', promptIds: [requestId] });
  const round = h.journal.find('round.complete').at(-1);
  assert.equal(round.outcome, 'turn-ended');
  assert.equal(round.sessionId, 'session-created-1');
  assert.equal(round.request.text, '请修复登录');
  assert.equal(round.response.assistant, '已修复');
  assert.match(round.response.replies[0], /已提交给 DSH/);
  assert.deepEqual(round.response.notifiedChats, ['alice']);
  assert.deepEqual(round.metadata.toolCalls, { bash: 1 });
  assert.equal(round.metadata.turnDurationMs, 3000);
  const inbound = h.journal.find('wecom.message')[0];
  assert.equal(inbound.frame.body.response_url, '[redacted]');
  assert.equal(h.rounds.hasPending('session-created-1'), false);
  h.stop();
});

test('an accepted message is never kept in memory, and refused text is bounded', async () => {
  const h = await harness();
  await h.send('secret accepted text');
  assert.equal(JSON.stringify(h.observations.rejected(() => false)).includes('secret accepted text'), false);
  await h.send('x'.repeat(500), { chat: 'mallory', user: 'mallory' });
  const [row] = h.observations.rejected(() => false);
  assert.equal(row.id, 'mallory');
  assert.equal(row.text.length, 121, 'a bounded excerpt plus the ellipsis');
  assert.equal(Object.isFrozen(row), true);
  h.stop();
});

test('an administrator cannot implicitly authorize a group chat or switch it through a quote', async () => {
  const h = await harness({ adminUserIds: ['root'] }, {}, { members: [] });
  await h.send('hi', { chat: 'group-1', user: 'root' });
  assert.match(lastReply(h), /用户未授权/);
  assert.equal(h.store.get('group:group-1'), undefined);
  assert.equal(h.ctx.creates.length, 0);
  await h.authorize('group', 'group-1');
  await h.send('群的消息', { chat: 'group-1', user: 'root', quote: '> 引用（回复）这条消息即可继续该会话（定位码 s1）。' });
  assert.equal(h.ctx.prompts.at(-1).sessionId, 'session-created-1');
  h.stop();
});

test('demotion or a narrower scope invalidates a prompt still awaiting its reply ACK', async () => {
  for (const patch of [{ adminUserIds: [] }, { adminWorkspaces: ['/not/alpha'] }]) {
    const h = await harness({ adminUserIds: ['root'] }, {
      workspaces: [{ id: 'w1', path: '/w/alpha', title: 'Alpha', sessionIds: ['s1'] }],
    }, { members: [['user', 'root']] });
    await h.send('/session s1', { chat: 'root', user: 'root' });
    let release;
    h.client.replyStream = () => new Promise(resolve => { release = resolve; });
    h.client.emit('message', frame('must not reach the foreign Session', { chat: 'root', user: 'root' }));
    assert.ok(await until(() => Boolean(release)));
    h.bridge.updateSettings({ ...h.settings, ...patch });
    release({});
    await h.bridge.whenIdle();
    assert.equal(h.ctx.prompts.length, 0, JSON.stringify(patch));
    h.stop();
  }
});

test('a group move during the passive ACK never submits to the old Session', async () => {
  const h = await harness();
  await h.send('first');
  const next = await h.addGroup('新分组');
  let release;
  const replyStream = h.client.replyStream;
  h.client.replyStream = () => new Promise(resolve => { release = resolve; });
  h.client.emit('message', frame('racing with the move'));
  assert.ok(await until(() => Boolean(release)));
  await h.store.update('user:alice', { groupId: next.id });
  h.client.replyStream = replyStream;
  release({});
  await h.bridge.whenIdle();
  assert.equal(h.ctx.prompts.length, 1, 'only the first, pre-move message was submitted');
  assert.match(lastReply(h), /分组或会话已变更/);
  assert.equal(h.store.get('user:alice').sessionId, '');
  await h.send('next');
  assert.equal(h.ctx.prompts.at(-1).sessionId, 'session-created-2');
  h.stop();
});

test('narrowing Workspace scope or replacing administrators retires existing nonces immediately', async () => {
  for (const patch of [{ adminWorkspaces: ['/different/workspace'] }, { adminUserIds: ['new-admin'] }]) {
    const h = await harness({ remoteApprovals: true, adminUserIds: ['root'] });
    h.client.emit('authenticated');
    let fallback = 0;
    const request = h.bridge.onApproval({ agent: { id: 's1' }, toolName: 'bash' }, async () => { fallback++; return 'unavailable'; });
    assert.ok(await until(() => h.client.sends.length > 0));
    const nonce = approvalNonce(h.client.sends.at(-1));
    h.bridge.updateSettings({ ...h.settings, ...patch });
    assert.equal(await request, 'unavailable');
    assert.equal(fallback, 1);
    await h.send(`/approve ${nonce}`, { chat: 'root', user: 'root' });
    assert.doesNotMatch(lastReply(h), /已允许本次工具调用/);
    h.stop();
  }
});

test('queued Session notifications re-check demotions, scope and membership when reconnecting', async () => {
  for (const change of ['demote', 'scope', 'move']) {
    const h = await harness({ adminUserIds: ['root'] });
    await h.send('first');
    await h.endTurn('session-created-1', { text: 'private old-session content' });
    assert.equal(h.client.sends.length, 0, 'still offline');
    if (change === 'demote') h.bridge.updateSettings({ ...h.settings, adminUserIds: [] });
    if (change === 'scope') h.bridge.updateSettings({ ...h.settings, adminWorkspaces: ['/not/the/workspace'] });
    if (change === 'move') {
      const group = await h.addGroup('新分组');
      await h.store.update('user:alice', { groupId: group.id });
    }
    h.client.emit('authenticated');
    await settle();
    assert.deepEqual(sentChats(h), change === 'move' ? ['root'] : ['alice'], change);
    h.stop();
  }
});

test('a routing edit invalidates an archive command awaiting Session details', async () => {
  for (const change of ['move', 'remove']) {
    const h = await harness();
    await h.send('first');
    let release;
    h.bridge.directory.describe = () => new Promise(resolve => { release = resolve; });
    h.client.emit('message', frame('/delete confirm'));
    assert.ok(await until(() => Boolean(release)));
    if (change === 'move') {
      const group = await h.addGroup('新组');
      await h.store.update('user:alice', { groupId: group.id });
    } else await h.store.remove('user:alice');
    h.bridge.resetRouting('alice');
    release({ title: 'old Session' });
    await h.bridge.whenIdle();
    assert.deepEqual(h.ctx.registry.archivedCalls, [], change);
    h.stop();
  }
});

test('a moved member cannot answer a pending question from the previous Session', async () => {
  const h = await harness();
  h.client.emit('authenticated');
  await h.send('first');
  const controller = new AbortController();
  const ask = h.bridge.onQuestion({ agent: { id: 'session-created-1' }, signal: controller.signal,
    questions: [{ id: 'q', question: 'Question?' }] }, async () => ({ answers: [] }));
  assert.ok(await until(() => h.client.sends.length > 0));
  const nonce = h.client.sends.at(-1).body.markdown.content.match(/\/answer ([a-z0-9]{6})/)[1];
  const group = await h.addGroup('新组');
  await h.store.update('user:alice', { groupId: group.id });
  await h.send(`/answer ${nonce} answer`);
  assert.match(lastReply(h), /该提问不属于你当前可操作的会话/);
  controller.abort();
  assert.deepEqual(await ask, { answers: [] });
  h.stop();
});

test('demotion discards an administrator switch instead of resurrecting it after re-promotion', async () => {
  const h = await harness({ adminUserIds: ['root'] }, {
    workspaces: [{ id: 'w1', path: '/w/alpha', title: 'Alpha', sessionIds: ['s1'] }],
  }, { members: [['user', 'root']] });
  await h.send('/session s1', { chat: 'root', user: 'root' });
  h.bridge.updateSettings({ ...h.settings, adminUserIds: [] });
  h.bridge.updateSettings(h.settings);
  await h.send('continue', { chat: 'root', user: 'root' });
  assert.equal(h.ctx.prompts.at(-1).sessionId, 'session-created-1');
  h.stop();
});

test('stopping during the passive reply prevents a stale prompt', async () => {
  const h = await harness();
  let release;
  h.client.replyStream = () => new Promise(resolve => { release = resolve; });
  h.client.emit('message', frame('do not run after stop'));
  // Wait for the bridge to actually be mid-reply instead of guessing a tick
  // count: a slower filesystem needs more turns to get there.
  assert.ok(await until(() => typeof release === 'function'), 'the bridge is holding the reply');
  h.stop();
  release({});
  await h.bridge.whenIdle();
  await settle();
  assert.equal(h.ctx.prompts.length, 0);
});

test('a group Workspace that cannot be resolved answers with an explanation instead of prompting', async () => {
  const h = await harness({}, {}, { group: { workspace: '/definitely/not/here' } });
  await h.send('你好');
  assert.equal(h.ctx.prompts.length, 0);
  assert.equal(h.ctx.creates.length, 0);
  assert.match(lastReply(h), /无法在分组「默认分组」中创建会话/);
  assert.equal(h.journal.find('round.complete').at(-1).outcome, 'blocked');
  h.stop();
});

test('/whoami reports the group a sender belongs to', async () => {
  const h = await harness({}, {}, { members: [['user', 'alice', { label: '爱丽丝' }]] });
  await h.send('/whoami');
  assert.match(lastReply(h), /- \*\*分组\*\*：默认分组/);
  assert.match(lastReply(h), /alice/);
  h.stop();
});

test('/status reports the whole Session: Workspace, preset, model, effort, context, turn and state', async () => {
  const h = await harness();
  await h.send('你好');
  const row = h.ctx.rows.at(-1);
  row.running = true;
  row.projections = {
    values: {
      title: '工作会话',
      agentPreset: 'ptc',
      modelSelection: {
        lastUsed: { provider: 'deepseek-account', model: 'deepseek-reasoner', reasoningEffort: 'high' },
      },
      contextPressure: { projectedTokens: 12300, contextWindow: 128000 },
      turnOutline: [{ turn: 1 }, { turn: 3 }],
      sessionStats: { turns: 3, steps: 7 },
    },
  };
  await h.send('/status');
  const text = lastReply(h);
  assert.match(text, /工作会话/, 'the Session name');
  assert.match(text, /preset.*ptc/, 'the preset it runs');
  assert.match(text, /deepseek-account\/deepseek-reasoner/);
  assert.match(text, /effort.*high/);
  assert.match(text, /12\.3k \/ 128k（10%）/, 'context occupancy against the window');
  assert.match(text, /第 3 轮 · 累计 7 步/, 'turn and step progress');
  assert.match(text, /运行中/, 'and whether it is running right now');
  h.stop();
});

test('a Session the Bot creates keeps DSH automatic title instead of a synthetic name', async () => {
  const h = await harness({ adminUserIds: ['root'] }, {}, {
    members: [['user', 'root'], ['user', 'alice'], ['group', 'group-1']],
  });

  await h.send('你好');
  await h.send('大家好', { chat: 'group-1', user: 'bob' });
  await h.send('/new', { chat: 'root', user: 'root' });
  assert.equal(h.ctx.renames.length, 0, 'the plugin never pins a title on a new Session');
  assert.equal(h.ctx.titleRefreshes.length, 0, 'new Sessions have no legacy title to refresh');
  h.stop();
});

test('a legacy wecom-bot title is refreshed on the next prompt', async () => {
  const h = await harness({}, {
    sessions: [{
      sessionId: 's1', updatedAt: 200, running: false, blank: false, cwd: TEST_WORKSPACE_PATH,
      titleSource: 'user', projections: { values: { title: 'wecom-bot-alice' } },
    }],
  }, { members: [['user', 'alice']] });
  await h.store.update('user:alice', { sessionId: 's1' });
  h.ctx.liveSessions.set('s1', { id: 's1' });
  await h.send('你好');
  await settle();
  assert.deepEqual(h.ctx.titleRefreshes, [{ sessionId: 's1' }]);
  assert.equal(h.ctx.renames.length, 0);
  h.stop();
});

test('a deployment without the title service still creates Sessions', async () => {
  const h = await harness({}, { sessionTitle: false });
  await h.send('你好');
  assert.equal(h.ctx.renames.length, 0);
  assert.equal(h.ctx.prompts.length, 1, 'the message was still routed');
  h.stop();
});

test('/compact folds the Session history and reports what it replaced', async () => {
  const h = await harness();
  await h.send('你好');
  await h.send('/compact');
  assert.match(lastReply(h), /上下文已压缩/);
  assert.match(lastReply(h), /合并.*3 条历史/);
  assert.match(lastReply(h), /释放.*1234 tokens/);
  assert.equal(h.ctx.compactions.length, 1);
  assert.equal(h.ctx.compactions[0].agent.id, 'session-created-1');
  assert.deepEqual(h.ctx.agentResolutions, ['session-created-1'], 'a cold Session is resumed through the controller');
  h.stop();
});

test('/compact reads the service from the agent preset, not from the host plane', async () => {
  // The web-app composition disables the host-plane `compaction` row and
  // re-mounts it inside the agent preset's isolated group, so the plugin's own
  // context never provides it. Reading it there was the bug: /compact answered
  // 「当前 DSH 没有挂载上下文压缩服务」 on every deployment with presets.
  const h = await harness({}, { compactScope: 'preset' });
  await h.send('你好');
  await h.send('/compact');
  assert.match(lastReply(h), /上下文已压缩/);
  assert.equal(h.ctx.compactions.length, 1, 'the preset-scoped service ran');
  h.stop();
});

test('/compact still works where the backend stays on the host plane', async () => {
  const h = await harness({}, { compactScope: 'host' });
  await h.send('你好');
  await h.send('/compact');
  assert.match(lastReply(h), /上下文已压缩/);
  h.stop();
});

test('/compact says which composition is missing the service', async () => {
  const h = await harness({}, { compactScope: 'none' });
  await h.send('你好');
  await h.send('/compact');
  assert.match(lastReply(h), /上下文压缩失败/);
  assert.match(lastReply(h), /preset 没有挂载上下文压缩服务/);
  h.stop();
});

test('/compact explains a busy Session instead of dumping a DSH error', async () => {
  const busy = Object.assign(new Error('busy'), { code: 'busy' });
  const h = await harness({}, { compactError: busy });
  await h.send('你好');
  await h.send('/compact');
  assert.match(lastReply(h), /上下文压缩失败/);
  assert.match(lastReply(h), /会话正忙/);
  h.stop();
});

test('/compact says so when DSH finds nothing worth folding', async () => {
  const h = await harness({}, { compactResult: null });
  await h.send('你好');
  await h.send('/compact');
  assert.match(lastReply(h), /没有可压缩的历史/);
  h.stop();
});

test('/delete warns first, then archives the Session and clears the binding', async () => {
  const h = await harness();
  await h.send('你好');
  assert.equal(h.store.get('user:alice').sessionId, 'session-created-1');

  await h.send('/delete');
  assert.match(lastReply(h), /归档会话会清空它的记忆/);
  assert.match(lastReply(h), /\/delete confirm/);
  assert.equal(h.ctx.registry.archivedCalls.length, 0, 'nothing happens before the confirmation');

  await h.send('/delete confirm');
  assert.match(lastReply(h), /会话已归档/);
  assert.deepEqual(h.ctx.registry.archivedCalls, [{ sessionId: 'session-created-1', options: { stopActivity: true } }]);
  assert.equal(h.store.get('user:alice').sessionId, '', 'the next message creates a new Session');

  // The new Session comes from the group's current defaults, as promised.
  await h.send('再来一次');
  assert.equal(h.ctx.creates.length, 2);
  assert.equal(h.ctx.prompts.at(-1).sessionId, 'session-created-2');
  h.stop();
});

test('/delete in a group chat needs an administrator, and says why', async () => {
  const h = await harness({ adminUserIds: ['root'] }, {}, { members: [['group', 'group-1'], ['user', 'root']] });
  await h.send('大家好', { chat: 'group-1', user: 'alice' });
  await h.send('/delete', { chat: 'group-1', user: 'alice' });
  // Not the generic rank refusal: the Session itself is shared, and the member
  // probably meant their own — so the reply says that and points at the 单聊.
  assert.match(lastReply(h), /群聊的会话记录只有管理员可以归档/);
  assert.match(lastReply(h), /只有管理员可以归档/);
  assert.match(lastReply(h), /自己的专属会话/);
  assert.match(lastReply(h), /单聊/);
  assert.match(lastReply(h), /\/delete/);
  assert.doesNotMatch(lastReply(h), /需要管理员权限/);
  await h.send('/delete', { chat: 'group-1', user: 'root' });
  assert.match(lastReply(h), /归档会话会清空它的记忆/);
  h.stop();
});

test('/compact in a group chat gives the same group-specific refusal', async () => {
  const h = await harness({}, {}, { members: [['group', 'group-1']] });
  await h.send('大家好', { chat: 'group-1', user: 'alice' });
  await h.send('/compact', { chat: 'group-1', user: 'alice' });
  assert.match(lastReply(h), /群聊的会话记录只有管理员可以压缩/);
  assert.match(lastReply(h), /单聊/);
  h.stop();
});

test('/new and /session pick a Workspace and a Session from cards', async () => {
  // A Workspace must resolve to a real directory: `/new` creates a Session there.
  const alpha = join(scratchRoot, 'alpha');
  const beta = join(scratchRoot, 'beta');
  mkdirSync(alpha, { recursive: true });
  mkdirSync(beta, { recursive: true });
  const h = await harness({ adminUserIds: ['root'] }, {
    workspaces: [
      { id: 'w1', path: alpha, title: 'Alpha', sessionIds: ['s1'] },
      { id: 'w2', path: beta, title: 'Beta', sessionIds: ['s2'] },
    ],
  }, { members: [['user', 'root']] });
  h.client.emit('authenticated');
  const root = { chat: 'root', user: 'root' };

  await h.send('/new', root);
  const newPicker = lastCard(h);
  assert.equal(newPicker.card_type, 'button_interaction');
  assert.match(newPicker.task_id, /^adm_/);
  assert.match(newPicker.main_title.title, /选择 Workspace/);
  assert.match(newPicker.main_title.desc, /共 2 个/);
  assert.equal(h.client.replies.at(-1)?.card, newPicker, 'the card is the passive reply itself');
  assert.equal(h.client.sends.length, 0, 'and no second message repeats the list as text');
  const rows = newPicker.horizontal_content_list.map(row => row.value).join('\n');
  assert.match(rows, /Alpha/);
  assert.match(rows, /Beta/);
  assert.equal(h.ctx.creates.length, 0, 'nothing is created before the Workspace is chosen');

  h.client.emit('event.template_card_event', cardClick(newPicker.task_id, 'opt_1', root));
  await until(() => h.ctx.creates.length === 1
    && h.client.sends.some(send => /已创建并切换到新会话/.test(send.body.markdown?.content ?? '')));
  assert.equal(h.ctx.creates[0].workspaceId, 'w2', 'created in the chosen Workspace');
  assert.equal(h.store.adminWorkspace('root'), beta, 'the last chosen Workspace is remembered');
  assert.ok(h.client.cardUpdates.some(update => /已创建/.test(update.card.main_title.title)));

  const sendsBefore = h.client.sends.length;
  await h.send('/session', root);
  const workspaceCard = lastCard(h);
  assert.match(workspaceCard.main_title.title, /选择 Workspace/);
  assert.match(workspaceCard.sub_title_text, /当前：/, 'the current Session is named on the card');
  assert.match(workspaceCard.main_title.desc, /共 2 个/);
  assert.match(
    workspaceCard.horizontal_content_list.map(row => row.value).join('\n'),
    /Beta（当前）/,
    'the Workspace the current Session lives in is marked',
  );
  assert.equal(h.client.sends.length, sendsBefore, 'a picker never precedes its card with a text list');
  const beforeContinuation = h.client.sends.length;
  h.client.emit('event.template_card_event', cardClick(workspaceCard.task_id, 'opt_0', root));
  await until(() => h.client.cards.length >= 3);
  const sessionCard = lastCard(h);
  assert.equal(sessionCard.card_type, 'button_interaction', 'Alpha has one Session');
  assert.equal(sessionCard.main_title.title, '🗂 选择会话');
  const sessionRows = sessionCard.horizontal_content_list.map(row => row.value).join('\n');
  assert.match(sessionRows, /Alpha 任务/);
  assert.equal(h.client.sends.at(-1).body.template_card, sessionCard, 'the Session list is one card, not text plus a card');
  assert.ok(
    h.client.sends.slice(beforeContinuation).every(send => send.body.template_card),
    'the Workspace tap answers with the next card only',
  );
  h.client.emit('event.template_card_event', cardClick(sessionCard.task_id, 'opt_0', root));
  await until(() => h.client.sends.some(send => /已切换到《Alpha 任务》/.test(send.body.markdown?.content ?? '')));
  assert.ok(h.client.cardUpdates.some(update => /已切换/.test(update.card.main_title.title)));

  await h.send('继续这个会话', root);
  assert.equal(h.ctx.prompts.at(-1).sessionId, 's1', 'the switch is what the next message uses');
  h.stop();
});

test('a refused picker card falls back to the numbered list, and only then', async () => {
  const alpha = join(scratchRoot, 'fallback-alpha');
  const beta = join(scratchRoot, 'fallback-beta');
  mkdirSync(alpha, { recursive: true });
  mkdirSync(beta, { recursive: true });
  const h = await harness({ adminUserIds: ['root'] }, {
    workspaces: [
      { id: 'w1', path: alpha, title: 'Alpha', sessionIds: [] },
      { id: 'w2', path: beta, title: 'Beta', sessionIds: [] },
    ],
  }, { members: [['user', 'root']] });
  h.client.emit('authenticated');
  h.client.replyTemplateCard = async () => { throw new Error('errcode=42045, template card refused'); };
  await h.send('/new', { chat: 'root', user: 'root' });
  assert.match(lastReply(h), /选择 Workspace/);
  assert.match(lastReply(h), /1\. Alpha/);
  assert.match(lastReply(h), /\/new 序号/);
  assert.equal(h.client.cards.length, 0, 'the refused card is not counted as delivered');
  assert.equal(h.journal.find('wecom.reply').at(-1).fallback, 'markdown');
  h.stop();
});

test('typed /new and /session fallbacks use the numbers the cards showed', async () => {
  const alpha = join(scratchRoot, 'typed-alpha');
  const beta = join(scratchRoot, 'typed-beta');
  mkdirSync(alpha, { recursive: true });
  mkdirSync(beta, { recursive: true });
  const h = await harness({ adminUserIds: ['root'] }, {
    workspaces: [
      { id: 'w1', path: alpha, title: 'Alpha', sessionIds: ['s1'] },
      { id: 'w2', path: beta, title: 'Beta', sessionIds: ['s2'] },
    ],
  }, { members: [['user', 'root']] });
  h.client.emit('authenticated');
  const root = { chat: 'root', user: 'root' };

  await h.send('/new', root);
  await h.send('/new 1', root);
  assert.equal(h.ctx.creates.at(-1).workspaceId, 'w1');

  await h.send('/session', root);
  await h.send('/session 2', root);
  const sessionCard = lastCard(h);
  assert.equal(sessionCard.main_title.title, '🗂 选择会话');
  assert.match(sessionCard.horizontal_content_list.map(row => row.value).join('\n'), /Beta 任务/);
  await h.send('/session s2', root);
  assert.match(lastReply(h), /已切换到《Beta 任务》/);
  await h.send('继续', root);
  assert.equal(h.ctx.prompts.at(-1).sessionId, 's2');
  h.stop();
});

test('a picker card only answers to its own administrator in their private chat', async () => {
  const alpha = join(scratchRoot, 'authz-alpha');
  const beta = join(scratchRoot, 'authz-beta');
  mkdirSync(alpha, { recursive: true });
  mkdirSync(beta, { recursive: true });
  const h = await harness({ adminUserIds: ['root', 'other'] }, {
    workspaces: [
      { id: 'w1', path: alpha, title: 'Alpha', sessionIds: [] },
      { id: 'w2', path: beta, title: 'Beta', sessionIds: [] },
    ],
  }, { members: [['user', 'root'], ['user', 'other'], ['user', 'alice']] });
  h.client.emit('authenticated');
  const root = { chat: 'root', user: 'root' };
  await h.send('/new', root);
  const card = lastCard(h);

  // A member, and another administrator in their own private chat, can tap the
  // forwarded card: neither may act for the administrator who asked.
  h.client.emit('event.template_card_event', cardClick(card.task_id, 'opt_0', { chat: 'alice', user: 'alice' }));
  h.client.emit('event.template_card_event', cardClick(card.task_id, 'opt_1', { chat: 'other', user: 'other' }));
  await settle();
  assert.equal(h.ctx.creates.length, 0, 'only the asking administrator decides');
  assert.ok(h.journal.find('wecom.card.rejected').length >= 2);

  h.client.emit('event.template_card_event', cardClick(card.task_id, 'opt_1', root));
  assert.ok(await until(() => h.ctx.creates.length === 1), 'the asking administrator decides');
  assert.equal(h.ctx.creates[0].workspaceId, 'w2');
  h.stop();
});

test('a picker card can be cancelled, and a superseded card is retired without acting', async () => {
  const alpha = join(scratchRoot, 'cancel-alpha');
  const beta = join(scratchRoot, 'cancel-beta');
  mkdirSync(alpha, { recursive: true });
  mkdirSync(beta, { recursive: true });
  const h = await harness({ adminUserIds: ['root'] }, {
    workspaces: [
      { id: 'w1', path: alpha, title: 'Alpha', sessionIds: [] },
      { id: 'w2', path: beta, title: 'Beta', sessionIds: [] },
    ],
  }, { members: [['user', 'root']] });
  h.client.emit('authenticated');
  const root = { chat: 'root', user: 'root' };

  await h.send('/new', root);
  const cancelled = lastCard(h);
  h.client.emit('event.template_card_event', cardClick(cancelled.task_id, 'cancel', root));
  await settle();
  assert.equal(h.ctx.creates.length, 0, 'cancel never creates');
  assert.ok(h.client.cardUpdates.some(update => /已取消/.test(update.card.main_title.title)));

  // Asking again replaces the previous picker; its old buttons are dead.
  await h.send('/new', root);
  const superseded = lastCard(h);
  await h.send('/new', root);
  const updates = h.client.cardUpdates.length;
  h.client.emit('event.template_card_event', cardClick(superseded.task_id, 'opt_0', root));
  await settle();
  assert.equal(h.ctx.creates.length, 0, 'the old card cannot create after a newer /new');
  assert.equal(h.client.cardUpdates.length, updates + 1);
  assert.match(h.client.cardUpdates.at(-1).card.main_title.title, /已取消/);
  h.stop();
});

test('a routing edit retires a pending picker instead of letting it move the chat', async () => {
  const alpha = join(scratchRoot, 'routing-alpha');
  const beta = join(scratchRoot, 'routing-beta');
  mkdirSync(alpha, { recursive: true });
  mkdirSync(beta, { recursive: true });
  const h = await harness({ adminUserIds: ['root'] }, {
    workspaces: [
      { id: 'w1', path: alpha, title: 'Alpha', sessionIds: [] },
      { id: 'w2', path: beta, title: 'Beta', sessionIds: [] },
    ],
  }, { members: [['user', 'root']] });
  h.client.emit('authenticated');
  const root = { chat: 'root', user: 'root' };
  await h.send('/new', root);
  const card = lastCard(h);

  h.bridge.resetRouting('root');
  h.client.emit('event.template_card_event', cardClick(card.task_id, 'opt_0', root));
  await settle();
  assert.equal(h.ctx.creates.length, 0, 'a routing edit wins over the old card');
  assert.match(h.client.cardUpdates.at(-1).card.main_title.title, /已取消/);
  h.stop();
});

test('/new refuses when the notification scope covers no Workspace', async () => {
  const alpha = join(scratchRoot, 'scopeless-alpha');
  mkdirSync(alpha, { recursive: true });
  const h = await harness({ adminUserIds: ['root'], adminWorkspaces: ['/somewhere/else'] }, {
    workspaces: [{ id: 'w1', path: alpha, title: 'Alpha', sessionIds: [] }],
  }, { members: [['user', 'root']] });
  const root = { chat: 'root', user: 'root' };
  await h.send('/new', root);
  assert.match(lastReply(h), /没有可用的 Workspace/);
  assert.match(lastReply(h), /通知范围/);
  assert.equal(h.ctx.creates.length, 0);
  h.stop();
});

test('a scope edit retires a pending picker instead of retrying it under new powers', async () => {
  const alpha = join(scratchRoot, 'scope-edit-alpha');
  const beta = join(scratchRoot, 'scope-edit-beta');
  mkdirSync(alpha, { recursive: true });
  mkdirSync(beta, { recursive: true });
  const h = await harness({ adminUserIds: ['root'] }, {
    workspaces: [
      { id: 'w1', path: alpha, title: 'Alpha', sessionIds: [] },
      { id: 'w2', path: beta, title: 'Beta', sessionIds: [] },
    ],
  }, { members: [['user', 'root']] });
  h.client.emit('authenticated');
  const root = { chat: 'root', user: 'root' };
  await h.send('/new', root);
  const card = lastCard(h);

  h.bridge.updateSettings({ ...h.settings, adminWorkspaces: ['/somewhere/else'] });
  h.client.emit('event.template_card_event', cardClick(card.task_id, 'opt_0', root));
  await settle();
  assert.equal(h.ctx.creates.length, 0);
  assert.match(h.client.cardUpdates.at(-1).card.main_title.title, /已取消/);
  h.stop();
});

test('a Workspace list longer than one card is split, and a global index picks the right Workspace', async () => {
  const directories = Array.from({ length: 20 }, (_, index) => {
    const path = join(scratchRoot, `split-${index}`);
    mkdirSync(path, { recursive: true });
    return path;
  });
  const h = await harness({ adminUserIds: ['root'] }, {
    workspaces: directories.map((path, index) => ({
      id: `w${index + 1}`, path, title: `Workspace ${index + 1}`, sessionIds: [],
    })),
  }, { members: [['user', 'root']] });
  h.client.emit('authenticated');
  const root = { chat: 'root', user: 'root' };
  await h.send('/new', root);

  const cards = h.client.cards.map(entry => entry.card);
  assert.equal(cards.length, 2, 'nineteen options, then one');
  assert.equal(cards[0].card_type, 'vote_interaction');
  assert.deepEqual(cards[1].checkbox.option_list.map(option => option.id), ['opt_19']);

  h.client.emit('event.template_card_event', cardSubmit(cards[1].task_id, ['opt_19'], root));
  assert.ok(await until(() => h.ctx.creates.length === 1), 'the submitted workspace creates one Session');
  assert.equal(h.ctx.creates[0].workspaceId, 'w20');
  assert.equal(h.store.adminWorkspace('root'), directories[19]);
  h.stop();
});

test('every split result chunk names its Session and can be quoted to continue', async () => {
  const id = 'session-9f3a1c7b-2d4e-4a5b-8c6d-0123456789ab';
  const h = await harness({ adminUserIds: ['root'] }, {
    sessions: [{
      sessionId: id, updatedAt: 200, running: false, blank: false, cwd: TEST_WORKSPACE_PATH,
      projections: { values: { title: '修复登录 Bug' } },
    }],
  }, { members: [['user', 'root']] });
  h.client.emit('authenticated');

  await h.endTurn(id, { text: '一段很长的结果内容。\n'.repeat(700) });
  const chunks = h.client.sends
    .filter(send => send.body.msgtype === 'markdown')
    .map(send => send.body.markdown.content);
  assert.ok(chunks.length > 1, 'the long result was split');
  for (const chunk of chunks) {
    assert.ok(byteLength(chunk) <= 3500);
    assert.match(chunk, /《修复登录 Bug》/);
    assert.match(chunk, /会话 #9f3a1c7b/);
    assert.equal(extractSessionPointer(chunk), 'session-9f3a1c7b', 'every chunk is self-identifying and quotable');
  }

  await h.send('继续这个会话', { chat: 'root', user: 'root', quote: chunks[0] });
  assert.equal(h.ctx.prompts.at(-1).sessionId, id, 'quoting the first chunk switches to the same Session');
  assert.equal(h.journal.find('wecom.quote').at(-1).sessionId, id);
  h.stop();
});

test('tool approvals are announced to administrators only', async () => {
  const h = await harness({ adminUserIds: ['root'] }, {}, { members: [['user', 'root'], ['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi');
  const before = h.client.sends.length;
  const pending = h.bridge.onApproval({ agent: { id: 'session-created-1' }, toolName: 'bash' }, async () => 'unavailable');
  await settle();
  const cards = h.client.sends.slice(before).filter(send => send.body.template_card);
  assert.deepEqual(cards.map(send => send.chat), ['root'], 'the member whose Session it is never receives the approval card');
  const card = cards[0].body.template_card;
  assert.equal(card.card_type, 'button_interaction', 'administrators get a button card');
  assert.deepEqual(card.button_list.map(button => button.text), ['批准', '拒绝']);
  assert.ok(card.task_id.startsWith('apv_'));
  h.stop();
  assert.equal(await pending, 'unavailable');
});

test('a member who cannot approve is told what is asked and that an administrator is being waited for', async () => {
  const h = await harness({ adminUserIds: ['root'] }, {}, { members: [['user', 'root'], ['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi');
  const before = h.client.sends.length;
  const approval = h.bridge.onApproval({
    agent: { id: 'session-created-1' }, toolName: 'bash', reason: '运行命令：需要执行 npm test',
  }, async () => 'unavailable');
  await settle();
  const sent = h.client.sends.slice(before);
  const mine = sent.filter(send => send.chat === 'alice');
  assert.equal(mine.length, 1, 'the member hears exactly once');
  assert.equal(mine[0].body.template_card, undefined, 'and gets plain text, never buttons');
  const text = mine[0].body.markdown.content;
  assert.match(text, /等待管理员审批/);
  assert.match(text, /bash/);
  assert.match(text, /npm test/);
  assert.doesNotMatch(text, /\/approve|\/deny/, 'the member is not offered a way to approve');
  assert.equal(sent.filter(send => send.chat === 'root' && send.body.template_card).length, 1, 'the administrator still gets the card');
  const card = sent.find(send => send.chat === 'root').body.template_card;
  h.client.emit('event.template_card_event', cardClick(card.task_id, 'approve', { chat: 'root', user: 'root' }));
  assert.equal(await approval, 'allowed-once');
  h.stop();
});

test('an administrator is not told twice, and a settled request is not announced as still waiting', async () => {
  const h = await harness({ adminUserIds: ['root'] }, {}, { members: [['user', 'root']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'root', user: 'root' });
  const before = h.client.sends.length;
  const approval = h.bridge.onApproval({ agent: { id: 'session-created-1' }, toolName: 'bash' }, async () => 'unavailable');
  await settle();
  assert.deepEqual(h.client.sends.slice(before).map(send => send.chat), ['root'], 'an administrator owning the Session gets only the card');
  const card = h.client.sends.at(-1).body.template_card;
  h.client.emit('event.template_card_event', cardClick(card.task_id, 'approve', { chat: 'root', user: 'root' }));
  assert.equal(await approval, 'allowed-once');
  h.stop();
});

test('an approval is only offered to administrators whose scope covers the Session', async () => {
  const scoped = await harness(
    { adminUserIds: ['root'], adminWorkspaces: ['/somewhere/else'] }, {},
    { members: [['user', 'root'], ['user', 'alice']] },
  );
  scoped.client.emit('authenticated');
  await scoped.send('hi');
  const before = scoped.client.sends.length;
  assert.equal(await scoped.bridge.onApproval({ agent: { id: 'session-created-1' }, toolName: 'bash' }, async () => 'unavailable'), 'unavailable');
  await settle();
  assert.equal(scoped.client.sends.length, before, 'neither a member nor an out-of-scope admin is told');
  const entry = scoped.journal.find('dsh.approval').at(-1);
  assert.equal(entry.remote, false);
  assert.deepEqual(entry.chats, []);
  scoped.stop();
});

test('an error-terminated Session reaches scoped administrators without a WeCom round', async () => {
  const h = await harness({ adminUserIds: ['root'] }, {}, { members: [['user', 'root'], ['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi');
  const chats = await h.endTurn('session-created-1', { reason: 'error', text: '' });
  assert.deepEqual([...chats].sort(), ['alice', 'root'], 'the bound member and the scoped admin both hear');
  assert.match(h.client.sends.at(-1).body.markdown.content, /错误/);

  const scoped = await harness(
    { adminUserIds: ['root'], adminWorkspaces: ['/somewhere/else'] }, {},
    { members: [['user', 'root'], ['user', 'alice']] },
  );
  scoped.client.emit('authenticated');
  await scoped.send('hi');
  assert.deepEqual(await scoped.endTurn('session-created-1', { reason: 'error', text: '' }), ['alice'],
    'an out-of-scope administrator is not told');
  scoped.stop();
  h.stop();
});

test('a normal cancellation is still only relayed while a WeCom round is waiting', async () => {
  const h = await harness({ adminUserIds: ['root'] }, {}, { members: [['user', 'alice']] });
  h.client.emit('authenticated');
  const before = h.client.sends.length;
  assert.deepEqual(await h.endTurn('session-created-1', { reason: 'aborted' }), [],
    'a GUI-origin cancellation with no WeCom round is not fanned out');
  assert.equal(h.client.sends.length, before);
  await h.send('hi');
  assert.deepEqual([...(await h.endTurn('session-created-1', { reason: 'aborted' }))].sort(), ['alice', 'root'],
    'a round that is waiting still hears its turn end');
  h.stop();
});

test('an approval button answers the request and leaves a card with no live buttons', async () => {
  const h = await harness({ remoteApprovals: true, adminUserIds: ['root'] }, {}, {
    members: [['user', 'root'], ['user', 'alice']],
  });
  h.client.emit('authenticated');
  await h.send('hi');
  const pending = h.bridge.onApproval({ agent: { id: 'session-created-1' }, toolName: 'bash', callId: 'card-1' }, async () => 'unavailable');
  await settle();

  const notice = h.client.sends.at(-1);
  assert.equal(notice.body.msgtype, 'template_card', 'the administrator gets a card, not a code to copy');
  const card = notice.body.template_card;
  assert.equal(card.card_type, 'button_interaction');
  assert.deepEqual(card.button_list.map(button => button.key), ['approve', 'deny']);
  assert.equal(card.task_id, `apv_${approvalNonce(notice)}`);

  h.client.emit('event.template_card_event', cardClick(card.task_id, 'approve'));
  assert.equal(await pending, 'allowed-once');

  const settled = h.client.cardUpdates.at(-1).card;
  assert.equal(settled.card_type, 'text_notice', 'the buttons are replaced, there is no disabled state');
  assert.equal(settled.button_list, undefined);
  assert.equal(settled.task_id, card.task_id);
  assert.match(settled.main_title.title, /已批准/);
  assert.ok(settled.card_action, 'a replaced card needs card_action or WeCom answers 42045');

  const answer = h.journal.find('dsh.approval.answer').at(-1);
  assert.equal(answer.source, 'card');
  assert.equal(answer.outcome, 'allowed-once');
  h.stop();
});

test('a card button from a stranger, or from a foreign card, resolves nothing', async () => {
  const h = await harness({ remoteApprovals: true, adminUserIds: ['root'] }, {}, {
    members: [['user', 'root'], ['user', 'alice']],
  });
  h.client.emit('authenticated');
  await h.send('hi');
  const pending = h.bridge.onApproval({ agent: { id: 'session-created-1' }, toolName: 'bash' }, async () => 'unavailable');
  await settle();
  const taskId = h.client.sends.at(-1).body.template_card.task_id;
  const updates = h.client.cardUpdates.length;

  h.client.emit('event.template_card_event', cardClick(taskId, 'approve', { chat: 'alice', user: 'alice' }));
  h.client.emit('event.template_card_event', cardClick('foreign', 'approve'));
  h.client.emit('event.template_card_event', cardClick(taskId, 'not-a-button'));
  await settle();
  assert.equal(h.client.cardUpdates.length, updates, 'a stranger never gets the card updated');
  assert.ok(h.journal.find('wecom.card.ignored').length >= 2, 'unknown buttons and foreign cards are journaled and dropped');
  assert.ok(h.journal.find('wecom.card.rejected').length >= 1, 'a stranger tap never rewrites the asking administrator\'s card');

  h.client.emit('event.template_card_event', cardClick(taskId, 'deny'));
  assert.equal(await pending, 'rejected', 'the administrator can still deny it');
  assert.match(h.client.cardUpdates.at(-1).card.main_title.title, /已拒绝/);
  h.stop();
});

test('an administrator tapping a card whose request already closed gets a dead card; a stranger does not', async () => {
  const h = await harness({ remoteApprovals: true, adminUserIds: ['root'] }, {}, {
    members: [['user', 'root'], ['user', 'alice']],
  });
  h.client.emit('authenticated');
  await h.send('hi');
  const pending = h.bridge.onApproval({ agent: { id: 'session-created-1' }, toolName: 'bash' }, async () => 'unavailable');
  await settle();
  const notice = h.client.sends.at(-1);
  const taskId = notice.body.template_card.task_id;
  await h.send(`/approve ${approvalNonce(notice)}`, { chat: 'root', user: 'root' });
  assert.equal(await pending, 'allowed-once');
  const updates = h.client.cardUpdates.length;

  h.client.emit('event.template_card_event', cardClick(taskId, 'approve', { chat: 'alice', user: 'alice' }));
  await settle();
  assert.equal(h.client.cardUpdates.length, updates, 'a stranger never rewrites a card');

  h.client.emit('event.template_card_event', cardClick(taskId, 'approve'));
  await settle();
  assert.equal(h.client.cardUpdates.length, updates + 1, 'the stale buttons are replaced');
  const card = h.client.cardUpdates.at(-1).card;
  assert.equal(card.button_list, undefined);
  assert.match(card.main_title.title, /已批准 · bash/, 'it says how the request ended, not just that it is over');
  assert.equal(card.card_type, 'text_notice');
  h.stop();
});

test('two quick taps on one approval card settle it once, with the first verdict', async () => {
  const h = await harness({ remoteApprovals: true, adminUserIds: ['root'] }, {}, {
    members: [['user', 'root'], ['user', 'alice']],
  });
  h.client.emit('authenticated');
  await h.send('hi');
  const pending = h.bridge.onApproval({ agent: { id: 'session-created-1' }, toolName: 'bash' }, async () => 'unavailable');
  await settle();
  const taskId = h.client.sends.at(-1).body.template_card.task_id;
  const updates = h.client.cardUpdates.length;
  h.client.emit('event.template_card_event', cardClick(taskId, 'approve'));
  h.client.emit('event.template_card_event', cardClick(taskId, 'deny'));
  assert.equal(await pending, 'allowed-once');
  await settle();
  assert.equal(h.client.cardUpdates.length, updates + 1, 'the losing tap does not overwrite the verdict');
  assert.match(h.client.cardUpdates.at(-1).card.main_title.title, /已批准/);
  h.stop();
});

test('an approval stays open for approvalTimeoutMs, not the question timeout, and the edit is adopted live', async () => {
  // Questions would give up after 20ms; the approval has half an hour.
  const h = await harness({ adminUserIds: ['root'], approvalTimeoutMs: 1_800_000 }, {}, { members: [['user', 'root'], ['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi');
  let fellBack = false;
  const first = h.bridge.onApproval({ agent: { id: 'session-created-1' }, toolName: 'bash' }, async () => { fellBack = true; return 'unavailable'; });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(fellBack, false, 'the question timeout does not retire an approval');
  const card = h.client.sends.at(-1).body.template_card;
  assert.match(card.horizontal_content_list.find(row => row.keyname === '验证码').value, /30 分钟内有效/);
  h.client.emit('event.template_card_event', cardClick(card.task_id, 'deny'));
  assert.equal(await first, 'rejected');

  // A shorter validity reaches the running bridge for the next approval.
  h.bridge.updateSettings({ ...h.settings, approvalTimeoutMs: 20 });
  const second = await h.bridge.onApproval({ agent: { id: 'session-created-1' }, toolName: 'bash' }, async () => 'unavailable');
  assert.equal(second, 'unavailable', 'it timed out and fell back to DSH');
  h.stop();
});

const CHOICE = {
  agent: { id: 'session-created-1' },
  questions: [{
    id: 'pick', question: '用哪种方案？',
    options: [{ label: '方案 A' }, { label: '一个名字特别特别长的方案 B', description: '更稳妥' }],
  }],
};

test('a single-choice question is a card with one button per option, and a tap answers it', async () => {
  const h = await harness({ adminUserIds: ['root'] }, {}, { members: [['user', 'root'], ['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const ask = h.bridge.onQuestion(CHOICE, async () => ({ answers: [] }));
  await settle();

  const sent = h.client.sends.find(send => send.chat === 'alice');
  const card = sent.body.template_card;
  assert.equal(card.card_type, 'button_interaction');
  assert.match(card.task_id, /^qst_[a-z0-9]{6}$/);
  assert.deepEqual(card.button_list.map(button => [button.text, button.key]), [['方案 A', 'opt_0'], ['选项 2', 'opt_1'], ['✏️ 自己回答', 'other']],
    'a long option is labelled by number; the full list sits in rows; the last button lets a person type');
  const rows = Object.fromEntries(card.horizontal_content_list.map(row => [row.keyname, row.value]));
  assert.equal(rows['选项2'], '一个名字特别特别长的方案 B — 更稳妥', 'the full option is a row, not a clipped quote');
  assert.ok(Object.values(rows).every(value => value.length <= 26), 'no row is longer than WeCom shows');
  assert.equal(card.quote_area, undefined);
  assert.match(card.main_title.desc, /验证码 [a-z0-9]{6}/, 'the code for a typed reply is on the card');
  assert.match(card.sub_title_text, /用哪种方案/);

  h.client.emit('event.template_card_event', cardClick(card.task_id, 'opt_1', { chat: 'alice', user: 'alice' }));
  assert.deepEqual(await ask, { answers: [{ id: 'pick', selected: ['一个名字特别特别长的方案 B'] }] });
  const settled = h.client.cardUpdates.at(-1).card;
  assert.equal(settled.button_list, undefined);
  assert.match(settled.main_title.title, /已回答/);
  assert.match(settled.main_title.desc, /方案 B/);
  assert.equal(h.journal.find('dsh.question.answer').at(-1).source, 'card');
  h.stop();
});

test('a question without options, or with more than twenty, stays a typed reply', async () => {
  const shapes = [
    { id: 'f', question: 'Q?' },
    { id: 'too-many', question: 'Q?', options: Array.from({ length: 21 }, (_, n) => ({ label: `o${n}` })) },
  ];
  for (const question of shapes) {
    const h = await harness({}, {}, { members: [['user', 'alice']] });
    h.client.emit('authenticated');
    await h.send('hi', { chat: 'alice', user: 'alice' });
    const ask = h.bridge.onQuestion({ agent: { id: 'session-created-1' }, questions: [question] }, async () => ({ answers: [] }));
    await settle();
    const body = h.client.sends.at(-1).body;
    assert.equal(body.template_card, undefined, `${question.id}: stays a typed reply`);
    assert.match(body.markdown.content, /\/answer [a-z0-9]{6} /);
    h.stop();
    await ask;
  }
});

test('a question card tap from a stranger, another chat or a foreign card changes nothing', async () => {
  const h = await harness({ adminUserIds: ['root'] }, {}, { members: [['user', 'root'], ['user', 'alice'], ['user', 'bob']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const ask = h.bridge.onQuestion(CHOICE, async () => ({ answers: [] }));
  await settle();
  const taskId = h.client.sends.find(send => send.chat === 'alice').body.template_card.task_id;
  const updates = h.client.cardUpdates.length;

  // bob is a member, but of another chat: the question was never announced to it.
  h.client.emit('event.template_card_event', cardClick(taskId, 'opt_0', { chat: 'bob', user: 'bob' }));
  // alice's tap in a group the question never reached.
  h.client.emit('event.template_card_event', cardClick(taskId, 'opt_0', { chat: 'group-x', user: 'alice' }));
  // an option the card never had, and a foreign card.
  h.client.emit('event.template_card_event', cardClick(taskId, 'opt_9', { chat: 'alice', user: 'alice' }));
  h.client.emit('event.template_card_event', cardClick('foreign', 'opt_0', { chat: 'alice', user: 'alice' }));
  await settle();
  assert.equal(h.client.cardUpdates.length, updates, 'none of them rewrites the card');

  h.client.emit('event.template_card_event', cardClick(taskId, 'opt_0', { chat: 'alice', user: 'alice' }));
  assert.deepEqual(await ask, { answers: [{ id: 'pick', selected: ['方案 A'] }] }, 'the real owner can still answer');
  h.stop();
});

test('tapping a question card that already closed gets a dead card', async () => {
  const h = await harness({}, {}, { members: [['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const ask = h.bridge.onQuestion(CHOICE, async () => ({ answers: [] }));
  await settle();
  const card = h.client.sends.find(send => send.chat === 'alice').body.template_card;
  const code = card.task_id.slice('qst_'.length);
  await h.send(`/answer ${code} 1`, { chat: 'alice', user: 'alice' });
  assert.deepEqual(await ask, { answers: [{ id: 'pick', selected: ['方案 A'] }] }, 'the typed reply still works');
  const updates = h.client.cardUpdates.length;

  h.client.emit('event.template_card_event', cardClick(card.task_id, 'opt_1', { chat: 'alice', user: 'alice' }));
  await settle();
  assert.equal(h.client.cardUpdates.length, updates + 1);
  const dead = h.client.cardUpdates.at(-1).card;
  assert.match(dead.main_title.title, /已回答/);
  assert.match(dead.main_title.desc, /方案 A/, 'what was answered is kept');
  assert.match(dead.sub_title_text, /用哪种方案/, 'and so is the question');
  assert.equal(dead.button_list, undefined);
  h.stop();
});

const MULTI = {
  agent: { id: 'session-created-1' },
  questions: [{ id: 'tools', question: '要哪些？', multiSelect: true, options: [{ label: 'a' }, { label: 'b' }, { label: 'c' }] }],
};

test('a multi-select question is a checkbox card; 提交 answers with the ticked options', async () => {
  const h = await harness({}, {}, { members: [['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const ask = h.bridge.onQuestion(MULTI, async () => ({ answers: [] }));
  await settle();
  const card = h.client.sends.at(-1).body.template_card;
  assert.equal(card.card_type, 'vote_interaction');
  assert.equal(card.checkbox.mode, 1, 'several may be ticked');
  assert.deepEqual(card.checkbox.option_list.map(o => o.id), ['opt_0', 'opt_1', 'opt_2', 'other']);
  assert.equal(card.submit_button.key, 'submit');
  assert.match(card.main_title.desc, /^要哪些？\n可多选 · 会话：/, 'a checkbox card has no subtitle: the question is in the description');
  assert.equal(card.sub_title_text, undefined);

  h.client.emit('event.template_card_event', cardSubmit(card.task_id, ['opt_2', 'opt_0'], { chat: 'alice', user: 'alice' }));
  assert.deepEqual(await ask, { answers: [{ id: 'tools', selected: ['a', 'c'] }] }, 'in the card\'s own order, not the tap order');
  assert.match(h.client.cardUpdates.at(-1).card.main_title.desc, /a、c/);
  h.stop();
});

test('a checkbox card that is submitted empty, over-ticked or unreadable is never guessed at', async () => {
  const h = await harness({}, {}, { members: [['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const ask = h.bridge.onQuestion({
    agent: { id: 'session-created-1' },
    questions: [{ id: 'one', question: '选一个', options: Array.from({ length: 8 }, (_, n) => ({ label: `o${n}` })) }],
  }, async () => ({ answers: [] }));
  await settle();
  const card = h.client.sends.at(-1).body.template_card;
  assert.equal(card.card_type, 'vote_interaction', 'more than six options cannot be buttons');
  assert.equal(card.checkbox.mode, 0, 'but it is still single choice');
  const updates = h.client.cardUpdates.length;
  const sends = h.client.sends.length;
  const mine = { chat: 'alice', user: 'alice' };

  h.client.emit('event.template_card_event', cardSubmit(card.task_id, [], mine));
  h.client.emit('event.template_card_event', cardSubmit(card.task_id, ['opt_1', 'opt_2'], mine));
  h.client.emit('event.template_card_event', cardSubmit(card.task_id, undefined, mine));
  h.client.emit('event.template_card_event', cardSubmit(card.task_id, ['not-ours'], mine));
  await settle();
  assert.equal(h.client.cardUpdates.length, updates, 'the card keeps its controls');
  const hints = h.client.sends.slice(sends).map(send => send.body.markdown.content);
  assert.equal(hints.length, 4, 'each refused submit is told why, in a message');
  // The taps are handled concurrently, so the hints are checked as a set.
  const count = pattern => hints.filter(text => pattern.test(text)).length;
  assert.equal(count(/还没有勾选/), 1);
  assert.equal(count(/只能选择一个/), 1);
  assert.equal(count(/没能读取/), 2, 'a frame without a selection, and an option id this card never had, are not believed');
  assert.ok(hints.every(text => /\/answer [a-z0-9]{6} 序号/.test(text)), 'and shown the typed way out');
  assert.equal(h.journal.find('wecom.card.unreadable').length, 4);
  assert.ok(h.journal.find('wecom.card.unreadable').some(r => r.frame), 'the raw frame is kept to see what WeCom sent');

  h.client.emit('event.template_card_event', cardSubmit(card.task_id, ['opt_5'], mine));
  assert.deepEqual(await ask, { answers: [{ id: 'one', selected: ['o5'] }] });
  h.stop();
});

const TWO = {
  agent: { id: 'session-created-1' },
  questions: [
    { id: 'where', question: '放哪里？', options: [{ label: '北京' }, { label: '上海' }] },
    { id: 'when', question: '什么时候？', options: [{ label: '今天' }, { label: '明天' }, { label: '后天' }] },
  ],
};

test('several single-choice questions are one dropdown card, answered by one 提交', async () => {
  const h = await harness({}, {}, { members: [['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const ask = h.bridge.onQuestion(TWO, async () => ({ answers: [] }));
  await settle();
  const card = h.client.sends.at(-1).body.template_card;
  assert.equal(card.card_type, 'multiple_interaction');
  const mine = { chat: 'alice', user: 'alice' };
  const updates = h.client.cardUpdates.length;
  const sends = h.client.sends.length;

  // A dropdown left on 请选择 is asked for, never filled with the first option.
  h.client.emit('event.template_card_event', cardSubmitDropdowns(card.task_id, { q0: 'opt_1', q1: 'none' }, mine));
  await settle();
  assert.equal(h.client.cardUpdates.length, updates, 'the card keeps its controls');
  assert.match(h.client.sends.slice(sends).at(-1).body.markdown.content, /还没有选择：问题 2/);
  // A frame without any selection is not guessed at either.
  h.client.emit('event.template_card_event', cardSubmitDropdowns(card.task_id, undefined, mine));
  await settle();
  assert.match(h.client.sends.at(-1).body.markdown.content, /没能读取/);
  assert.equal(h.journal.find('wecom.card.unreadable').length, 2);

  h.client.emit('event.template_card_event', cardSubmitDropdowns(card.task_id, { q0: 'opt_1', q1: 'opt_2' }, mine));
  assert.deepEqual(await ask, { answers: [{ id: 'where', selected: ['上海'] }, { id: 'when', selected: ['后天'] }] });
  assert.match(h.client.cardUpdates.at(-1).card.main_title.desc, /1\. 上海；2\. 后天/);
  h.stop();
});

test('「自己回答」: the next plain message is the answer, not a prompt', async () => {
  const h = await harness({}, {}, { members: [['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const prompts = h.ctx.prompts.length;
  const ask = h.bridge.onQuestion(CHOICE, async () => ({ answers: [] }));
  await settle();
  const card = h.client.sends.at(-1).body.template_card;
  const updates = h.client.cardUpdates.length;
  const sends = h.client.sends.length;

  h.client.emit('event.template_card_event', cardClick(card.task_id, 'other', { chat: 'alice', user: 'alice' }));
  await settle();
  assert.match(h.client.sends.slice(sends).at(-1).body.markdown.content, /请直接回复你的答案/);
  assert.equal(h.client.cardUpdates.length, updates, 'the card keeps its buttons: they can still pick an option');

  await h.send('1', { chat: 'alice', user: 'alice' });
  assert.deepEqual(await ask, { answers: [{ id: 'pick', selected: [], custom: '1' }] },
    'typed text is the answer as written, even when it looks like an option number');
  assert.equal(h.ctx.prompts.length, prompts, 'and it never reached the Session as a prompt');
  assert.match(lastReply(h), /已提交/);
  assert.equal(h.journal.find('dsh.question.answer').at(-1).source, 'typed');
  h.stop();
});

test('「自己回答」 is one message, one person, and dies with the question or a command', async () => {
  const h = await harness({}, {}, { members: [['user', 'alice'], ['user', 'bob']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  await h.send('hi', { chat: 'bob', user: 'bob' });
  const ask = h.bridge.onQuestion(CHOICE, async () => ({ answers: [] }));
  await settle();
  const card = h.client.sends.find(send => send.chat === 'alice').body.template_card;
  const mine = { chat: 'alice', user: 'alice' };

  // A command instead of an answer drops the intent: the next plain message is
  // no answer, and is told how to answer instead of being sent anywhere.
  h.client.emit('event.template_card_event', cardClick(card.task_id, 'other', mine));
  await settle();
  await h.send('/session', mine);
  const prompts = h.ctx.prompts.length;
  await h.send('继续聊别的', mine);
  assert.equal(h.ctx.prompts.length, prompts, 'nothing is sent to DSH while it waits for the answer');
  assert.match(lastReply(h), /正在等待回答提问/);
  assert.match(lastReply(h), /自己回答/, 'and the way to type an answer is named');
  assert.equal(h.journal.find('dsh.question.answer').filter(r => r.source === 'typed').length, 0, 'no longer armed');

  // Somebody else's message never answers it.
  h.client.emit('event.template_card_event', cardClick(card.task_id, 'other', mine));
  await settle();
  await h.send('我是 bob', { chat: 'bob', user: 'bob' });
  await h.send('这才是答案', mine);
  assert.deepEqual(await ask, { answers: [{ id: 'pick', selected: [], custom: '这才是答案' }] });

  // Answering with a tap clears the intent: the next message is an ordinary one.
  const again = h.bridge.onQuestion(CHOICE, async () => ({ answers: [] }));
  await settle();
  const second = h.client.sends.filter(send => send.chat === 'alice' && send.body.template_card).at(-1).body.template_card;
  h.client.emit('event.template_card_event', cardClick(second.task_id, 'other', mine));
  await settle();
  h.client.emit('event.template_card_event', cardClick(second.task_id, 'opt_0', mine));
  assert.deepEqual(await again, { answers: [{ id: 'pick', selected: ['方案 A'] }] });
  const before = h.ctx.prompts.length;
  await h.send('新的话题', mine);
  assert.equal(h.ctx.prompts.length, before + 1, 'it goes to the Session, not swallowed as an answer');
  h.stop();
});

test('a multi-select card: 「其他」 ticked with options keeps them and adds the typed text', async () => {
  const h = await harness({}, {}, { members: [['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const ask = h.bridge.onQuestion(MULTI, async () => ({ answers: [] }));
  await settle();
  const card = h.client.sends.at(-1).body.template_card;
  assert.equal(card.checkbox.option_list.at(-1).text, '✏️ 其他（自己回答）');
  const mine = { chat: 'alice', user: 'alice' };
  h.client.emit('event.template_card_event', cardSubmit(card.task_id, ['opt_0', 'opt_2', 'other'], mine));
  await settle();
  assert.match(h.client.sends.at(-1).body.markdown.content, /请直接回复你的答案/);
  await h.send('还有 d', mine);
  assert.deepEqual(await ask, { answers: [{ id: 'tools', selected: ['a', 'c'], custom: '还有 d' }] });
  h.stop();
});

test('a single-choice list card: 「自己回答」 cannot be combined with an option', async () => {
  const h = await harness({}, {}, { members: [['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const ask = h.bridge.onQuestion({
    agent: { id: 'session-created-1' },
    questions: [{ id: 'one', question: '选一个', options: Array.from({ length: 8 }, (_, n) => ({ label: `o${n}` })) }],
  }, async () => ({ answers: [] }));
  await settle();
  const card = h.client.sends.at(-1).body.template_card;
  assert.equal(card.checkbox.mode, 0);
  assert.equal(card.checkbox.option_list.at(-1).text, '✏️ 自己回答');
  const mine = { chat: 'alice', user: 'alice' };
  const sends = h.client.sends.length;
  h.client.emit('event.template_card_event', cardSubmit(card.task_id, ['opt_1', 'other'], mine));
  await settle();
  assert.match(h.client.sends.slice(sends).at(-1).body.markdown.content, /只能选择一个/);
  await h.send('不该算答案', mine);
  assert.equal(h.journal.find('dsh.question.answer').filter(r => r.source === 'typed').length, 0, 'it was not armed');

  h.client.emit('event.template_card_event', cardSubmit(card.task_id, ['other'], mine));
  await settle();
  await h.send('自己的答案', mine);
  assert.deepEqual(await ask, { answers: [{ id: 'one', selected: [], custom: '自己的答案' }] });
  h.stop();
});

test('on a dropdown card each question can be typed, one message at a time', async () => {
  const h = await harness({}, {}, { members: [['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const ask = h.bridge.onQuestion(TWO, async () => ({ answers: [] }));
  await settle();
  const card = h.client.sends.at(-1).body.template_card;
  const mine = { chat: 'alice', user: 'alice' };
  const sends = h.client.sends.length;

  // 问题 1 is chosen on the card, 问题 2 is to be typed; and the reverse order of asking is the card's order.
  h.client.emit('event.template_card_event', cardSubmitDropdowns(card.task_id, { q0: 'other', q1: 'other' }, mine));
  await settle();
  assert.match(h.client.sends.slice(sends).at(-1).body.markdown.content, /请直接回复问题 1 的答案/);
  assert.match(h.client.sends.slice(sends).at(-1).body.markdown.content, /还有 1 题要自己回答/);
  await h.send('杭州', mine);
  assert.match(lastReply(h), /请直接回复问题 2 的答案/);
  await h.send('下周', mine);
  assert.deepEqual(await ask, { answers: [
    { id: 'where', selected: [], custom: '杭州' },
    { id: 'when', selected: [], custom: '下周' },
  ] });
  h.stop();
});

test('a dropdown card mixes chosen options and typed answers, in the questions\' own order', async () => {
  const h = await harness({}, {}, { members: [['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const ask = h.bridge.onQuestion(TWO, async () => ({ answers: [] }));
  await settle();
  const card = h.client.sends.at(-1).body.template_card;
  const mine = { chat: 'alice', user: 'alice' };
  h.client.emit('event.template_card_event', cardSubmitDropdowns(card.task_id, { q0: 'opt_1', q1: 'other' }, mine));
  await settle();
  assert.match(h.client.sends.at(-1).body.markdown.content, /请直接回复问题 2 的答案/);
  assert.doesNotMatch(h.client.sends.at(-1).body.markdown.content, /还有/, 'only one is left to type');
  await h.send('大后天', mine);
  assert.deepEqual(await ask, { answers: [{ id: 'where', selected: ['上海'] }, { id: 'when', selected: [], custom: '大后天' }] });
  h.stop();
});

test('a card whose question is gone gets a dead card, however long ago it was', async () => {
  const h = await harness({ adminUserIds: ['root'] }, {}, { members: [['user', 'root'], ['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const updates = h.client.cardUpdates.length;

  // Never seen by this process (a restart, or older than any memory of it).
  h.client.emit('event.template_card_event', cardClick('qst_zzzzzz', 'opt_0', { chat: 'alice', user: 'alice' }));
  await settle();
  assert.equal(h.client.cardUpdates.length, updates + 1, 'the member who taps it gets 「已失效」, not WeCom\'s bare ok');
  assert.match(h.client.cardUpdates.at(-1).card.main_title.title, /已失效/);
  assert.equal(h.client.cardUpdates.at(-1).card.button_list, undefined);

  h.client.emit('event.template_card_event', cardClick('apv_zzzzzz', 'approve', { chat: 'root', user: 'root' }));
  await settle();
  assert.equal(h.client.cardUpdates.length, updates + 2, 'and so does an administrator for an approval');

  // Somebody who may not talk here changes nothing, whatever they tap.
  h.client.emit('event.template_card_event', cardClick('qst_zzzzzz', 'opt_0', { chat: 'eve', user: 'eve' }));
  h.client.emit('event.template_card_event', cardClick('apv_zzzzzz', 'approve', { chat: 'alice', user: 'alice' }));
  await settle();
  assert.equal(h.client.cardUpdates.length, updates + 2);
  h.stop();
});

test('on a dropdown card an answer can be typed by question number', async () => {
  const h = await harness({}, {}, { members: [['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const ask = h.bridge.onQuestion(TWO, async () => ({ answers: [] }));
  await settle();
  const card = h.client.sends.at(-1).body.template_card;
  const code = card.task_id.slice(4);
  assert.match(card.main_title.desc, new RegExp(`/answer ${code} 题号 答案`));
  await h.send(`/answer ${code} 1 杭州`, { chat: 'alice', user: 'alice' });
  await h.send(`/answer ${code} 2 2`, { chat: 'alice', user: 'alice' });
  assert.deepEqual(await ask, { answers: [{ id: 'where', selected: [], custom: '杭州' }, { id: 'when', selected: ['明天'] }] });
  h.stop();
});

test('every card description stays within what WeCom shows, however long the questions are', async () => {
  const { questionCard } = await import('../dist/host/bridge/notices.js');
  const { byteLength } = await import('../dist/host/bridge/format.js');
  const long = text => ({ id: text, question: '一个相当长的问题'.repeat(40), options: [{ label: 'a' }, { label: 'b' }] });
  for (const asked of [[long('a')], [{ ...long('b'), multiSelect: true }], [long('c'), long('d')], [long('e'), long('f'), long('g')]]) {
    const card = questionCard('一个非常非常非常长的会话标题'.repeat(5), asked, 'abc123', 1_800_000);
    assert.ok(byteLength(card.main_title.desc) <= 300, `${card.card_type}: ${byteLength(card.main_title.desc)} bytes`);
    assert.match(card.main_title.desc, /验证码 abc123/, 'the code is never the part that is cut');
  }
});

test('a checkbox or dropdown card is preceded by the whole question in text; a button card is not', async () => {
  const h = await harness({}, {}, { members: [['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const longQuestion = '一个要说得很清楚的问题，'.repeat(20);

  const sends = h.client.sends.length;
  const ask = h.bridge.onQuestion({
    agent: { id: 'session-created-1' },
    questions: [{ id: 'q', question: longQuestion, multiSelect: true, options: [{ label: 'a', description: '这是 a 的说明' }, { label: 'b' }] }],
  }, async () => ({ answers: [] }));
  await settle();
  const [body, card] = h.client.sends.slice(sends);
  assert.ok(body.body.markdown.content.includes(longQuestion.slice(0, 150)), 'the question is in the message in full, not cut at the card\'s budget');
  assert.match(body.body.markdown.content, /a — 这是 a 的说明/, 'so are the option descriptions a list card cannot show');
  assert.match(body.body.markdown.content, /请在下面的卡片上作答/);
  assert.equal(card.body.template_card.card_type, 'vote_interaction', 'the controls come right after');
  assert.equal(h.client.sends.length, sends + 2);
  h.stop();
  await ask;

  const g = await harness({}, {}, { members: [['user', 'alice']] });
  g.client.emit('authenticated');
  await g.send('hi', { chat: 'alice', user: 'alice' });
  const before = g.client.sends.length;
  const two = g.bridge.onQuestion(TWO, async () => ({ answers: [] }));
  await settle();
  const sent = g.client.sends.slice(before);
  assert.equal(sent.length, 2);
  assert.match(sent[0].body.markdown.content, /每题选一项后点「提交」/);
  assert.match(sent[0].body.markdown.content, /\*\*问题 1\*\*：.*\n.*\n.*\n\n\*\*问题 2\*\*：/, 'numbered like the dropdowns, not by internal ids');
  assert.doesNotMatch(sent[0].body.markdown.content, /`where`|`when`/);
  assert.equal(sent[1].body.template_card.card_type, 'multiple_interaction');
  g.stop();
  await two;

  const b = await harness({}, {}, { members: [['user', 'alice']] });
  b.client.emit('authenticated');
  await b.send('hi', { chat: 'alice', user: 'alice' });
  const start = b.client.sends.length;
  const one = b.bridge.onQuestion(CHOICE, async () => ({ answers: [] }));
  await settle();
  assert.equal(b.client.sends.length, start + 1, 'buttons show the question themselves: one message');
  b.stop();
  await one;
});

test('one request announced to several chats gets a card in each, with a task_id of its own', async () => {
  // WeCom answers errcode 42014 to a task_id it has seen, and the card then fell
  // back to text for every chat but the first. The fake client now refuses it too.
  const h = await harness({ adminUserIds: ['root'] }, {}, { members: [['user', 'root'], ['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const before = h.client.sends.length;
  const ask = h.bridge.onQuestion(CHOICE, async () => ({ answers: [] }));
  await settle();
  const cards = h.client.sends.slice(before).filter(send => send.body.template_card);
  assert.deepEqual(cards.map(send => send.chat).sort(), ['alice', 'root'], 'both chats got a card, not the text fallback');
  const ids = cards.map(send => send.body.template_card.task_id);
  assert.equal(new Set(ids).size, 2);
  assert.ok(ids.every(id => /^qst_[a-z0-9]{6}(_\d+)?$/.test(id)), ids.join());
  assert.equal(h.journal.find('wecom.send').filter(r => r.fallback).length, 0);

  // A tap on the second chat's card answers the same question and retires that card, by its own id.
  const second = cards.find(send => send.body.template_card.task_id.includes('_'));
  h.client.emit('event.template_card_event', cardClick(second.body.template_card.task_id, 'opt_1', { chat: second.chat, user: second.chat }));
  assert.deepEqual(await ask, { answers: [{ id: 'pick', selected: ['一个名字特别特别长的方案 B'] }] });
  assert.equal(h.client.cardUpdates.at(-1).card.task_id, second.body.template_card.task_id, 'WeCom wants the id it called back with');
  h.stop();
});

test('an approval for two administrators is a card for each', async () => {
  const h = await harness({ adminUserIds: ['root', 'boss'] }, {}, { members: [['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const before = h.client.sends.length;
  const approval = h.bridge.onApproval({ agent: { id: 'session-created-1' }, toolName: 'bash' }, async () => 'unavailable');
  await settle();
  const cards = h.client.sends.slice(before).filter(send => send.body.template_card);
  assert.deepEqual(cards.map(send => send.chat).sort(), ['boss', 'root']);
  const [first, other] = cards;
  h.client.emit('event.template_card_event', cardClick(other.body.template_card.task_id, 'approve', { chat: other.chat, user: other.chat }));
  assert.equal(await approval, 'allowed-once');
  h.stop();
});

test('a retired question card keeps what it said, however the request ended', async () => {
  const h = await harness({ answerTimeoutMs: 40 }, {}, { members: [['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const mine = { chat: 'alice', user: 'alice' };
  let later;
  // Nobody answers here in time: the DSH page does, a moment afterwards.
  const ask = h.bridge.onQuestion(CHOICE, () => new Promise(resolve => { later = resolve; }));
  await settle();
  const card = h.client.sends.at(-1).body.template_card;
  await new Promise(resolve => setTimeout(resolve, 80));
  h.client.emit('event.template_card_event', cardClick(card.task_id, 'opt_0', mine));
  await settle();
  const timedOut = h.client.cardUpdates.at(-1).card;
  assert.match(timedOut.main_title.title, /已失效/);
  assert.match(timedOut.sub_title_text, /用哪种方案/, 'the question stays readable');
  const rows = Object.fromEntries(timedOut.horizontal_content_list.map(row => [row.keyname, row.value]));
  assert.equal(rows['选项1'], '方案 A', 'and so do the options');
  assert.ok(rows['会话']);
  assert.equal(timedOut.button_list, undefined, 'but nothing can be tapped');
  assert.equal(timedOut.task_id, card.task_id);

  // Once the DSH page has answered, the same card says what it answered.
  later({ answers: [{ id: 'pick', selected: ['方案 A'] }] });
  await ask;
  h.client.emit('event.template_card_event', cardClick(card.task_id, 'opt_1', mine));
  await settle();
  const answered = h.client.cardUpdates.at(-1).card;
  assert.match(answered.main_title.title, /已回答/);
  assert.match(answered.main_title.desc, /方案 A/);
  assert.match(answered.sub_title_text, /用哪种方案/);
  h.stop();
});

test('a retired approval keeps its reason, and says what was decided', async () => {
  const h = await harness({ adminUserIds: ['root'] }, {}, { members: [['user', 'root'], ['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const approval = h.bridge.onApproval({
    agent: { id: 'session-created-1' }, toolName: 'bash',
    reason: '允许本次操作使用 danger-full-access 权限：需要在工作区外写一个临时文件',
  }, async () => 'unavailable');
  await settle();
  const card = h.client.sends.at(-1).body.template_card;
  h.client.emit('event.template_card_event', cardClick(card.task_id, 'deny'));
  assert.equal(await approval, 'rejected');
  // A second tap, long after: the record, not a blank.
  h.client.emit('event.template_card_event', cardClick(card.task_id, 'approve'));
  await settle();
  const dead = h.client.cardUpdates.at(-1).card;
  assert.match(dead.main_title.title, /已拒绝 · bash/);
  assert.equal(dead.sub_title_text, '需要在工作区外写一个临时文件');
  assert.equal(dead.horizontal_content_list.find(row => row.keyname === '权限').value, '允许本次操作使用 danger-full-access 权限');
  assert.equal(dead.horizontal_content_list.find(row => row.keyname === '验证码'), undefined, 'a code that no longer works is not repeated');
  h.stop();
});

test('typed and mixed answers are recorded on the cards too', async () => {
  const h = await harness({}, {}, { members: [['user', 'alice']] });
  h.client.emit('authenticated');
  await h.send('hi', { chat: 'alice', user: 'alice' });
  const mine = { chat: 'alice', user: 'alice' };
  const ask = h.bridge.onQuestion(TWO, async () => ({ answers: [] }));
  await settle();
  const card = h.client.sends.at(-1).body.template_card;
  h.client.emit('event.template_card_event', cardSubmitDropdowns(card.task_id, { q0: 'opt_0', q1: 'other' }, mine));
  await settle();
  await h.send('大后天', mine);
  await ask;
  h.client.emit('event.template_card_event', cardSubmitDropdowns(card.task_id, { q0: 'opt_1', q1: 'opt_1' }, mine));
  await settle();
  const dead = h.client.cardUpdates.at(-1).card;
  assert.match(dead.main_title.desc, /1\. 北京；2\. 自己回答：大后天/);
  assert.match(dead.sub_title_text, /1\. 放哪里？\n2\. 什么时候？/, 'both questions are still there');
  h.stop();
});

test('a long card fallback reply splits into a passive reply and markdown continuations', async () => {
  const workspaces = Array.from({ length: 30 }, (_, index) => ({
    id: `w${index}`, path: `/w/${'x'.repeat(120)}-${index}`, title: `${'标题'.repeat(20)}-${index}`, sessionIds: [],
  }));
  const h = await harness({ adminUserIds: ['root'] }, { workspaces }, { members: [] });
  h.client.replyTemplateCard = async () => { throw new Error('card refused'); };
  await h.send('/new', { chat: 'root', user: 'root' });

  const first = h.client.replies[0]?.content ?? '';
  const parts = [first, ...h.client.sends.filter(send => send.body.msgtype === 'markdown').map(send => send.body.markdown.content)];
  const total = Number(/^（1\/(\d+)）\n/.exec(first)?.[1] ?? 0);
  assert.ok(total > 1, 'the fallback text exceeded one reply');
  assert.equal(parts.length, total, 'every chunk was sent');
  for (const [index, part] of parts.entries()) {
    assert.ok(part.startsWith(`（${index + 1}/${total}）\n`));
    assert.ok(byteLength(part) <= MAX_REPLY_BYTES);
  }
  h.stop();
});
