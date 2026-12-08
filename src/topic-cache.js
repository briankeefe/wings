export const topicCacheRows = 300;
const budget = 1 << 20; // UTF-16 code units: 2 MiB of serialized history.
const topicBudget = 1 << 17;
const memory = new Map();
let memoryScope;

export function clearMemoryHistory() {
  memory.clear();
  memoryScope = undefined;
}

export function cachedTopicHistory(scope, id) {
  if (scope && memoryScope === scope) return memory.get(id);
}

export function purgeLegacyTopicCache() {
  try {
    localStorage.removeItem('channels.topic-history.v1');
  } catch {
    // Storage may be unavailable; the app never restores history from it.
  }
}

export function rememberTopicHistory(scope, id, history) {
  if (!scope) return;
  const entry = {id, ...history};
  let size = JSON.stringify(entry).length;
  if (size > topicBudget) {
    entry.parts = [];
    size = JSON.stringify(entry).length;
    while (entry.preview.length && size > topicBudget) {
      entry.preview.shift();
      size = JSON.stringify(entry).length;
    }
  }
  const usable =
    size <= topicBudget && (entry.preview.length || entry.parts.some(Boolean));
  if (memoryScope !== scope) {
    clearMemoryHistory();
    memoryScope = scope;
  }
  memory.delete(id);
  if (usable) memory.set(id, entry);
  if (memory.size > budget / topicBudget)
    memory.delete(memory.keys().next().value);
}

export function pruneTopicCache(scope, keep) {
  if (memoryScope === scope)
    for (const [id, entry] of memory) if (!keep(id, entry)) memory.delete(id);
}
