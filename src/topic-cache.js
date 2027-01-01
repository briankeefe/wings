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
      if (
        entry.preview.shift().role === 'activity' &&
        entry.preview[0]?.role === 'assistant'
      )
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
const cleanupPath = '/recent-history-worker.js';
const generationKey = 'channels.recent-history.generation';
export const offlineReadingKey = 'channels.webapp.offline-reading.v1';
const catalogKey = 'channels.recent-history.catalog';
const offlineCheckedKey = 'channels.recent-history.checked';
const diskTopicBudget = 128 * 1024;
const diskBudget = 8 * 1024 * 1024;
const diskTopicLimit = 256;
const diskWait = 500;
const encoder = new TextEncoder();
let opening;
let cleanupWorker;

function generation() {
  try {
    return localStorage.getItem(generationKey) ?? undefined;
  } catch {
    // If logout cannot fence storage, do not use disk history.
  }
}

export function offlineReadingConsent() {
  try {
    const consent = JSON.parse(localStorage.getItem(offlineReadingKey));
    if (
      typeof consent?.scope === 'string' &&
      typeof consent.lease === 'string' &&
      typeof consent.token === 'string' &&
      typeof consent.generation === 'string' &&
      consent.generation === generation()
    )
      return consent;
  } catch {}
}

export function revokeOfflineReading() {
  // Keep a distinct value so an enable already waiting on storage cannot
  // mistake opt-out for the original, never-enabled setting.
  const consent = offlineReadingConsent();
  localStorage.setItem(offlineReadingKey, `off:${crypto.randomUUID()}`);
  if (consent)
    return bounded(
      transaction('readwrite', true, (store, index) => {
        if (index?.consent !== consent.token || index.lease !== consent.lease)
          return;
        delete index.consent;
        for (const record of index.entries) delete record.name;
        changeCatalog(index);
        store.put(index, '');
      })
    );
}

function changeCatalog(index) {
  index.catalog = crypto.randomUUID();
  try {
    localStorage.setItem(catalogKey, index.catalog);
  } catch {
    // A reader must not keep showing an earlier catalog if we cannot notify it.
    localStorage.removeItem(offlineReadingKey);
  }
}

function openDatabase() {
  return (opening ??= new Promise(resolve => {
    const request = indexedDB.open(database, 1);
    request.onerror = () => resolve();
    request.onupgradeneeded = () => request.result.createObjectStore('history');
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        opening = undefined;
      };
      resolve(db);
    };
  }).catch(() => undefined));
}

function bounded(pending) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, diskWait);
    const finish = value => {
      clearTimeout(timer);
      resolve(value);
    };
    pending.then(finish, () => finish());
  });
}

function historyWorker() {
  return (cleanupWorker ??= (async () => {
    const workers = navigator.serviceWorker;
    if (!workers) return;
    const scope = new URL(cleanupPath, location.origin).href;
    let registration = await workers.getRegistration(scope);
    if (registration?.scope !== scope)
      registration = await workers.register(cleanupPath, {
        scope,
        type: 'module'
      });
    if (registration.active?.state === 'activated') return registration.active;
    const worker =
      registration.installing ?? registration.waiting ?? registration.active;
    if (!worker) return;
    return new Promise(resolve => {
      function ready() {
        if (worker.state !== 'activated' && worker.state !== 'redundant')
          return;
        worker.removeEventListener('statechange', ready);
        resolve(worker.state === 'activated' ? worker : undefined);
      }
      worker.addEventListener('statechange', ready);
      ready();
    });
  })().catch(() => undefined));
}

// All checks and mutations share one store transaction across tabs. The index
// accounts for storage without ever reading every topic's transcript.
async function transaction(mode, cleanup, run) {
  const pending = openDatabase();
  const db = await (cleanup ? pending : bounded(pending));
  if (!db) return;
  return new Promise(resolve => {
    let tx, timer, result;
    try {
      tx = db.transaction('history', mode);
      if (!cleanup) timer = setTimeout(() => tx.abort(), diskWait);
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

function validActivity({id, groups}) {
  return (
    typeof id === 'string' &&
    /^activity:local-[a-f0-9]{64}:(?:[1-9][0-9]*|tail)$/.test(id) &&
    Array.isArray(groups) &&
    groups.length > 0 &&
    groups.every(
      group =>
        typeof group?.label === 'string' &&
        /^[A-Za-z0-9][A-Za-z0-9 ]{0,63}$/.test(group.label) &&
        Number.isSafeInteger(group.count) &&
        group.count > 0 &&
        typeof group.unrecorded === 'boolean'
    ) &&
    Number.isSafeInteger(
      groups.reduce((total, group) => total + group.count, 0)
    )
  );
}

const displayGroups = groups =>
  groups.map(({label, count, unrecorded}) => ({label, count, unrecorded}));

function diskActivity(row, before) {
  if (row?.role !== 'activity' || row.live !== false || !validActivity(row))
    return;
  return {
    before,
    id: row.id,
    groups: displayGroups(row.groups)
  };
}

function diskEntry(id, {target, segments, parts, preview}) {
  const entry = {
    id,
    target,
    segments,
    parts: [],
    preview: [],
    scheduledContextChecked: true
  };
  let size = serializedBytes(entry);
  let activitySize = 0;
  let hasText = false;
  const toolActivity = [];
  const recordSize = record =>
    record
      ? serializedBytes(record) +
        (toolActivity.length ? 1 : ',"toolActivity":[]'.length)
      : 0;
  const addActivity = (record, bytes) => {
    if (!bytes || size + activitySize + bytes > diskTopicBudget) return;
    activitySize += bytes;
    toolActivity.push(record);
  };
  for (let i = preview.length - 1; i >= 0; i--) {
    const source = preview[i];
    const {id, role, text, content, truncated, timestamp} = source;
    if (role === 'activity') {
      const record = diskActivity(source, entry.preview.at(-1)?.id ?? null);
      addActivity(record, recordSize(record));
      continue;
    }
    if (
      role !== 'separator' &&
      (!['user', 'assistant', 'cron'].includes(role) ||
        !text ||
        !savedText(text, truncated))
    )
      continue;
    const row = {id, role, text, content, timestamp};
    const added = serializedBytes(row) + Number(entry.preview.length > 0);
    if (size + activitySize + added > diskTopicBudget && !hasText) {
      // A large tool-only tail must not crowd out all offline text.
      toolActivity.length = 0;
      activitySize = 0;
    }
    if (size + activitySize + added > diskTopicBudget) break;
    const record =
      role === 'assistant' ? diskActivity(preview[i - 1], id) : undefined;
    const bytes = recordSize(record);
    if (size + activitySize + added + bytes > diskTopicBudget && hasText) break;
    size += added;
    entry.preview.push(row);
    if (text) hasText = true;
    if (record) {
      // For a single oversized pair, keep text rather than losing the topic.
      addActivity(record, bytes);
      i--;
    }
  }
  if (!hasText) return;
  entry.preview.reverse();
  // v1 clients must see only the original preview row types and offsets.
  if (toolActivity.length) entry.toolActivity = toolActivity.reverse();
  size += activitySize;

  // A cursor may only reuse a complete prefix represented in this window.
  // Tool summaries are for painting, not enough to reconstruct a stock prefix.
  // Reference only complete text rows rather than storing them twice.
  const offsets = new Map(entry.preview.map((row, offset) => [row.id, offset]));
  entry.parts = parts.map(part => {
    if (!part) return null;
    const rows = [];
    for (const row of part.rows) {
      const offset = offsets.get(row.row_id);
      const shown = entry.preview[offset];
      if (
        !shown ||
        row.row_kind !== 'message' ||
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
  // Legacy previews did not retain merge evidence. Recheck online before
  // restoring a row that could contain Hermes' blank-line join.
  if (
    entry.scheduledContextChecked !== true &&
    entry.preview.some(row => row.role === 'user' && row.text?.includes('\n\n'))
  )
    return;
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
  if (Array.isArray(entry.toolActivity)) {
    const anchors = new Set(entry.preview.map(row => row.id));
    anchors.add(null);
    const byAnchor = new Map();
    const seen = new Set();
    for (const summary of entry.toolActivity) {
      if (
        !summary ||
        !anchors.has(summary.before) ||
        seen.has(summary.id) ||
        !validActivity(summary)
      )
        continue;
      const {before, id, groups} = summary;
      if (!byAnchor.has(before)) byAnchor.set(before, []);
      byAnchor.get(before).push({
        role: 'activity',
        id,
        live: false,
        groups: displayGroups(groups)
      });
      seen.add(id);
    }
    const preview = [];
    for (const row of entry.preview) {
      for (const activity of byAnchor.get(row.id) ?? []) preview.push(activity);
      preview.push(row);
    }
    entry.preview = preview.concat(byAnchor.get(null) ?? []);
    delete entry.toolActivity;
  }
  return entry;
}

// Called in an extendable worker event so contention cannot outlive cleanup
// merely because the signing-out document navigated away.
export function eraseRecentHistory(stamp) {
  return transaction('readwrite', true, (store, index) => {
    if (index?.generation === stamp) store.clear();
  });
}

export async function clearRecentHistory() {
  const stamp = generation();
  try {
    localStorage.removeItem(generationKey);
    localStorage.removeItem(offlineReadingKey);
  } catch {}
  if (!stamp) return;
  const channel = new MessageChannel();
  try {
    await bounded(
      historyWorker().then(worker => {
        if (!worker) return eraseRecentHistory(stamp);
        return new Promise(resolve => {
          channel.port1.onmessage = resolve;
          worker.postMessage(stamp, [channel.port2]);
        });
      })
    );
  } finally {
    channel.port1.close();
  }
}

export async function openRecentHistory(scope, signal, onReplace) {
  // Do not create persistent records without an active logout cleanup worker.
  if (!(await bounded(historyWorker())) || signal.aborted) return;
  let stamp = generation();
  if (stamp === undefined) {
    try {
      localStorage.setItem(generationKey, crypto.randomUUID());
      stamp = generation();
    } catch {}
  }
  if (stamp === undefined) return;
  const active = () => !signal.aborted && generation() === stamp;
  const claim = transaction('readwrite', true, (store, index, done) => {
    if (!active()) return;
    if (index?.scope === scope && index.generation === stamp) {
      if (index.consent && offlineReadingConsent()?.token !== index.consent) {
        delete index.consent;
        for (const record of index.entries) delete record.name;
        store.put(index, '');
      }
      done({lease: index.lease});
      return;
    }
    if (offlineReadingConsent()) revokeOfflineReading();
    const lease = crypto.randomUUID();
    const fresh = {
      scope,
      generation: stamp,
      lease,
      revision: 0,
      serial: 0,
      entries: []
    };
    store.clear();
    store.put(fresh, '');
    done({lease, replaced: index?.generation === stamp});
  });
  const opened = await bounded(
    claim.then(result => {
      if (result?.replaced && active()) onReplace();
      return result;
    })
  );
  if (!opened || !active()) return;

  const use = (mode, cleanup, run) =>
    transaction(mode, cleanup, (store, index, done) => {
      if (
        (cleanup ? generation() === stamp : active()) &&
        index?.lease === opened.lease
      )
        run(store, index, done);
    });
  return {
    lease: opened.lease,
    async offlineTopics(listed, checked, enable) {
      if (!enable && !offlineReadingConsent()) return;
      let issued;
      const result = await use('readwrite', false, (store, index, done) => {
        if (enable) {
          if (
            localStorage.getItem(offlineReadingKey) !== enable.expected ||
            !enable.verified()
          )
            return;
        } else {
          const consent = offlineReadingConsent();
          if (
            !consent ||
            consent.lease !== index.lease ||
            consent.token !== index.consent ||
            checked < Number(localStorage.getItem(offlineCheckedKey))
          )
            return;
        }
        let changed = Boolean(enable);
        for (const item of index.entries) {
          const topic = listed.get(item.id);
          const name =
            topic?.historyTarget === item.target ? topic.name : undefined;
          if (name === item.name) continue;
          if (name) item.name = name;
          else delete item.name;
          changed = true;
        }
        localStorage.setItem(offlineCheckedKey, String(checked));
        if (enable) {
          issued = index.consent = crypto.randomUUID();
          localStorage.setItem(
            offlineReadingKey,
            JSON.stringify({
              scope,
              generation: stamp,
              lease: index.lease,
              token: issued
            })
          );
        }
        if (changed) {
          changeCatalog(index);
          store.put(index, '');
        }
        done(true);
      });
      if (!issued) return result;
      if (offlineReadingConsent()?.token !== issued) return;
      if (result) return true;
      revokeOfflineReading();
    },
    prune(keep, invalidate = false) {
      return use('readwrite', true, (store, index) => {
        const entries = index.entries.filter(record => {
          if (keep(record.id, record)) return true;
          store.delete(record.id);
          return false;
        });
        if (!invalidate && entries.length === index.entries.length) return;
        if (entries.length !== index.entries.length && index.consent)
          changeCatalog(index);
        index.entries = entries;
        index.revision++;
        store.put(index, '');
      });
    },
    async read(id, includeEntry) {
      const held = await use('readonly', false, (store, index, done) => {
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
      const update = (history, invalidate, listed) =>
        use('readwrite', invalidate, (store, index, done) => {
          const previous = index.entries.findIndex(record => record.id === id);
          if (
            !invalidate &&
            (held.revision !== index.revision ||
              held.version !== index.entries[previous]?.version)
          )
            return;
          const earlier =
            previous === -1 ? null : index.entries.splice(previous, 1)[0];
          const saved = history && diskEntry(id, history);
          let changed = !saved && Boolean(earlier?.name);
          if (saved) {
            const {entry, size} = saved;
            const version = ++index.serial;
            const consent = offlineReadingConsent();
            const topic = listed?.topics.get(id);
            let name;
            if (
              consent?.lease === index.lease &&
              consent.token === index.consent
            )
              name =
                listed?.checked ===
                  Number(localStorage.getItem(offlineCheckedKey)) &&
                topic?.historyTarget === entry.target
                  ? topic.name
                  : earlier?.target === entry.target
                    ? earlier.name
                    : undefined;
            changed =
              earlier?.name !== name ||
              (name && earlier?.target !== entry.target);
            const record = {id, target: entry.target, size, version};
            if (name) record.name = name;
            index.entries.push(record);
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
            changed ||= Boolean(oldest.name);
            store.delete(oldest.id);
          }
          if (changed) changeCatalog(index);
          store.put(index, '');
          done(index.revision);
        });
      return {
        get entry() {
          if (active()) return held.entry;
        },
        save: (history, listed) => update(history, false, listed),
        async invalidate() {
          held.revision = await update(undefined, true);
          held.version = undefined;
          held.entry = undefined;
        }
      };
    }
  };
}
