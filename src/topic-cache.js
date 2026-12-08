export const topicCacheKey = 'channels.topic-history.v1';
export const topicCacheRows = 300;
const budget = 1 << 20; // UTF-16 code units: at most 2 MiB of serialized values.
const topicBudget = 1 << 17;
const memory = new Map();
let memoryScope;

export function clearMemoryHistory() {
  memory.clear();
  memoryScope = undefined;
}

export function cachedTopicHistory(scope, id) {
  if (!scope) return;
  return (
    (memoryScope === scope ? memory.get(id) : undefined) ??
    readTopicCache(scope)?.find(entry => entry?.id === id)
  );
}

export function readTopicCache(scope) {
  try {
    const raw = localStorage.getItem(topicCacheKey);
    if (!raw || raw.length > budget) return null;
    const data = JSON.parse(raw);
    return data?.scope === scope && Array.isArray(data.topics)
      ? data.topics
      : null;
  } catch {
    return null;
  }
}

export function clearTopicCache() {
  try {
    localStorage.removeItem(topicCacheKey);
    return true;
  } catch {
    return false;
  }
}

export function writeTopicCache(scope, topics) {
  while (true) {
    const value = JSON.stringify({scope, topics});
    if (value.length <= budget) {
      try {
        localStorage.setItem(topicCacheKey, value);
        return true;
      } catch {
        if (!topics.length) return false;
      }
    }
    topics.shift(); // Evict the oldest retained history first.
  }
}

export function rememberTopicHistory(scope, id, history, inMemory = false) {
  if (!scope) return;
  const saved = readTopicCache(scope);
  if (!saved && !inMemory) return;
  const entry = {id, ...history};
  if (JSON.stringify(entry).length > topicBudget) entry.parts = [];
  while (entry.preview.length && JSON.stringify(entry).length > topicBudget)
    entry.preview.shift();
  const usable =
    (entry.preview.length || entry.parts.some(Boolean)) &&
    JSON.stringify(entry).length <= topicBudget;
  if (inMemory) {
    if (memoryScope !== scope) {
      clearMemoryHistory();
      memoryScope = scope;
    }
    memory.delete(id);
    if (usable) memory.set(id, entry);
    if (memory.size > budget / topicBudget)
      memory.delete(memory.keys().next().value);
  }
  if (saved) {
    const remaining = saved.filter(entry => entry?.id !== id);
    if (usable) remaining.push(entry);
    writeTopicCache(scope, remaining);
  }
}

export function pruneTopicCache(scope, keep) {
  if (memoryScope === scope)
    for (const [id, entry] of memory) if (!keep(id, entry)) memory.delete(id);
  const topics = readTopicCache(scope);
  if (!topics) return;
  const remaining = topics.filter(entry => keep(entry?.id, entry));
  if (remaining.length !== topics.length && !writeTopicCache(scope, remaining))
    clearTopicCache();
}
