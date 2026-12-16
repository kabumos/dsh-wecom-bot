import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionTitler, SESSION_TITLE_PREFIX } from '../dist/host/session-title.js';

/**
 * Titles are cosmetic: refresh only a legacy synthetic `wecom-bot-*` user title,
 * and journal failures instead of throwing.
 */

const live = { id: 'session-1' };

function fixture(overrides = {}) {
  const records = [];
  const refreshes = [];
  const title = {
    title: 'wecom-bot-alice',
    source: { kind: 'user' },
    ...overrides.snapshot,
  };
  const service = {
    get: () => title,
    refresh: async (session) => {
      refreshes.push(session);
      if (overrides.error) throw overrides.error;
      return { title: '修复登录问题' };
    },
  };
  const ctx = overrides.ctx ?? {
    get: name => (name === 'sessions' ? { get: () => live } : service),
  };
  const titler = createSessionTitler({ ctx, journal: { write: record => records.push(record) } });
  return { titler, records, refreshes };
}

test('the legacy title prefix is fixed', () => {
  assert.equal(SESSION_TITLE_PREFIX, 'wecom-bot-');
});

test('a legacy pinned title is refreshed through the live Session', async () => {
  const { titler, records, refreshes } = fixture();
  await titler.refreshLegacy('session-1');
  assert.deepEqual(refreshes, [live]);
  assert.equal(records[0].outcome, 'refreshed');
});

test('a legacy title behind a session marker emoji is refreshed too', async () => {
  const { titler, records, refreshes } = fixture({
    snapshot: { title: '📝 wecom-bot-alice', source: { kind: 'user' } },
  });
  await titler.refreshLegacy('session-1');
  assert.deepEqual(refreshes, [live]);
  assert.equal(records[0].outcome, 'refreshed');
});

test('automatic or non-legacy titles are left alone', async () => {
  for (const snapshot of [
    { title: '修复登录问题', source: { kind: 'provider' } },
    { title: '手动标题', source: { kind: 'user' } },
    { title: '📝 手动标题', source: { kind: 'user' } },
  ]) {
    const { titler, records, refreshes } = fixture({ snapshot });
    await titler.refreshLegacy('session-1');
    assert.equal(refreshes.length, 0);
    assert.equal(records.length, 0);
  }
});

test('a missing service or cold Session is silent', async () => {
  const { titler, records, refreshes } = fixture({ ctx: { get: () => undefined } });
  await titler.refreshLegacy('session-1');
  assert.equal(refreshes.length, 0);
  assert.equal(records.length, 0);

  const cold = fixture({ ctx: { get: name => (name === 'sessions' ? { get: () => undefined } : {}) } });
  await cold.titler.refreshLegacy('session-1');
  assert.equal(cold.refreshes.length, 0);
  assert.equal(cold.records.length, 0);
});

test('a rejected refresh is journaled, never thrown', async () => {
  const { titler, records } = fixture({ error: new Error('no provider route') });
  await titler.refreshLegacy('session-1');
  assert.equal(records[0].outcome, 'refresh-failed');
  assert.equal(records[0].level, 'warn');
  assert.match(records[0].error.message, /no provider route/);
});
