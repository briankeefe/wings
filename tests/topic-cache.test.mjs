import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  cachedTopicHistory,
  clearMemoryHistory,
  clearTopicCache,
  pruneTopicCache,
  readTopicCache,
  rememberTopicHistory,
  writeTopicCache
} from '../src/topic-cache.js';

test('bounded cache evicts old topics and never restores another scope', t => {
  let stored;
  let quota = Infinity;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: () => stored,
      setItem: (key, value) => {
        if (value.length > quota) throw new Error('Quota exceeded');
        stored = value;
      },
      removeItem: () => (stored = undefined)
    }
  });
  assert.equal(writeTopicCache('account A', []), true);
  for (let i = 0; i < 16; i++)
    rememberTopicHistory('account A', i, {
      preview: [{text: '中'.repeat(100_000)}],
      parts: []
    });
  assert.ok(stored.length <= 1 << 20);
  assert.equal(readTopicCache('account A')[0].id, 6);
  assert.equal(readTopicCache('account B'), null);
  quota = 100_100;
  pruneTopicCache('account A', id => id !== 15);
  assert.deepEqual(
    readTopicCache('account A').map(entry => entry.id),
    [14]
  );
  quota = 0;
  assert.equal(writeTopicCache('account B', []), false);
  assert.equal(clearTopicCache(), true);
  assert.equal(readTopicCache('account A'), null);

  quota = Infinity;
  t.after(clearMemoryHistory);
  for (let i = 0; i < 9; i++)
    rememberTopicHistory(
      'account A',
      i,
      {target: 'original', preview: [{text: 'Prefetched'}], parts: []},
      true
    );
  assert.equal(stored, undefined, 'Warming does not opt in to storage');
  assert.equal(cachedTopicHistory('account A', 0), undefined);
  assert.equal(
    cachedTopicHistory('account A', 8).preview[0].text,
    'Prefetched'
  );
  assert.equal(cachedTopicHistory('account B', 8), undefined);
  pruneTopicCache(
    'account A',
    (id, entry) => id !== 8 && entry.target === 'original'
  );
  assert.equal(cachedTopicHistory('account A', 8), undefined);
  clearMemoryHistory();
  assert.equal(cachedTopicHistory('account A', 7), undefined);
});
