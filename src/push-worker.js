const topicId = /^(?:topic-[a-f0-9]{32}|local-[a-f0-9]{64})$/;
const eventId = /^[a-f0-9]{32}$/;
const replyId = /^reply:[1-9][0-9]{0,18}$/;

function request(body) {
  return fetch('/api/notifications', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000)
  });
}

let badgeUpdate = Promise.resolve();
function updateBadge() {
  return (badgeUpdate = badgeUpdate.catch(() => {}).then(async () => {
    const response = await request({action: 'unread-count'});
    if (response.status === 401) return navigator.setAppBadge(0);
    if (!response.ok) return;
    const {unreadCount} = await response.json();
    if (Number.isSafeInteger(unreadCount) && unreadCount >= 0)
      await navigator.setAppBadge(unreadCount);
  }));
}

// Push delivery must not wait for every existing app tab to close after an update.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));

// Sent as source, not run in the worker. Never populate the field from disk,
// the URL, browser form restoration or a previous offline visit.
function offlineEditor() {
  const key = 'channels.webapp.device-drafts.v1';
  const note = document.querySelector('textarea');
  const status = document.querySelector('[role=status]');
  const retry = document.querySelector('#offline-reconnect');
  const id = crypto.randomUUID();
  let generation,
    saved = false;
  const read = () => {
    try {
      return JSON.parse(localStorage.getItem(key));
    } catch {}
  };
  retry.onclick = () => {
    if (saved || !note.value || confirm('Leave without saving this note?'))
      location.reload();
  };
  function reset() {
    note.value = '';
    note.hidden = true;
    status.textContent = '';
  }
  addEventListener('pagehide', reset);
  addEventListener('storage', event => {
    if ((!event.key || event.key === key) && read()?.generation !== generation)
      reset();
  });
  reset();
  try {
    generation = read()?.generation;
  } catch {}
  if (!generation || !navigator.locks) return;
  note.hidden = false;
  status.textContent =
    'Write a new note on this device. Reconnect to review it in a topic.';
  note.oninput = () => {
    saved = false;
    const value = note.value;
    navigator.locks
      .request(key, () => {
        if (value !== note.value) return;
        const state = read();
        if (state?.generation !== generation) return reset();
        const index = state.notes.findIndex(entry => entry[0] === id);
        if (index !== -1) state.notes.splice(index, 1);
        if (value) state.notes.push([id, value]);
        const raw = JSON.stringify(state);
        if (
          value.length > 16384 ||
          state.notes.length > 4 ||
          raw.length > 131072
        )
          throw new Error('Full');
        localStorage.setItem(key, raw);
        saved = true;
        status.textContent = value
          ? 'Saved on this device. Reconnect to review in an empty composer.'
          : 'Write a new note on this device.';
      })
      .catch(() => {
        status.textContent =
          'Couldn’t save changes. Copy your note before leaving.';
      });
  };
}

// Runs in the fallback document, not the worker. Use the same cache and
// fences as topic-cache.js, with one readonly transaction per rendered view.
function offlineReader() {
  const consentKey = 'channels.webapp.offline-reading.v1';
  const generationKey = 'channels.recent-history.generation';
  const catalogKey = 'channels.recent-history.catalog';
  const topicPattern = /^(?:topic-[a-f0-9]{32}|local-[a-f0-9]{64})$/;
  const targetPattern = /^local-[a-f0-9]{64}$/;
  const section = document.querySelector('#saved-reading');
  const indexPane = document.querySelector('#saved-index');
  const list = document.querySelector('#saved-topics');
  const article = document.querySelector('#saved-chat');
  const heading = article.querySelector('h2');
  const transcript = document.querySelector('#saved-transcript');
  const empty = document.querySelector('#saved-empty');
  let initial,
    consent,
    renderId = 0;
  try {
    initial = localStorage.getItem(consentKey);
    consent = JSON.parse(initial);
    if (
      !consent?.token ||
      !consent.lease ||
      !consent.generation ||
      JSON.parse(consent.scope)[0] !== location.origin
    )
      return;
  } catch {
    return;
  }

  const catalog = () => {
    try {
      if (
        localStorage.getItem(consentKey) === initial &&
        localStorage.getItem(generationKey) === consent.generation
      )
        return localStorage.getItem(catalogKey);
    } catch {}
  };
  function reset() {
    renderId++;
    section.hidden = true;
    transcript.replaceChildren();
    list.replaceChildren();
    heading.textContent = '';
  }
  function read(version, id, hint) {
    return new Promise(resolve => {
      const timeout = setTimeout(resolve, 700);
      const finish = value => {
        clearTimeout(timeout);
        resolve(value);
      };
      const request = indexedDB.open('channels.recent-history.v1', 1);
      request.onblocked = request.onerror = () => finish();
      request.onupgradeneeded = () => request.transaction.abort();
      request.onsuccess = () => {
        const db = request.result;
        try {
          const tx = db.transaction('history', 'readonly');
          const store = tx.objectStore('history');
          const lookup = store.get('');
          let result;
          tx.onabort = () => finish();
          tx.oncomplete = () => finish(result);
          lookup.onsuccess = () => {
            const index = lookup.result;
            if (
              index?.catalog !== version ||
              index.scope !== consent.scope ||
              index.generation !== consent.generation ||
              index.lease !== consent.lease ||
              index.consent !== consent.token ||
              !Array.isArray(index.entries)
            )
              return;
            const topics = index.entries
              .filter(
                item =>
                  typeof item?.name === 'string' &&
                  item.name &&
                  topicPattern.test(item.id) &&
                  targetPattern.test(item.target)
              )
              .reverse();
            const topic = topics.find(
              item =>
                item.id === id ||
                (!id &&
                  hint?.scope === consent.scope &&
                  item.id === hint.id &&
                  item.target === hint.fence)
            );
            result = {topics, topic};
            if (!topic) return;
            const saved = store.get(topic.id);
            saved.onsuccess = () => {
              const entry = saved.result;
              if (
                entry?.id === topic.id &&
                entry.target === topic.target &&
                Array.isArray(entry.preview)
              ) {
                result.preview = entry.preview;
                result.toolActivity = entry.toolActivity;
              }
            };
          };
        } catch {
          finish();
        } finally {
          db.close();
        }
      };
    });
  }
  // The fallback cannot load the online renderer. Render only the saved
  // display schema, with native disclosure and no network-backed actions.
  function toolActivity({id, groups}) {
    if (
      typeof id !== 'string' ||
      !/^activity:local-[a-f0-9]{64}:(?:[1-9][0-9]*|tail)$/.test(id) ||
      !Array.isArray(groups) ||
      !groups.length ||
      !groups.every(
        group =>
          typeof group?.label === 'string' &&
          /^[A-Za-z0-9][A-Za-z0-9 ]{0,63}$/.test(group.label) &&
          Number.isSafeInteger(group.count) &&
          group.count > 0 &&
          typeof group.unrecorded === 'boolean'
      )
    )
      return;
    const total = groups.reduce((sum, group) => sum + group.count, 0);
    if (!Number.isSafeInteger(total)) return;
    const details = document.createElement('details');
    details.className = 'tool-trace';
    const summary = document.createElement('summary');
    const count = document.createElement('span');
    count.className = 'tool-count';
    count.textContent = `${total} ${total === 1 ? 'call' : 'calls'}`;
    summary.append('Tool activity', ' · ', count);
    const list = document.createElement('ol');
    list.setAttribute('role', 'list');
    for (const {label, count, unrecorded} of groups) {
      const item = document.createElement('li');
      item.textContent = count > 1 ? `${label} ×${count} ` : `${label} `;
      if (unrecorded) item.append('No result recorded');
      list.append(item);
    }
    details.append(summary, list);
    return details;
  }

  async function render(focus = false) {
    reset();
    const rendering = renderId;
    const version = catalog();
    if (!version) return;
    const hash = location.hash;
    const id = /^#\/chat\/([^/]+)(?:\/(?:scheduled(?:\/[a-f0-9]{32})?|reply\/[1-9][0-9]{0,18}))?$/.exec(
      hash
    )?.[1];
    let hint;
    if (!hash) {
      try {
        hint = JSON.parse(localStorage.getItem('channels.webapp.resume.v1'));
      } catch {}
    }
    let result;
    try {
      result = await read(version, id, hint);
    } catch {}
    if (!result || rendering !== renderId || version !== catalog()) return;

    const {topics, topic, preview} = result;
    article.hidden = !preview?.length;
    indexPane.hidden = !article.hidden;
    empty.hidden = !article.hidden || (!id && topics.length > 0);
    empty.textContent = id
      ? 'This conversation isn’t saved for offline reading.'
      : 'No conversations are saved for offline reading yet.';
    if (article.hidden) {
      for (const item of topics) {
        const li = document.createElement('li');
        const link = document.createElement('a');
        link.href = `#/chat/${item.id}`;
        link.textContent = item.name;
        li.append(link);
        list.append(li);
      }
    } else {
      heading.textContent = topic.name;
      let place;
      const anchors = new Set(preview.map(row => row?.id));
      anchors.add(null);
      const byAnchor = new Map();
      const seen = new Set();
      if (Array.isArray(result.toolActivity))
        for (const row of result.toolActivity) {
          if (!row || !anchors.has(row.before) || seen.has(row.id)) continue;
          const details = toolActivity(row);
          if (!details) continue;
          if (!byAnchor.has(row.before)) byAnchor.set(row.before, []);
          byAnchor.get(row.before).push(details);
          seen.add(row.id);
        }
      for (const row of preview) {
        for (const details of byAnchor.get(row?.id) ?? [])
          transcript.append(details);
        const message = document.createElement(
          row?.role === 'separator' ? 'p' : 'article'
        );
        if (row?.role === 'separator') {
          message.className = 'saved-separator';
          message.textContent = 'Fresh context';
        } else {
          const label = {
            user: 'You',
            assistant: 'Hermes',
            cron: 'Scheduled result'
          };
          if (!Object.hasOwn(label, row?.role) || typeof row.text !== 'string')
            continue;
          message.className = `saved-${row.role}`;
          message.setAttribute('aria-label', label[row.role]);
          message.textContent = row.text;
          if (
            !hash &&
            Number.isSafeInteger(hint?.place?.id) &&
            hint.place.id > 0 &&
            row.id === hint.place.id
          )
            place = message;
        }
        transcript.append(message);
      }
      for (const details of byAnchor.get(null) ?? [])
        transcript.append(details);
      section.hidden = false;
      transcript.scrollTop =
        place && Number.isFinite(hint.place.offset)
          ? place.getBoundingClientRect().top -
            transcript.getBoundingClientRect().top -
            hint.place.offset
          : transcript.scrollHeight;
    }
    section.hidden = false;
    if (focus)
      (article.hidden ? indexPane.querySelector('h2') : heading).focus();
  }
  addEventListener('hashchange', () => void render(true));
  addEventListener('storage', event => {
    if (
      !event.key ||
      [consentKey, generationKey, catalogKey].includes(event.key)
    )
      void render();
  });
  addEventListener('pagehide', reset);
  addEventListener('pageshow', event => {
    if (event.persisted) void render();
  });
  addEventListener('focus', () => {
    if (!catalog()) reset();
  });
  void render();
}

function offlinePage() {
  const nonce = crypto.randomUUID();
  return new Response(
    `<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Wings offline</title>
<style nonce="${nonce}">
  :root {
    color-scheme:dark;font:1rem/1.5 system-ui;
    --canvas:oklch(15% .005 265);--text:oklch(91% .005 265);
    --accent:oklch(77% .17 248);--panel:oklch(17% .005 265);
    --bubble:oklch(23% .006 265);--border:oklch(30% .006 265);
    --divider:oklch(25% .005 265);--muted:oklch(72% .01 265);
    color:var(--text);background:var(--canvas)
  }
  body {margin:0}
  main,.offline-bar > div {box-sizing:border-box;max-width:42rem;margin-inline:auto;padding-inline:1rem}
  .offline-bar {position:sticky;top:0;z-index:1;background:var(--panel);border-bottom:1px solid var(--divider)}
  .offline-bar > div,.saved-chat-heading {display:flex;align-items:center;gap:.5rem}
  .offline-bar > div {justify-content:space-between;min-height:54px}
  h1,h2 {margin:0;font:1.25rem/1.25 Georgia,serif;overflow-wrap:anywhere}
  a,button {color:var(--accent)}
  button,textarea {font:inherit}
  button {min-height:44px;padding-inline:.5rem;background:none;border:0;cursor:pointer}
  :focus-visible {outline:2px solid var(--accent);outline-offset:2px}
  #saved-reading {margin-block:.75rem 1rem}
  .offline-caption {margin:.125rem 0 .625rem;color:var(--muted);font-size:.875rem}
  #saved-topics {list-style:none;margin:0;padding:0}
  #saved-topics li {border-top:1px solid var(--divider)}
  #saved-topics a,.saved-chat-heading a {display:flex;align-items:center;min-height:44px}
  #saved-topics a {padding:.25rem 0;color:inherit;overflow-wrap:anywhere}
  .saved-chat-heading a {justify-content:center;min-width:44px;margin-inline-start:-.5rem;text-decoration:none;font-size:1.25rem}
  #saved-transcript {overflow-y:auto;max-block-size:min(68dvh,42rem);padding-inline:2px;font:1.125rem/1.5 Georgia,serif}
  #saved-transcript > * {white-space:pre-wrap;overflow-wrap:anywhere;margin-block:.5rem 1rem}
  #saved-transcript .saved-user {
    width:fit-content;max-width:85%;margin-inline-start:auto;padding:.5rem .75rem;
    border:1px solid var(--border);border-radius:12px 12px 3px 12px;background:var(--bubble);
    font:1rem/1.4 system-ui
  }
  .saved-separator,.saved-cron {font: .875rem/1.4 system-ui;color:var(--muted)}
  .saved-separator {text-align:center}
  #saved-transcript .tool-trace {width:fit-content;color:var(--muted);font:.8125rem/1.4 system-ui}
  .tool-trace summary {align-content:center;min-height:44px;cursor:pointer}
  .tool-trace ol {list-style:none;margin:0;padding-inline-start:1rem}
  #offline-notes {padding-bottom:1rem}
  #offline-notes p:empty {display:none}
  textarea {box-sizing:border-box;width:100%;resize:vertical;padding:.6rem;border:1px solid var(--muted);border-radius:6px;background:var(--panel)}
</style>
<header class="offline-bar"><div>
<h1>Wings is offline</h1>
<button id="offline-reconnect" type="button">Reconnect</button>
</div></header>
<main>
<section id="saved-reading" aria-label="Saved conversations" hidden>
<div id="saved-index">
<h2 tabindex="-1">Saved conversations</h2>
<p class="offline-caption">Recent messages · Read-only</p>
<ul id="saved-topics"></ul>
<p id="saved-empty" hidden></p>
</div>
<div id="saved-chat" hidden>
<header class="saved-chat-heading">
<a href="#/topics" aria-label="Back to Topics" title="Back to Topics"><span aria-hidden="true">←</span></a>
<h2 tabindex="-1"></h2>
</header>
<p class="offline-caption">Recent messages · Read-only</p>
<div id="saved-transcript" role="region" aria-label="Recent messages" tabindex="0"></div>
</div>
</section>
<div id="offline-notes">
<p role="status"></p>
<textarea aria-label="New offline note" autocomplete="off" maxlength="16384" rows="8" hidden></textarea>
</div>
</main>
<script nonce="${nonce}">(${offlineEditor})();(${offlineReader})();</script></html>`,
    {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`
      }
    }
  );
}

self.addEventListener('fetch', event => {
  const {request} = event;
  if (request.method !== 'GET' || request.mode !== 'navigate') return;
  const url = new URL(request.url);
  if (
    url.origin !== self.location.origin ||
    url.search ||
    (url.pathname !== '/' && url.pathname !== '/index.html')
  )
    return;
  // No CacheStorage, no fallback on HTTP errors or redirects.
  event.respondWith(fetch(request).catch(offlinePage));
});

let previewEpoch = 0;
const pendingScheduled = new Map();
const incidentWorker = self.registration.scope === `${self.location.origin}/api/diagnostics/`;
const incidentTag = 'wings-diagnostics';

async function closePreviews() {
  for (const card of await self.registration.getNotifications())
    if (card.data?.preview) card.close();
}

self.addEventListener('message', event => {
  if (incidentWorker && event.data === 'clear-diagnostics') {
    event.waitUntil(self.registration.getNotifications({tag: incidentTag}).then(cards => {
      for (const card of cards) card.close();
    }));
    return;
  }
  if (event.data !== 'clear-previews') return;
  previewEpoch++;
  event.waitUntil(closePreviews());
});

const decode = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));

async function excerpt({topic, event, preview}) {
  const secret = decode(preview);
  const hash = await crypto.subtle.digest('SHA-256', secret);
  const response = await request({
    action: 'preview',
    topic,
    event,
    delivery: btoa(String.fromCharCode(...new Uint8Array(hash)))
  });
  if (!response.ok) return;
  const {ciphertext} = await response.json();
  if (!ciphertext) return;
  const bytes = decode(ciphertext);
  const key = await crypto.subtle.importKey('raw', secret, 'AES-GCM', false, [
    'decrypt'
  ]);
  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: bytes.subarray(0, 12),
      additionalData: new TextEncoder().encode(`${topic}:${event}`)
    },
    key,
    bytes.subarray(12)
  );
  return new TextDecoder('utf-8', {fatal: true}).decode(plaintext);
}

async function show(item, reply, test) {
  const tag = reply ? `${item.topic}:${item.event}` : `scheduled:${item.topic}`;
  const epoch = previewEpoch;
  let text;
  if (!test && typeof item.preview === 'string' && item.preview.length === 24) {
    const pending = excerpt(item).catch(() => null);
    if (!reply) pendingScheduled.set(tag, pending);
    text = await pending;
    // A later arrival may already have posted and removed its pending lookup.
    if (!reply && pendingScheduled.get(tag) !== pending) return;
  }
  if (!reply) pendingScheduled.delete(tag);
  const data = {topic: item.topic, event: item.event};
  if (text && epoch === previewEpoch) data.preview = true;
  await self.registration.showNotification('Wings', {
    body: data.preview
      ? text
      : test
        ? 'Test notification'
        : reply
          ? 'New message'
          : 'New scheduled result',
    icon: '/channels-icon-192.png',
    tag,
    data,
    actions:
      !test && Notification.maxActions > 0
        ? [{action: 'mark-read', title: 'Mark as read'}]
        : []
  });
  if (data.preview && epoch !== previewEpoch) await closePreviews();
}

self.addEventListener('push', event => {
  let item;
  try {
    item = event.data?.json();
  } catch {
    return;
  }
  if (incidentWorker) {
    if (item?.diagnostics === true && Object.keys(item).length === 1)
      event.waitUntil((async () => {
        const sub = await self.registration.pushManager.getSubscription();
        if (!sub) return;
        const authorized = await fetch('/api/diagnostics', {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          headers: {'Content-Type': 'application/json'},
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({
            action: 'delivery',
            subscription: {endpoint: sub.endpoint, keys: sub.toJSON().keys}
          })
        });
        if (authorized.status !== 204) return;
        await self.registration.showNotification('Wings', {
          body: 'A Wings failure needs attention. Open Diagnostics for details.',
          icon: '/channels-icon-192.png',
          tag: incidentTag,
          data: {diagnostics: true}
        });
      })().catch(() => {}));
    return;
  }
  if (typeof item?.topic !== 'string' || !topicId.test(item.topic)) return;
  const reply = typeof item.event === 'string' && replyId.test(item.event);
  if (
    !reply &&
    item.test !== true &&
    (typeof item.event !== 'string' || !eventId.test(item.event))
  )
    return;
  const test = item.test === true;
  const shown = show(item, reply, test);
  event.waitUntil(
    !test && 'setAppBadge' in navigator
      ? Promise.all([shown, updateBadge().catch(() => {})])
      : shown
  );
});

self.addEventListener('notificationclick', event => {
  if (incidentWorker && event.notification.data?.diagnostics === true && !event.action) {
    event.notification.close();
    event.waitUntil((async () => {
      const windows = await clients.matchAll({type: 'window', includeUncontrolled: true});
      const open = windows.find(window => {
        const current = new URL(window.url);
        return current.origin === self.location.origin && ['/', '/index.html'].includes(current.pathname);
      });
      if (open) {
        open.postMessage('open-diagnostics');
        return open.focus();
      }
      return clients.openWindow('/#/diagnostics');
    })());
    return;
  }
  const topic = event.notification.data?.topic;
  if (typeof topic !== 'string' || !topicId.test(topic)) return;
  const id = event.notification.data?.event;
  if (event.action === 'mark-read') {
    if (typeof id !== 'string' || !(eventId.test(id) || replyId.test(id)))
      return;
    event.waitUntil(
      (async () => {
        const response = await request({action: 'mark-read', topic, event: id});
        if (!response.ok) return;
        event.notification.close();
        if ('setAppBadge' in navigator) await updateBadge();
      })().catch(() => {})
    ); // Keep the card available to open if the read fails.
    return;
  }
  if (event.action) return;
  event.notification.close();
  const suffix = typeof id === 'string' && eventId.test(id) ? `/${id}` : '';
  const route =
    typeof id === 'string' && replyId.test(id)
      ? `/reply/${id.slice(6)}`
      : `/scheduled${suffix}`;
  const url = new URL(`/#/chat/${topic}${route}`, self.location.origin);
  event.waitUntil(
    (async () => {
      const windows = await clients.matchAll({
        type: 'window',
        includeUncontrolled: true
      });
      const open = windows.find(window => {
        const current = new URL(window.url);
        return current.origin === url.origin && current.pathname === '/';
      });
      if (open) {
        try {
          const destination =
            open.url === url.href ? open : await open.navigate(url.href);
          if (destination) return await destination.focus();
        } catch {} // An existing window may close while handling the click.
      }
      return clients.openWindow(url.href);
    })()
  );
});
