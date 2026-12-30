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

function worker({actions = 0, badges = false, scope = '/', windows = []} = {}) {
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
    Response,
    Notification: {maxActions: actions},
    navigator: badges ? {setAppBadge: async count => counts.push(count)} : {},
    fetch: async (path, options) => {
      if (!options) {
        requests.push(path);
        if (response instanceof Error) throw response;
        return response;
      }
      const body = {path, ...JSON.parse(options.body)};
      requests.push(body);
      if (typeof response === 'function') return response(body);
      if (response instanceof Error) throw response;
      return response;
    },
    self: {
      location: {origin: 'https://channels.example'},
      addEventListener: (name, handler) => {
        handlers[name] = handler;
      },
      registration: {
        scope: `https://channels.example${scope}`,
        pushManager: {
          getSubscription: async () => ({
            endpoint: 'https://fcm.googleapis.com/fcm/send/diagnostics',
            toJSON: () => ({keys: {auth: 'local-auth', p256dh: 'local-key'}})
          })
        },
        getNotifications: async () => shown,
        showNotification: async (title, options) =>
          shown.push({title, ...options})
      }
    },
    clients: {
      matchAll: async () => windows,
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

test('only the separate diagnostics worker checks opt-in and posts a content-free card', async () => {
  const events = [];
  const tab = {
    url: 'https://channels.example/#/chat/unsent-draft',
    postMessage: data => events.push(data),
    focus: async () => events.push('focus')
  };
  const main = worker({actions: 2, badges: true});
  const diagnostics = worker({scope: '/api/diagnostics/', windows: [tab], badges: true});
  const alert = {data: {json: () => ({diagnostics: true})}};
  await main.dispatch('push', alert);
  assert.equal(main.shown.length, 0);
  await diagnostics.push({event: reply});
  assert.equal(diagnostics.shown.length, 0);
  assert.deepEqual(diagnostics.requests, []);
  diagnostics.respond(new Response(null, {status: 403}));
  await diagnostics.dispatch('push', alert);
  assert.equal(diagnostics.shown.length, 0);
  diagnostics.respond(new Response(null, {status: 204}));
  await diagnostics.dispatch('push', alert);
  const [card] = diagnostics.shown;
  assert.match(card.body, /Open Diagnostics/);
  assert.equal(card.tag, 'wings-diagnostics');
  assert.equal(card.data.diagnostics, true);
  assert.equal(card.actions, undefined);
  assert.deepEqual(diagnostics.counts, []);
  assert.ok(diagnostics.requests.every(request => request.path === '/api/diagnostics' && request.action === 'delivery'));
  await diagnostics.dispatch('notificationclick', {notification: {...card, close: () => events.push('close')}});
  assert.deepEqual(events, ['close', 'open-diagnostics', 'focus']);
  assert.deepEqual(diagnostics.opened, []);
});

test('only failed app navigations get a no-store, network-isolated blank editor', async () => {
  const {dispatch, respond, requests} = worker();
  const origin = 'https://channels.example';
  const navigate = async (path, overrides = {}) => {
    let response;
    await dispatch('fetch', {
      request: {
        url: new URL(path, origin).href,
        method: 'GET',
        mode: 'navigate',
        ...overrides
      },
      respondWith: pending => {
        response = pending;
      }
    });
    return response;
  };
  for (const path of [
    '/login',
    '/api/auth/me',
    '/auth/callback?code=private',
    '/media/images/x.jpg',
    '/?next=private',
    'https://elsewhere.example/'
  ])
    assert.equal(await navigate(path), undefined);
  assert.equal(await navigate('/', {method: 'POST'}), undefined);
  assert.equal(await navigate('/', {mode: 'same-origin'}), undefined);
  assert.deepEqual(requests, []);
  for (const status of [200, 401, 403, 500]) {
    const fromServer = new Response('server', {status});
    respond(fromServer);
    assert.equal(await navigate('/'), fromServer);
  }
  respond(new TypeError('offline'));
  for (const path of ['/#/chat/private', '/index.html']) {
    const fallback = await navigate(path);
    assert.equal(fallback.headers.get('cache-control'), 'no-store');
    assert.match(
      fallback.headers.get('content-security-policy'),
      /default-src 'none'/
    );
    const html = await fallback.text();
    assert.match(html, /New offline note/);
    assert.doesNotMatch(html, /private|server/);
  }
});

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
  assert.deepEqual(opened, [`https://channels.example/#/chat/${topic}/reply/42`]);
});

test('a stale notification refreshes the real badge without hiding newer unread', async () => {
  const {dispatch, counts, respond, requests} = worker({badges: true});
  let closed = 0;
  const mark = event =>
    dispatch('notificationclick', {
      action: 'mark-read',
      notification: {data: {topic, event}, close: () => closed++}
    });
  for (const [event, unreadCount] of [[reply, 2], ['reply:43', 0]]) {
    respond(({action}) => Response.json(action === 'mark-read' ? {} : {unreadCount}));
    await mark(event);
  }
  respond(new Response(null, {status: 401}));
  await mark(scheduled);
  assert.deepEqual(counts, [2, 0]);
  assert.equal(closed, 2);
  assert.deepEqual(requests.map(({action}) => action), [
    'mark-read', 'unread-count', 'mark-read', 'unread-count', 'mark-read'
  ]);
});

async function seal(event, text) {
  const secret = crypto.getRandomValues(new Uint8Array(16));
  const preview = Buffer.from(secret).toString('base64');
  const key = await crypto.subtle.importKey('raw', secret, 'AES-GCM', false, [
    'encrypt'
  ]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: new TextEncoder().encode(`${topic}:${event}`)
    },
    key,
    new TextEncoder().encode(text)
  );
  const ciphertext = Buffer.concat([iv, Buffer.from(encrypted)]).toString(
    'base64'
  );
  return {preview, ciphertext};
}

test('only an authenticated excerpt for this delivery can replace the generic body', async () => {
  const {shown, requests, push, respond, dispatch} = worker();
  const text = 'Clouds clearing by noon.';
  const {preview, ciphertext} = await seal(scheduled, text);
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

test(
  'scheduled arrival order wins without delaying a newer card or merging replies',
  {timeout: 5000},
  async () => {
    const newer = 'c'.repeat(32);
    const old = await seal(scheduled, 'Older report.');
    const next = await seal(newer, 'Newer report.');
    for (const preview of [undefined, next.preview]) {
      const {shown, push, respond, requests, opened, dispatch} = worker({
        actions: 1
      });
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      respond(({event}) => {
        if (event === scheduled) {
          started.resolve();
          return release.promise;
        }
        return Response.json({ciphertext: next.ciphertext});
      });
      const slow = push({event: scheduled, preview: old.preview});
      await started.promise;
      await push({event: newer, preview});
      const otherTopic = `topic-${'d'.repeat(32)}`;
      await push({topic: otherTopic, event: 'e'.repeat(32)});
      await push({event: reply});
      await push({event: 'reply:43'});
      assert.equal(
        shown[0].body,
        preview ? 'Newer report.' : 'New scheduled result'
      );
      release.resolve(Response.json({ciphertext: old.ciphertext}));
      await slow;
      const tagged = shown.filter(n => n.tag === `scheduled:${topic}`);
      assert.equal(tagged.length, 1);
      assert.equal(tagged[0].data.event, newer);
      assert.deepEqual(
        shown.slice(1).map(n => n.tag),
        [`scheduled:${otherTopic}`, `${topic}:${reply}`, `${topic}:reply:43`]
      );
      const notification = {...tagged[0], close() {}};
      await dispatch('notificationclick', {notification, action: 'mark-read'});
      assert.equal(requests.at(-1).event, newer);
      await dispatch('notificationclick', {notification, action: ''});
      assert.deepEqual(opened, [
        `https://channels.example/#/chat/${topic}/scheduled/${newer}`
      ]);
    }
  }
);
