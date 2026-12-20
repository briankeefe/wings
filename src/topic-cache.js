export const topicCacheRows = 300;
export const recentTopicMessages = 60;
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
    entry.preview = entry.preview.slice();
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

const database = 'channels.recent-history.v1';
const generationKey = 'channels.recent-history.generation';
const diskTopicBudget = 128 * 1024;
const diskBudget = 8 * 1024 * 1024;
const diskTopicLimit = 256;
const diskWait = 500;
const encoder = new TextEncoder();
let opening;

function generation() {
  try {
    return localStorage.getItem(generationKey) ?? undefined;
  } catch {
    // If logout cannot fence storage, do not use disk history.
  }
}

function openDatabase() {
  return (opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(database, 1);
    let expired = false;
    const fail = () => {
      expired = true;
      reject(new Error('Storage unavailable'));
    };
    const timer = setTimeout(fail, diskWait);
    request.onblocked = request.onerror = () => {
      clearTimeout(timer);
      fail();
    };
    request.onupgradeneeded = () => request.result.createObjectStore('history');
    request.onsuccess = () => {
      clearTimeout(timer);
      const db = request.result;
      if (expired) return db.close();
      db.onversionchange = () => {
        db.close();
        opening = undefined;
      };
      resolve(db);
    };
  }).catch(() => undefined));
}

// All checks and mutations share one store transaction across tabs. The index
// accounts for storage without ever reading every topic's transcript.
async function transaction(mode, run) {
  const db = await openDatabase();
  if (!db) return;
  return new Promise(resolve => {
    let tx, timer, result;
    try {
      tx = db.transaction('history', mode);
      timer = setTimeout(() => tx.abort(), diskWait);
      // Quota aborts and blocked storage are cache misses, never app errors.
      tx.onabort = () => {
        clearTimeout(timer);
        resolve();
      };
      tx.oncomplete = () => {
        clearTimeout(timer);
        resolve(result);
      };
      const store = tx.objectStore('history');
      const read = store.get('');
      read.onsuccess = () => {
        try {
          run(store, read.result, value => (result = value));
        } catch {
          tx.abort();
        }
      };
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

function savedText(text, truncated) {
  return (
    typeof text === 'string' &&
    !truncated &&
    !text.startsWith('Topic instructions:\n') &&
    !text.startsWith('[Wings client guidance, not part of the user message]\n')
  );
}

const serializedBytes = value => encoder.encode(JSON.stringify(value)).length;

function diskEntry(id, {target, segments, parts, preview}) {
  const entry = {id, target, segments, parts: [], preview: []};
  let size = serializedBytes(entry);
  for (let i = preview.length - 1; i >= 0; i--) {
    const {id, role, text, content, truncated} = preview[i];
    if (role !== 'separator' && (!text || !savedText(text, truncated)))
      continue;
    const row = {id, role, text, content};
    const added = serializedBytes(row) + Number(entry.preview.length > 0);
    if (size + added > diskTopicBudget) break;
    size += added;
    entry.preview.push(row);
  }
  entry.preview.reverse();
  if (!entry.preview.some(row => row.role !== 'separator')) return;

  // A cursor may only reuse a complete prefix represented in this window.
  // Reference the text rather than storing it twice. Other prefixes need the
  // stock projection for media, tool activity, and hidden turn boundaries.
  const offsets = new Map(entry.preview.map((row, offset) => [row.id, offset]));
  entry.parts = parts.map(part => {
    if (!part) return null;
    const rows = [];
    for (const row of part.rows) {
      const offset = offsets.get(row.row_id);
      const shown = entry.preview[offset];
      if (
        !shown ||
        shown.role !== row.role ||
        shown.text !== row.text ||
        (row.display_kind && row.display_kind !== 'steer') ||
        row.channel_images?.length ||
        row.channel_file_names?.length ||
        row.truncated ||
        row.display_metadata?.completion_note
      )
        return null;
      rows.push({
        offset,
        submissionId: row.display_metadata?.submission_id,
        steer: row.display_kind === 'steer'
      });
    }
    return {cursor: part.cursor, rows};
  });
  const withParts = size + serializedBytes(entry.parts) - 2; // Empty parts array.
  if (withParts <= diskTopicBudget) size = withParts;
  else entry.parts = [];
  return {entry, size};
}

function restoreParts(entry) {
  if (!entry) return;
  entry.parts = entry.parts.map(
    part =>
      part && {
        cursor: part.cursor,
        rows: part.rows.map(({offset, submissionId, steer}) => {
          const {id, role, text} = entry.preview[offset];
          return {
            row_kind: 'message',
            row_id: id,
            role,
            text,
            display_kind: steer ? 'steer' : undefined,
            display_metadata: {submission_id: submissionId}
          };
        })
      }
  );
  return entry;
}

export function clearRecentHistory() {
  // Fence reads immediately, even if a clear transaction cannot run before
  // navigation or the browser won't open the database in this tab.
  const stamp = generation();
  try {
    localStorage.removeItem(generationKey);
  } catch {}
  return transaction('readwrite', (store, index) => {
    if (index && (!generation() || index.generation === stamp)) store.clear();
  });
}

export async function openRecentHistory(scope, signal, onReplace) {
  let stamp = generation();
  if (stamp === undefined) {
    try {
      localStorage.setItem(generationKey, crypto.randomUUID());
      stamp = generation();
    } catch {}
  }
  if (stamp === undefined) return;
  const active = () => !signal.aborted && generation() === stamp;
  const opened = await transaction('readwrite', (store, index, done) => {
    if (!active()) return;
    if (index?.scope === scope && index.generation === stamp) {
      done({lease: index.lease});
      return;
    }
    const lease = crypto.randomUUID();
    store.clear();
    store.put(
      {scope, generation: stamp, lease, revision: 0, serial: 0, entries: []},
      ''
    );
    done({lease, replaced: index?.generation === stamp});
  });
  if (!opened || !active()) return;
  if (opened.replaced) onReplace();

  const use = (mode, run) =>
    transaction(mode, (store, index, done) => {
      if (active() && index?.lease === opened.lease) run(store, index, done);
    });
  return {
    prune(keep, invalidate = false) {
      return use('readwrite', (store, index) => {
        const entries = index.entries.filter(record => {
          if (keep(record.id, record)) return true;
          store.delete(record.id);
          return false;
        });
        if (!invalidate && entries.length === index.entries.length) return;
        index.entries = entries;
        index.revision++;
        store.put(index, '');
      });
    },
    async read(id, includeEntry) {
      const held = await use('readonly', (store, index, done) => {
        const {revision} = index;
        const version = index.entries.find(record => record.id === id)?.version;
        if (!includeEntry || version === undefined) {
          done({revision, version});
          return;
        }
        const request = store.get(id);
        request.onsuccess = () =>
          done({revision, version, entry: request.result});
      });
      if (!held || !active()) return;
      try {
        held.entry = restoreParts(held.entry);
      } catch {
        held.entry = undefined;
      }
      const update = (history, invalidate) =>
        use('readwrite', (store, index, done) => {
          const previous = index.entries.findIndex(record => record.id === id);
          if (
            !invalidate &&
            (held.revision !== index.revision ||
              held.version !== index.entries[previous]?.version)
          )
            return;
          if (previous !== -1) index.entries.splice(previous, 1);
          const saved = history && diskEntry(id, history);
          if (saved) {
            const {entry, size} = saved;
            const version = ++index.serial;
            index.entries.push({id, target: entry.target, size, version});
            store.put(entry, id);
          } else if (previous !== -1) store.delete(id);
          if (invalidate) index.revision++;
          let bytes = index.entries.reduce(
            (sum, record) => sum + record.size,
            0
          );
          while (bytes > diskBudget || index.entries.length > diskTopicLimit) {
            const oldest = index.entries.shift();
            bytes -= oldest.size;
            store.delete(oldest.id);
          }
          store.put(index, '');
          done(index.revision);
        });
      return {
        get entry() {
          if (active()) return held.entry;
        },
        save: history => update(history, false),
        async invalidate() {
          held.revision = await update(undefined, true);
          held.version = undefined;
          held.entry = undefined;
        }
      };
    }
  };
}
