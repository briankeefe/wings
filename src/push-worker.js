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

async function updateBadge() {
  const response = await request({action: 'unread-count'});
  if (response.status === 401) return navigator.setAppBadge(0);
  if (!response.ok) return;
  const {unreadCount} = await response.json();
  if (Number.isSafeInteger(unreadCount) && unreadCount >= 0)
    await navigator.setAppBadge(unreadCount);
}

// Push delivery must not wait for every existing app tab to close after an update.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));

let previewEpoch = 0;
const pendingScheduled = new Map();

async function closePreviews() {
  for (const card of await self.registration.getNotifications())
    if (card.data?.preview) card.close();
}

self.addEventListener('message', event => {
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
  const topic = event.notification.data?.topic;
  if (typeof topic !== 'string' || !topicId.test(topic)) return;
  const id = event.notification.data?.event;
  if (event.action === 'mark-read') {
    if (typeof id !== 'string' || !(eventId.test(id) || replyId.test(id)))
      return;
    event.waitUntil(
      (async () => {
        const response = await request({action: 'mark-read', topic, event: id});
        if (response.ok) event.notification.close();
      })().catch(() => {})
    ); // Keep the card available to open if the read fails.
    return;
  }
  if (event.action) return;
  event.notification.close();
  const suffix = typeof id === 'string' && eventId.test(id) ? `/${id}` : '';
  const route =
    typeof id === 'string' && replyId.test(id) ? '' : `/scheduled${suffix}`;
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
