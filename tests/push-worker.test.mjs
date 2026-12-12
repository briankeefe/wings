import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

const script = readFileSync(
  new URL('../src/push-worker.js', import.meta.url),
  'utf8'
);
const topic = `topic-${'a'.repeat(32)}`;
const reply = 'reply:42';
const scheduled = 'b'.repeat(32);

function worker({actions = 0, badges = false} = {}) {
  const handlers = {},
    shown = [],
    requests = [],
    opened = [],
    counts = [];
  let response = new Response('{}');
  runInNewContext(script, {
    AbortSignal,
    atob,
    btoa,
    crypto,
    TextEncoder,
    TextDecoder,
    URL,
    Notification: {maxActions: actions},
    navigator: badges ? {setAppBadge: async count => counts.push(count)} : {},
    fetch: async (path, options) => {
      requests.push({path, ...JSON.parse(options.body)});
      if (response instanceof Error) throw response;
      return response;
    },
    self: {
      location: {origin: 'https://channels.example'},
      addEventListener: (name, handler) => {
        handlers[name] = handler;
      },
      registration: {
        getNotifications: async () => shown,
        showNotification: async (title, options) =>
          shown.push({title, ...options})
      }
    },
    clients: {
      matchAll: async () => [],
      openWindow: async url => opened.push(url)
    }
  });
  async function dispatch(name, detail) {
    const work = [];
    handlers[name]?.({...detail, waitUntil: promise => work.push(promise)});
    await Promise.all(work);
  }
  return {
    shown,
    requests,
    opened,
    counts,
    dispatch,
    respond: value => {
      response = value;
    },
    push: data => dispatch('push', {data: {json: () => ({topic, ...data})}})
  };
}

test('Mark as read closes only on success, never opens, and does not replace tap or dismiss', async () => {
  const {shown, requests, opened, dispatch, push, respond} = worker({
    actions: 2
  });
  await push({event: reply});
  await push({event: scheduled});
  await push({test: true});
  assert.equal(shown[0].actions[0]?.title, 'Mark as read');
  assert.equal(shown[1].actions[0]?.action, 'mark-read');
  assert.equal(shown[2].actions.length, 0);
  let closed = 0;
  const notification = {data: shown[0].data, close: () => closed++};
  await dispatch('notificationclose', {notification});
  assert.equal(requests.length, 0);
  respond(new Response(null, {status: 401}));
  await dispatch('notificationclick', {action: 'mark-read', notification});
  respond(new TypeError('offline'));
  await dispatch('notificationclick', {action: 'mark-read', notification});
  assert.equal(closed, 0);
  assert.deepEqual(opened, []);
  respond(new Response('{}'));
  await dispatch('notificationclick', {action: 'mark-read', notification});
  assert.equal(closed, 1);
  assert.deepEqual(opened, []);
  assert.deepEqual(
    requests,
    Array(3).fill({
      path: '/api/notifications',
      action: 'mark-read',
      topic,
      event: reply
    })
  );
  await dispatch('notificationclick', {
    action: '',
    notification: {...notification, data: shown[1].data}
  });
  assert.deepEqual(opened, [
    `https://channels.example/#/chat/${topic}/scheduled/${scheduled}`
  ]);
  assert.equal(requests.length, 3);
});

test('badge uses server totals, clears at zero, and never prevents showing the alert', async () => {
  const {shown, requests, counts, dispatch, opened, push, respond} = worker({
    badges: true
  });
  respond(Response.json({unreadCount: 12}));
  await push({event: reply});
  await push({test: true});
  respond(new TypeError('offline'));
  await push({event: 'reply:43'});
  respond(Response.json({unreadCount: 0}));
  await push({event: scheduled});
  assert.deepEqual(counts, [12, 0]);
  assert.deepEqual(
    shown.map(alert => alert.title),
    Array(4).fill('Wings')
  );
  assert.deepEqual(
    shown.map(alert => alert.body),
    ['New message', 'Test notification', 'New message', 'New scheduled result']
  );
  assert.ok(shown.every(alert => alert.actions.length === 0));
  assert.deepEqual(
    requests,
    Array(3).fill({path: '/api/notifications', action: 'unread-count'})
  );
  await dispatch('notificationclick', {
    action: '',
    notification: {data: shown[0].data, close() {}}
  });
  assert.deepEqual(opened, [`https://channels.example/#/chat/${topic}`]);
});

test('only an authenticated excerpt for this delivery can replace the generic body', async () => {
  const {shown, requests, push, respond, dispatch} = worker();
  const secret = crypto.getRandomValues(new Uint8Array(16));
  const preview = Buffer.from(secret).toString('base64');
  const key = await crypto.subtle.importKey('raw', secret, 'AES-GCM', false, [
    'encrypt'
  ]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const text = 'Clouds clearing by noon.';
  const encrypted = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: new TextEncoder().encode(`${topic}:${scheduled}`)
    },
    key,
    new TextEncoder().encode(text)
  );
  const ciphertext = Buffer.concat([iv, Buffer.from(encrypted)]).toString(
    'base64'
  );
  respond(Response.json({ciphertext}));
  await push({event: scheduled, preview});
  assert.equal(shown[0].body, text);
  assert.equal(shown[0].data.event, scheduled);
  assert.equal(shown[0].tag, `scheduled:${topic}`);
  assert.equal(requests[0].action, 'preview');
  assert.ok(!JSON.stringify(requests).includes(preview));
  assert.ok(!JSON.stringify(shown[0].data).includes(text));
  respond(Response.json({ciphertext}));
  await push({event: reply, preview});
  respond(new Response(null, {status: 401}));
  await push({event: scheduled, preview});
  respond(new TypeError('offline'));
  await push({event: reply, preview});
  await push({test: true, preview});
  assert.equal(requests.length, 4);
  assert.deepEqual(
    shown.slice(1).map(n => n.body),
    ['New message', 'New scheduled result', 'New message', 'Test notification']
  );
  const closed = [];
  for (const n of shown) n.close = () => closed.push(n.tag);
  await dispatch('message', {data: 'clear-previews'});
  assert.deepEqual(closed, [`scheduled:${topic}`]);
});
