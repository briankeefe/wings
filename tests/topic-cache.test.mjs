import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  cachedTopicHistory,
  clearMemoryHistory,
  pruneTopicCache,
  purgeLegacyTopicCache,
  rememberTopicHistory
} from '../src/topic-cache.js';

test('legacy transcript storage is removed without reading or rewriting it', t => {
  const calls = [];
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: key => calls.push(['read', key]),
      setItem: key => calls.push(['write', key]),
      removeItem: key => calls.push(['remove', key])
    }
  });
  purgeLegacyTopicCache();
  assert.deepEqual(calls, [['remove', 'channels.topic-history.v1']]);
});

test('memory bounds history and never restores a discarded scope', t => {
  t.after(clearMemoryHistory);
  for (let i = 0; i < 9; i++)
    rememberTopicHistory('account A', i, {
      target: 'original',
      preview: [{text: 'Prefetched'}],
      parts: []
    });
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
  rememberTopicHistory('account A', 7, {
    parts: [{rows: [{text: '中'.repeat(1 << 17)}]}],
    preview: [{text: 'This preview survives'}]
  });
  assert.deepEqual(cachedTopicHistory('account A', 7).parts, []);
  assert.equal(
    cachedTopicHistory('account A', 7).preview[0].text,
    'This preview survives'
  );
  rememberTopicHistory('account B', 7, {
    parts: [],
    preview: [{text: 'Another account'}]
  });
  assert.equal(cachedTopicHistory('account A', 7), undefined);
  clearMemoryHistory();
  assert.equal(cachedTopicHistory('account B', 7), undefined);
});
