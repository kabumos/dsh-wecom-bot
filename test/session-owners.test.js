import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionOwnerStore } from '../src/client/session-owners.ts';

test('the sidebar owner store refreshes one shared snapshot and keeps the last known notes on failure', async () => {
  let loads = 0;
  let fail = false;
  let view = { owners: { 'session-1': '小胖' } };
  const store = createSessionOwnerStore(async () => {
    loads++;
    if (fail) throw new Error('host restarting');
    return view;
  }, 60_000);
  const seen = [];
  const unsubscribe = store.subscribe(() => seen.push(store.getSnapshot()));

  await store.refresh();
  assert.deepEqual(store.getSnapshot(), { owners: { 'session-1': '小胖' } });
  await store.refresh();
  assert.equal(seen.length, 1, 'an unchanged answer does not re-render every Session row');

  fail = true;
  await store.refresh();
  assert.deepEqual(store.getSnapshot(), { owners: { 'session-1': '小胖' } },
    'a failed poll keeps the last known marker instead of clearing it');

  fail = false;
  view = { owners: { 'session-1': '张三', 'session-2': '群聊备注' } };
  await store.refresh();
  assert.equal(seen.length, 2);
  assert.deepEqual(store.getSnapshot(), { owners: { 'session-1': '张三', 'session-2': '群聊备注' } });

  unsubscribe();
  const stop = store.start();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(loads >= 5, 'starting the store performs an immediate read');
  stop();
});
