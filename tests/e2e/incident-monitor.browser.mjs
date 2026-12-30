import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {button, createTopic, draft, eventually, origin, run, status} from './browser.mjs';

const directory = process.env.CHANNELS_TEST_FIXTURE;
const model = process.env.CHANNELS_TEST_MODEL;
const canary = 'disposable-private-canary';
const uuid = /^[0-9a-f-]{36}$/;
const fault = value => writeFile(join(directory, 'fault'), value);
const readRows = async file => {
  try {
    return (await readFile(join(directory, file), 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
};
const release = async (context, name) => {
  assert.equal((await context.request.get(`${model}/wings-release/${name}`)).status(), 204);
  await eventually(async () => {
    try { return (await context.request.get(`${origin}/`, {timeout: 1000})).ok(); }
    catch { return false; }
  }, `Release ${name} did not start`);
};

await run('incident-monitor', async ({context, page, screenshot}) => {
  await page.emulateMedia({reducedMotion: 'reduce'});
  let successfulListings = 0;
  page.on('websocket', socket => {
    const listings = new Set();
    socket.on('framesent', ({payload}) => {
      const frame = JSON.parse(payload);
      if (frame.method === 'topic.list') listings.add(frame.id);
    });
    socket.on('framereceived', ({payload}) => {
      const frame = JSON.parse(payload);
      if (listings.delete(frame.id) && frame.result) successfulListings++;
    });
  });
  const build = () => page.evaluate(() => performance.getEntriesByType('navigation')[0].serverTiming.find(s => s.name === 'wings')?.description);
  const request = (action, fields = {}, options = {}) => context.request.post(`${origin}/api/diagnostics`, {
    headers: {Origin: origin, ...options}, data: {action, build: clientBuild, ...fields}
  });
  const incidents = async (kind, count = 1, timeout = 15000) => eventually(async () => {
    const response = await request('snapshot');
    if (!response.ok()) return false;
    const snapshot = await response.json();
    const entries = snapshot.events.filter(event => event[2] === kind);
    return entries.length >= count && entries;
  }, `Expected ${count} ${kind} incidents`, timeout);
  const traced = (id, kind) => eventually(async () => {
    const result = await (await request('snapshot')).json();
    return result.events.find(row => row[2] === kind && row[4] === id);
  }, `Missing ${kind} for ${id}`);
  const closeSettings = async () => {
    await page.keyboard.press('Escape');
    await eventually(async () => !(await page.locator('#options').evaluate(el => el.open)), 'Settings did not close');
  };
  const probe = async () => {
    const checked = page.waitForResponse(response =>
      response.url().endsWith('/api/diagnostics') &&
      response.request().postDataJSON()?.action === 'check' && response.ok());
    await page.evaluate(() => dispatchEvent(new Event('online')));
    await checked;
  };
  const gear = page.locator('#app-gear');
  const attention = () => page.locator('#incidents-attention').textContent();
  const emitException = line => page.evaluate(({origin, canary, line}) => {
    window.dispatchEvent(new ErrorEvent('error', {
      filename: `${origin}/ui.js`, lineno: line, colno: 7, message: canary
    }));
  }, {origin, canary, line});
  const settings = async () => {
    if (!(await button(page, 'App settings').isVisible()))
      await page.goto(`${origin}/#/topics`);
    await button(page, 'App settings').click();
  };
  const showIncidents = async () => {
    if (!(await page.locator('#options').evaluate(el => el.open))) await settings();
    if (!(await page.locator('#incidents').evaluate(el => el.open))) await page.locator('#incidents > summary').click();
    await eventually(async () => {
      const message = await page.locator('#incidents-status').textContent();
      return message && !message.startsWith('Checking') && await button(page, 'Check again').isEnabled();
    }, 'Incident disclosure did not finish');
  };
  const position = async () => page.locator('#diagnostics-title').evaluate(el => el.closest('section').scrollIntoView({block: 'start'}));
  const boundary = async (method, previous = 0) => eventually(async () => {
    const rows = (await readRows('stock-boundary.jsonl')).filter(x => x.method === method);
    return rows.length > previous && rows.at(-1);
  }, `No request reached real stock: ${method}`);

  await createTopic(page, 'Monitoring fixture');
  const bookmark = page.url();
  await page.goto(`${origin}/#/topics`);
  await page.locator('#app[data-page="topics"]').waitFor();
  await gear.waitFor();
  await page.locator('#topics-title').focus();
  await screenshot('before-attention');
  await settings();
  assert.equal(await build(), undefined);
  assert.equal(await page.locator('#incidents').count(), 0);
  await position();
  await screenshot('before');

  await release(context, 'candidate');
  assert.equal(await page.locator('#incidents').count(), 0, 'Pre-instrumentation tab did not gain a detector');
  const coldWithOldTab = await context.newPage();
  await coldWithOldTab.goto(`${origin}/#/diagnostics`);
  await coldWithOldTab.getByRole('heading', {name: 'Diagnostics', level: 1}).waitFor();
  await coldWithOldTab.getByText(/No incidents recorded/).waitFor();
  assert.equal(await page.locator('#incidents').count(), 0);
  await coldWithOldTab.close();
  await page.addInitScript(() => {
    // This run substitutes both the browser notification permission and the transport.
    // Headless Chromium denies notifications on this loopback HTTP origin.
    Object.defineProperties(Notification, {
      permission: {get: () => 'granted'},
      requestPermission: {value: async () => 'granted'}
    });
  });
  await page.goto(bookmark);
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/push-worker.js');
    await navigator.serviceWorker.ready;
  });
  await page.reload();
  await status(page, 'Ready');
  assert.equal(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL), `${origin}/push-worker.js`);
  let clientBuild = await build();
  assert.match(clientBuild, /^[0-9a-f]{16}\.[0-9a-f]{32}$/);
  const initialBuild = clientBuild.split('.')[0];
  const first = await (await request('snapshot')).json();
  assert.equal(first.version, initialBuild);
  assert.deepEqual(first.events, []);

  const signedOut = await context.browser().newContext();
  assert.equal((await signedOut.request.post(`${origin}/api/diagnostics`, {
    headers: {Origin: origin}, data: {action: 'snapshot', build: clientBuild}
  })).status(), 401);
  await signedOut.close();
  assert.equal((await request('snapshot', {}, {Origin: 'https://other.invalid'})).status(), 403);
  assert.equal((await request('snapshot', {build: `${initialBuild}.${'0'.repeat(32)}`})).status(), 400);
  for (const event of [
    {kind: 'stock-http-error', operation: 'scheduled-jobs', trace: crypto.randomUUID()},
    {kind: 'js-exception', operation: 'script', message: canary},
    {kind: 'js-exception', operation: 'script', frames: [[`https://bad.invalid/ui.js?${canary}`, 1, 2]]},
    {kind: 'js-exception', operation: 'script', frames: [['ui.js', '11', 3]]}
  ]) assert.equal((await request('report', {lease: first.lease, events: [event]})).status(), 400);
  assert.equal((await request('report', {lease: '0'.repeat(64), events: [{kind: 'js-exception', operation: 'script'}]})).status(), 403);
  assert.equal((await request('report', {lease: first.lease, events: Array(8).fill({kind: 'js-exception', operation: 'script', message: canary.repeat(30)})})).status(), 413);

  // A real send through the proxy and stock. Neither its text nor the draft is diagnostic input.
  await draft(page).fill(`Healthy send ${canary}`);
  await button(page, 'Send').click();
  await eventually(() => page.locator('#thread article[data-role=assistant]').count(), 'No healthy stock model reply');
  await status(page, 'Ready');
  await showIncidents();
  assert.match(await page.locator('#incidents-status').textContent(), /No incidents recorded/);
  assert.equal(await page.locator('#send-diagnostics').count(), 1);
  await position();
  await screenshot('after-healthy');
  await context.setOffline(true);
  await eventually(() => page.evaluate(() => !navigator.onLine), 'Offline state not observed');
  const reconnected = page.waitForEvent('websocket', socket => socket.url().includes('/api/ws?'));
  await context.setOffline(false);
  await reconnected;
  await button(page, 'Check again').click();
  await eventually(async () => /No incidents recorded/.test(await page.locator('#incidents-status').textContent()),
    'Routine offline/reconnect produced an incident');
  await closeSettings();
  await page.goto(`${origin}/#/topics`);
  await page.locator('#app[data-page="topics"]').waitFor();
  await gear.waitFor();
  await page.locator('#topics-title').focus();
  const gearGeometry = await gear.boundingBox();
  await emitException(17);
  await eventually(async () => (await attention()) === 'Incidents need attention.',
    'A browser-only failure did not reach the normal settings gear');
  assert.deepEqual(await gear.boundingBox(), gearGeometry);
  assert.equal(await gear.getAttribute('aria-describedby'), 'incidents-attention');
  assert.equal(await gear.getAttribute('title'), 'App settings: Incidents need attention.');
  await screenshot('attention');
  await showIncidents();
  await eventually(async () => (await attention()) === '', 'Viewed alert did not clear');
  await probe();
  assert.equal(await attention(), '');
  assert.deepEqual(await readRows('push-sink.jsonl'), []);

  const legacyRequest = data => context.request.post(`${origin}/api/notifications`, {headers: {Origin: origin}, data});
  const subscription = kind => ({endpoint: `https://fcm.googleapis.com/fcm/send/${kind}`,
    keys: {auth: Buffer.alloc(16, 2).toString('base64url'), p256dh: first.pushKey}});
  const legacySub = subscription('existing-categories');
  for (const kind of ['scheduled', 'replies']) {
    assert.equal((await legacyRequest({action: 'set', kind, enabled: true, ...legacySub})).status(), 200);
  }
  assert.equal((await request('alerts', {subscription: legacySub, enabled: true})).status(), 400);
  const sub = subscription('private-diagnostics');
  await page.evaluate(data => {
    // Chromium may contact real push providers on subscribe. Use an inert subscription
    // only for the actual Diagnostics registration; the server transport is a local sink.
    let subscribed = false;
    const fake = {endpoint: data.endpoint, toJSON: () => data, unsubscribe: async () => {subscribed = false; return true;}};
    PushManager.prototype.getSubscription = async () => subscribed ? fake : null;
    PushManager.prototype.subscribe = async () => { subscribed = true; return fake; };
  }, sub);
  const push = page.getByRole('switch', {name: 'Private push alerts'});
  assert.equal(await push.getAttribute('aria-checked'), 'false');
  await push.click();
  await eventually(async () => (await push.getAttribute('aria-checked')) === 'true', 'Diagnostics push was not opted in');
  assert.ok((await page.evaluate(() => navigator.serviceWorker.getRegistrations().then(registrations => registrations.map(registration => registration.scope)))).includes(`${origin}/api/diagnostics/`));
  assert.equal((await context.request.post(`${origin}/api/diagnostics`, {
    headers: {Origin: origin}, data: {action: 'delivery', subscription: sub}
  })).status(), 204);

  // Scheduled jobs hits the real stock /api/cron/jobs boundary first. One 500 plus
  // a repeat produces one push, and the disclosure shows both layers for the same ID.
  const jobs = page.locator('#scheduled-jobs > summary');
  await fault('http-fail');
  await jobs.click();
  const firstHTTP = await boundary('scheduled-jobs');
  assert.equal(firstHTTP.status, 200);
  assert.match(firstHTTP.id, uuid);
  const response = await incidents('http-failed');
  assert.equal(response[0][4], firstHTTP.id);
  assert.equal((await incidents('stock-http-error'))[0][4], firstHTTP.id);
  await jobs.click();
  await jobs.click();
  const secondHTTP = await boundary('scheduled-jobs', 1);
  assert.notEqual(secondHTTP.id, firstHTTP.id);
  await incidents('stock-http-error', 2);
  await incidents('http-failed', 2);
  const sent = await eventually(async () => {
    const payload = await readRows('push-sink.jsonl');
    return payload.length && payload;
  }, 'No alert reached local push sink');
  assert.deepEqual(sent, [['private-diagnostics', {diagnostics: true}]]);
  await jobs.click();

  await fault('http-timeout');
  await jobs.click();
  const httpTimeout = await boundary('scheduled-jobs', 2);
  const timeout = await incidents('stock-timeout');
  assert.equal(timeout[0][4], httpTimeout.id);
  await jobs.click();
  await fault('http-invalid');
  await jobs.click();
  const proxyFailure = await boundary('scheduled-jobs', 3);
  assert.equal((await incidents('proxy-http-error'))[0][4], proxyFailure.id);
  await jobs.click();
  await fault('');

  // Run the real client deadline without holding stock. Delay only the response
  // after the real stock round trip, through a managed browser route.
  let releaseResponse;
  await page.route('**/api/scheduled-jobs', async routed => {
    const real = await routed.fetch();
    await new Promise(resolve => { releaseResponse = resolve; });
    await routed.fulfill({response: real}).catch(() => {});
  });
  await jobs.click();
  assert.equal((await incidents('http-timeout', 1, 19000))[0][3], 'scheduled-jobs');
  // A deliberate close aborts the request before its deadline.
  releaseResponse();
  await jobs.click();
  releaseResponse = undefined;
  await jobs.click();
  await eventually(() => releaseResponse, 'Canceled request did not reach stock');
  await jobs.click();
  releaseResponse();
  await page.unroute('**/api/scheduled-jobs');

  let beforeFault = successfulListings;
  await fault('rpc-timeout');
  const rpcRequest = await boundary('session.active_list');
  const rpc = await incidents('stock-timeout', 2, 36000);
  const rpcTrace = rpcRequest.id.split(':')[0];
  assert.match(rpcTrace, uuid);
  assert.ok(rpc.some(event => event[4] === rpcTrace && event[7] === 'session.active_list'));
  await fault('');
  const disconnected = await incidents('rpc-disconnected');
  assert.ok(disconnected.some(event => event[4] === rpcTrace));
  assert.ok((await incidents('socket-disconnected')).length);
  await eventually(() => successfulListings > beforeFault, 'Topic listing did not recover after RPC timeout');

  const priorRPC = (await readRows('stock-boundary.jsonl')).filter(x => x.method === 'session.active_list').length;
  beforeFault = successfulListings;
  await fault('rpc-disconnect');
  const brokenSocket = await boundary('session.active_list', priorRPC);
  await fault('');
  const dropped = await incidents('stock-disconnected');
  assert.equal(dropped[0][4], brokenSocket.id.split(':')[0]);
  await eventually(() => successfulListings > beforeFault, 'Topic listing did not recover after WebSocket disconnect');

  // Throw and reject on named Wings source locations without serializing any message/stack text.
  await page.evaluate(({origin, canary}) => {
    const thrower = () => { throw new Error(canary); };
    const fail = () => window.dispatchEvent(new ErrorEvent('error', {
      filename: `${origin}/ui.js`, lineno: 31, colno: 7,
      message: canary, error: new Error(`https://example.invalid/?message=${canary}`)
    }));
    setTimeout(thrower, 0);
    fail();
    fail();
    const error = new Error(canary);
    error.stack = `Error: ${canary}\n at secret(${origin}/ui.js:42:8)\n at bad(https://other.invalid/${canary}:9:7)`;
    void Promise.reject(error);
  }, {origin, canary});
  const js = await incidents('js-exception', 4);
  assert.equal(js.filter(event => event[6] === '[["ui.js",31,7]]').length, 2);
  assert.equal((await incidents('unhandled-rejection'))[0][6], '[["ui.js",42,8]]');
  await button(page, 'Check again').click();
  const group = page.locator('#incident-groups details').filter({hasText: 'Hermes HTTP error'}).first();
  await group.locator('summary').click();
  await group.locator('ol code').first().waitFor({state: 'visible'});
  assert.match(await group.textContent(), new RegExp(firstHTTP.id));
  assert.match(await group.textContent(), /Browser · HTTP request failed/);
  assert.match(await group.textContent(), /2 events/);
  await position();
  await screenshot('after');
  await group.evaluate(element => element.scrollIntoView({block: 'start'}));
  await screenshot('trace');
  assert.equal((await readRows('push-sink.jsonl')).length, 1, 'Failures inside cooldown sent extra push');
  assert.deepEqual(await (await legacyRequest({action: 'status', ...legacySub})).json(),
    {scheduled: true, replies: true, previews: false});
  await push.click();
  await eventually(async () => (await push.getAttribute('aria-checked')) === 'false', 'Diagnostics push did not turn off');
  assert.equal((await context.request.post(`${origin}/api/diagnostics`, {
    headers: {Origin: origin}, data: {action: 'delivery', subscription: sub}
  })).status(), 403);
  assert.equal((await incidents('http-timeout')).length, 1, 'Deliberate cancellation was reported as a timeout');
  const snapshot = await (await request('snapshot')).json();
  const contents = await readFile(join(directory, 'topics.sqlite.diagnostics'));
  for (const text of [canary, bookmark, new URL(bookmark).hash.slice(8), clientBuild, first.lease, sub.endpoint]) {
    assert.ok(!JSON.stringify(snapshot.events).includes(text), 'Snapshot leaked a privacy canary');
    assert.ok(!contents.includes(text), 'Ledger leaked a privacy canary');
  }

  await closeSettings();
  if (page.url() !== bookmark) await page.goto(bookmark);
  await draft(page).fill(`Unsent ${canary}`);
  const resume = () => page.evaluate(() => localStorage.getItem('channels.webapp.resume.v1'));
  const lastChat = await eventually(async () => {
    const value = await resume();
    return JSON.parse(value)?.id === new URL(bookmark).hash.slice(7) && value;
  }, 'The ordinary app did not save its chat resume state');
  await button(page, 'Topic actions').click();
  await button(page, 'Topic settings').click();
  const dialog = page.locator('#topic-settings');
  assert.equal(await dialog.isVisible(), true);
  const dedicated = await context.newPage();
  for (const route of ['/#/diagnostics', '/diagnostics']) {
    await dedicated.goto(origin + route);
    await dedicated.getByRole('heading', {name: 'Diagnostics', level: 1}).waitFor();
    await dedicated.locator('#incident-groups summary').first().waitFor();
    assert.equal(await dedicated.locator('#options, #topic-settings, #feed').count(), 0);
    if (route === '/diagnostics') {
      await dedicated.screenshot({path: join(process.env.CHANNELS_TEST_ARTIFACTS,
        `incident-monitor-${process.argv[2]}-dedicated.png`)});
    }
  }
  assert.equal(await dialog.isVisible(), true);
  assert.equal(await resume(), lastChat);
  await dedicated.getByRole('link', {name: 'Open Wings'}).click();
  await status(dedicated, 'Ready');
  assert.equal(dedicated.url(), bookmark);
  await dedicated.close();
  await page.locator('#topic-settings-back').click();
  await eventually(async () => !(await dialog.isVisible()), 'Original topic dialog did not close');
  assert.equal(await draft(page).inputValue(), `Unsent ${canary}`);
  const liveDocument = await page.evaluate(() => performance.timeOrigin);
  await release(context, 'update');
  if (!(await gear.isVisible())) await page.goto(`${origin}/#/topics`);
  await probe();
  await eventually(async () => (await attention()).includes('Wings update available.'),
    'Stale build did not reach the normal gear');
  await showIncidents();
  assert.match(await page.locator('#incidents-status').textContent(), /Wings now serves/);
  assert.ok(!(await attention()).includes('Wings update available.'));
  await probe();
  assert.ok(!(await attention()).includes('Wings update available.'), 'The same acknowledged update was announced again');
  const update = (await incidents('outdated'))[0];
  assert.equal(update[5], initialBuild);
  assert.notEqual(update[7], initialBuild);
  assert.equal(await page.evaluate(() => performance.timeOrigin), liveDocument);
  await position();
  await screenshot('stale');
  await closeSettings();
  if (page.url() !== bookmark) await page.goto(bookmark);
  assert.equal(await draft(page).inputValue(), `Unsent ${canary}`);
  await page.reload();
  await status(page, 'Ready');
  clientBuild = await build();
  assert.equal(clientBuild.split('.')[0], update[7]);
  assert.equal(await draft(page).inputValue(), `Unsent ${canary}`);
  await showIncidents();
  assert.match(await page.locator('#incidents-status').textContent(), /is current/);

  await closeSettings();
  if (page.url() !== bookmark) await page.goto(bookmark);
  await page.addInitScript(() => {
    Object.defineProperty(PerformanceNavigationTiming.prototype, 'serverTiming', {get: () => []});
  });
  await page.reload();
  await status(page, 'Ready');
  assert.equal(await build(), undefined);
  assert.equal(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL), `${origin}/push-worker.js`);
  await emitException(99);
  const unknownJS = await eventually(async () => {
    const response = await (await request('snapshot')).json();
    return response.events.find(row => row[2] === 'js-exception' && row[6] === '[[\"ui.js\",99,7]]');
  }, 'Controlled page without Server-Timing did not report its exception');
  assert.equal(unknownJS[5], null);
  await showIncidents();
  assert.match(await page.locator('#incidents-status').textContent(), /Client version unavailable/);
  const priorHTTP = (await readRows('stock-boundary.jsonl')).filter(x => x.method === 'scheduled-jobs').length;
  await fault('http-invalid');
  await jobs.click();
  const unknownHTTP = await boundary('scheduled-jobs', priorHTTP);
  assert.equal((await traced(unknownHTTP.id, 'http-failed'))[5], null);
  assert.equal((await traced(unknownHTTP.id, 'proxy-http-error'))[5], null);
  await jobs.click();
  const priorSocket = (await readRows('stock-boundary.jsonl')).filter(x => x.method === 'session.active_list').length;
  await fault('rpc-disconnect');
  const unknownRPC = await boundary('session.active_list', priorSocket);
  await fault('');
  assert.equal((await traced(unknownRPC.id.split(':')[0], 'rpc-disconnected'))[5], null);
  assert.equal((await traced(unknownRPC.id.split(':')[0], 'stock-disconnected'))[5], null);

  // Roll back app code only, leaving the real topic registry and sidecar intact.
  await release(context, 'baseline');
  await page.goto(bookmark);
  await page.reload();
  await status(page, 'Ready');
  assert.equal(await build(), undefined);
  assert.equal(await draft(page).inputValue(), `Unsent ${canary}`);
  assert.deepEqual(await (await legacyRequest({action: 'status', ...legacySub})).json(),
    {scheduled: true, replies: true, previews: false});

  await release(context, 'update');
  assert.equal((await context.request.get(`${model}/wings-other-account`)).status(), 204);
  await eventually(async () => (await request('snapshot')).status() === 401, 'Old stock account was not revoked');
  const other = await context.browser().newContext();
  try {
    assert.equal((await other.request.post(`${origin}/auth/password-login`, {
      headers: {Origin: origin},
      data: {provider: 'basic', username: 'other-fixture', password: process.env.CHANNELS_TEST_PASSWORD, next: '/'}
    })).status(), 200);
    const otherSnapshot = await other.request.post(`${origin}/api/diagnostics`, {
      headers: {Origin: origin}, data: {action: 'snapshot', build: clientBuild}
    });
    assert.equal(otherSnapshot.status(), 200);
    assert.deepEqual((await otherSnapshot.json()).events, []);
  } finally {
    await other.close();
  }
  return {stock: '8fc0374', firstBuild: initialBuild, servedUpdate: update[7],
    httpTrace: firstHTTP.id, rpcTrace, stockWireId: rpcRequest.id,
    alerts: [{scope: 'separate diagnostics registration', payload: sent[0][1]}],
    healthySend: true, healthyOfflineReconnect: true, draftPreserved: true,
    installedWorkerControlled: true, unknownBuildCollected: ['javascript', 'http', 'websocket'],
    dedicatedColdLink: 'Opened both paths without changing the original stock chat or dialog',
    privacy: 'snapshot and raw sidecar canaries absent; second verified stock account has no records'};
});
