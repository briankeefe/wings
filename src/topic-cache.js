export const topicCacheKey = 'channels.topic-history.v1';
export const topicCacheRows = 300;
const budget = 1 << 20; // UTF-16 code units: at most 2 MiB of serialized values.
const topicBudget = 1 << 17;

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
    topics.shift(); // Oldest successful open loses its entry first.
  }
}

export function rememberTopicHistory(scope, id, history) {
  const topics = readTopicCache(scope);
  if (!topics) return;
  const remaining = topics.filter(entry => entry?.id !== id);
  const entry = {id, ...history};
  if (JSON.stringify(entry).length > topicBudget) entry.parts = [];
  while (entry.preview.length && JSON.stringify(entry).length > topicBudget)
    entry.preview.shift();
  if (entry.preview.length || entry.parts.some(Boolean)) remaining.push(entry);
  writeTopicCache(scope, remaining);
}

export function pruneTopicCache(scope, hasTopic) {
  const topics = readTopicCache(scope);
  if (!topics) return;
  const remaining = topics.filter(entry => hasTopic(entry?.id));
  if (remaining.length !== topics.length && !writeTopicCache(scope, remaining))
    clearTopicCache();
}
