import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {readFile, rename, stat, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {button, createTopic, draft, eventually, origin, run, status} from './browser.mjs';

const directory = process.env.CHANNELS_TEST_FIXTURE;
const model = process.env.CHANNELS_TEST_MODEL;
const canary = 'disposable-private-canary';
const device = process.argv[2];
const artifacts = process.env.CHANNELS_TEST_ARTIFACTS;
const store = join(directory, 'topics.sqlite.diagnostics');
const registry = join(directory, 'topics.sqlite');
const query = (file, sql, ...bindings) => {
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    db.exec('PRAGMA busy_timeout=250');
    return db.prepare(sql).all(...bindings);
  } finally {
    db.close();
  }
};
const ledger = () => query(store, `SELECT stamp,source,kind,operation,trace,version,frames,step,status
  FROM incidents ORDER BY id DESC`).map(Object.values);
const owners = () => query(store, 'SELECT DISTINCT owner FROM incidents').map(row => row.owner);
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
  let clientBuild;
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
  const incidents = (kind, count = 1, timeout = 15000) => eventually(() => {
    const entries = ledger().filter(event => event[2] === kind);
    return entries.length >= count && entries;
  }, `Expected ${count} ${kind} incidents`, timeout);
  const traced = (id, kind) => eventually(() =>
    ledger().find(row => row[2] === kind && row[4] === id), `Missing ${kind} for ${id}`);
  const closeSettings = async () => {
    await page.keyboard.press('Escape');
    await eventually(async () => !(await page.locator('#options').evaluate(el => el.open)), 'Settings did not close');
  };
  const probe = async (tab = page) => {
    const checked = tab.waitForResponse(response =>
      response.url().endsWith('/api/diagnostics') &&
      response.request().postDataJSON()?.action === 'check' && response.ok());
    await tab.evaluate(() => dispatchEvent(new Event('online')));
    return (await checked).json();
  };
  const gear = page.locator('#app-gear');
  const assertQuiet = async () => {
    assert.equal(await gear.getAttribute('title'), 'App settings');
    assert.equal(await gear.getAttribute('aria-describedby'), null);
    assert.equal(await gear.getAttribute('data-diagnostics-attention'), null);
    assert.equal(await gear.evaluate(el => getComputedStyle(el, '::after').content), 'none');
    assert.equal(await page.locator('#incidents-attention, #incidents, #incident-push, #incident-page').count(), 0);
  };
  const emitException = (line, tab = page) => tab.evaluate(({origin, canary, line}) => {
    window.dispatchEvent(new ErrorEvent('error', {
      filename: `${origin}/ui.js`, lineno: line, colno: 7, message: canary
    }));
  }, {origin, canary, line});
  const settings = async () => {
    if (!(await button(page, 'App settings').isVisible()))
      await page.goto(`${origin}/#/topics`);
    await button(page, 'App settings').click();
  };
  const timings = page.locator('#send-diagnostics');
  const jobs = page.locator('#scheduled-jobs > summary');
  const haveTimings = async () => {
    await settings();
    await timings.locator('summary').click();
    await timings.getByText('1 of 100 sends saved on this device.').waitFor();
    await closeSettings();
  };
  const notifications = data => context.request.post(`${origin}/api/notifications`, {headers: {Origin: origin}, data});
  const captureSettings = async stage => {
    const section = page.locator('section[aria-labelledby="diagnostics-title"]');
    await section.scrollIntoViewIfNeeded();
    await screenshot(`${stage}-settings`);
    await section.screenshot({path: join(artifacts, `incident-monitor-${device}-${stage}-diagnostics.png`)});
  };
  const boundary = async (method, previous = 0) => eventually(async () => {
    const rows = (await readRows('stock-boundary.jsonl')).filter(x => x.method === method);
    return rows.length > previous && rows.at(-1);
  }, `No request reached real stock: ${method}`);

  await createTopic(page, 'Monitoring fixture');
  const bookmark = page.url();
  await page.goto(`${origin}/#/topics`);
  await page.locator('#app[data-page="topics"]').waitFor();
  await gear.waitFor();
  const gearBox = await gear.boundingBox();
  const legacy = await context.newPage();
  await legacy.goto(`${origin}/#/topics`);
  const before = clientBuild = await build();
  assert.match(before, /^[0-9a-f]{16}\.[0-9a-f]{32}$/);
  await emitException(17);
  await eventually(() => gear.getAttribute('data-diagnostics-attention').then(value => value !== null),
    'The unchanged base did not render its incident cue');
  await probe(legacy);
  await eventually(async () => (await legacy.locator('#incidents-attention').textContent()) === 'Incidents need attention.',
    'The old tab did not receive the baseline cue');
  const legacyDocument = await legacy.evaluate(() => performance.timeOrigin);
  const old = await (await request('snapshot')).json();
  assert.ok(old.events.some(row => row[2] === 'js-exception'));
  await page.mouse.move(8, 185);
  await screenshot('before-gear');
  await settings();
  await page.getByText('View incidents').waitFor();
  await captureSettings('before');
  await closeSettings();

  const subscription = kind => ({endpoint: `https://fcm.googleapis.com/fcm/send/${kind}`,
    keys: {auth: Buffer.alloc(16, 2).toString('base64url'), p256dh: old.pushKey}});
  const normal = subscription('existing-categories');
  const retired = subscription('private-diagnostics');
  for (const kind of ['scheduled', 'replies']) {
    assert.equal((await notifications({action: 'set', kind, enabled: true, ...normal})).status(), 200);
  }
  assert.equal((await request('alerts', {subscription: normal, enabled: true})).status(), 400);
  assert.equal((await request('alerts', {subscription: retired, enabled: true})).status(), 200);
  assert.equal((await request('delivery', {build: undefined, subscription: retired})).status(), 204);
  const normalState = {scheduled: true, replies: true, previews: false};
  const retiredEntry = () => query(registry, 'SELECT id, started FROM push_incident_devices');
  const retiredBefore = retiredEntry();
  assert.equal(retiredBefore.length, 1);

  await release(context, 'candidate');
  const neutral = await probe(legacy);
  assert.equal(neutral.version, before.split('.')[0]);
  assert.deepEqual(neutral.attention, [null, null]);
  await eventually(async () => (await legacy.locator('#incidents-attention').textContent()) === '',
    'Already-open tab kept server-generated attention');
  assert.equal(await legacy.locator('#app-gear').getAttribute('title'), 'App settings');
  await button(legacy, 'App settings').click();
  await legacy.getByText('View incidents', {exact: true}).click();
  await legacy.getByText('Couldn’t load incidents.', {exact: false}).waitFor();
  assert.equal(await legacy.locator('#incident-groups').textContent(), '');
  assert.equal(await legacy.evaluate(() => performance.timeOrigin), legacyDocument);
  await emitException(18, legacy);
  const legacyReport = await eventually(() =>
    ledger().find(row => row[6] === '[["ui.js",18,7]]'), 'Legacy tab could no longer report');
  assert.equal(legacyReport[5], before.split('.')[0]);
  assert.equal(await legacy.locator('#app-gear').getAttribute('data-diagnostics-attention'), null);
  await legacy.close();
  await page.reload();
  await gear.waitFor();
  clientBuild = await build();
  assert.match(clientBuild, /^[0-9a-f]{16}\.[0-9a-f]{32}$/);
  const initialBuild = clientBuild.split('.')[0];
  assert.notEqual(clientBuild, before);
  const first = await (await request('check')).json();
  assert.deepEqual(Object.keys(first).sort(), ['attention', 'lease', 'version']);
  assert.equal(first.version, initialBuild);
  await emitException(17);
  await eventually(() => ledger().some(row => row[5] === initialBuild && row[6] === '[["ui.js",17,7]]'),
    'Candidate browser exception not in local ledger');
  await assertQuiet();
  assert.deepEqual(await gear.boundingBox(), gearBox);
  await page.mouse.move(8, 185);
  await screenshot('after-gear');
  await settings();
  await captureSettings('after');
  await closeSettings();

  const signedOut = await context.browser().newContext();
  assert.equal((await signedOut.request.post(`${origin}/api/diagnostics`, {
    headers: {Origin: origin}, data: {action: 'check', build: clientBuild}
  })).status(), 401);
  await signedOut.close();
  assert.equal((await request('check', {}, {Origin: 'https://other.invalid'})).status(), 403);
  assert.equal((await request('check', {build: `${initialBuild}.${'0'.repeat(32)}`})).status(), 400);
  for (const [action, fields] of [
    ['snapshot'], ['view'], ['alerts', {subscription: retired, enabled: true}],
    ['delivery', {build: undefined, subscription: retired}]
  ]) {
    const response = await request(action, fields);
    assert.equal(response.status(), 410);
    assert.equal(await response.text(), '410: Gone');
  }
  assert.equal((await notifications({action: 'set', kind: 'replies', enabled: true, ...retired})).status(), 400);
  assert.deepEqual(await (await notifications({action: 'status', ...normal})).json(), normalState);
  for (const event of [
    {kind: 'stock-http-error', operation: 'scheduled-jobs', trace: crypto.randomUUID()},
    {kind: 'js-exception', operation: 'script', message: canary},
    {kind: 'js-exception', operation: 'script', frames: [[`https://bad.invalid/ui.js?${canary}`, 1, 2]]},
    {kind: 'js-exception', operation: 'script', frames: [['ui.js', '11', 3]]}
  ]) assert.equal((await request('report', {lease: first.lease, events: [event]})).status(), 400);
  assert.equal((await request('report', {lease: '0'.repeat(64), events: [{kind: 'js-exception', operation: 'script'}]})).status(), 403);
  assert.equal((await request('report', {lease: first.lease, events: Array(8).fill({kind: 'js-exception', operation: 'script', message: canary.repeat(30)})})).status(), 413);

  await page.goto(bookmark);
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/push-worker.js');
    await navigator.serviceWorker.ready;
  });
  await page.reload();
  await status(page, 'Ready');
  assert.equal(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL), `${origin}/push-worker.js`);
  const beforeHealthy = ledger().length;
  // A real send through the proxy and stock. Neither its text nor the draft is diagnostic input.
  await draft(page).fill(`Healthy send ${canary}`);
  await button(page, 'Send').click();
  await eventually(() => page.locator('#thread article[data-role=assistant]').count(), 'No healthy stock model reply');
  await status(page, 'Ready');
  await haveTimings();
  await page.goto(bookmark);
  await status(page, 'Ready');
  await context.setOffline(true);
  await eventually(() => page.evaluate(() => !navigator.onLine), 'Offline state not observed');
  const reconnected = page.waitForEvent('websocket', socket => socket.url().includes('/api/ws?'));
  await context.setOffline(false);
  await reconnected;
  await status(page, 'Ready');
  await probe();
  assert.equal(ledger().length, beforeHealthy, 'Healthy send or offline/reconnect produced an incident');
  await page.goto(`${origin}/#/topics`);
  await gear.waitFor();
  await assertQuiet();
  await settings();

  // Scheduled jobs hits real stock first. Actionable errors remain in Settings,
  // while correlated browser/Hermes receipts are only in the host ledger.
  await fault('http-fail');
  await jobs.click();
  await page.getByText('Could not load jobs.', {exact: false}).waitFor();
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
  await assertQuiet();
  assert.deepEqual(await readRows('push-sink.jsonl'), []);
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
  await eventually(() => ledger().some(row => row[2] === 'socket-disconnected' &&
    JSON.parse(row[6]).affected?.['topic.list']), 'Missing affected listing');
  assert.ok(!ledger().some(row => row[2] === 'rpc-disconnected' && row[4] === rpcTrace));
  await eventually(() => successfulListings > beforeFault, 'Topic listing did not recover after RPC timeout');

  const priorRPC = (await readRows('stock-boundary.jsonl')).filter(x => x.method === 'session.active_list').length;
  beforeFault = successfulListings;
  await fault('rpc-disconnect');
  const brokenSocket = await boundary('session.active_list', priorRPC);
  await traced(brokenSocket.id.split(':')[0], 'stock-disconnected');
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
  const js = await incidents('js-exception', 6);
  assert.equal(js.filter(event => event[6] === '[["ui.js",31,7]]').length, 2);
  assert.equal((await incidents('unhandled-rejection'))[0][6], '[["ui.js",42,8]]');
  await assertQuiet();
  assert.equal((await incidents('http-timeout')).length, 1, 'Deliberate cancellation was reported as a timeout');
  const contents = await readFile(store);
  for (const text of [canary, bookmark, new URL(bookmark).hash.slice(7), clientBuild, first.lease, retired.endpoint]) {
    assert.ok(!contents.includes(text), 'Ledger leaked a privacy canary');
  }
  assert.equal((await stat(store)).mode & 0o777, 0o600);
  const topic = new URL(bookmark).hash.slice(7);
  const [{segment}] = query(registry, 'SELECT segment FROM segments WHERE topic=? ORDER BY recent DESC LIMIT 1', topic);
  // Publish disposable event metadata, never a real external notification.
  const matrix = join(directory, 'matrix.json');
  const index = JSON.parse(await readFile(matrix, 'utf8'));
  const stamp = Date.now() / 1000;
  const scheduled = 'a'.repeat(32);
  const reply = 'reply:424242';
  await writeFile(`${matrix}.next`, JSON.stringify({
    ...index, generated_at: stamp, cron: [[segment, scheduled, stamp]], replies: [[segment, reply, stamp]]
  }));
  await rename(`${matrix}.next`, matrix);
  const sent = await eventually(async () => {
    const rows = await readRows('push-sink.jsonl');
    return rows.length >= 2 && rows;
  }, 'Ordinary reply and scheduled result did not reach the local push sink', 20000);
  assert.deepEqual(sent, [
    ['existing-categories', {topic, event: scheduled}],
    ['existing-categories', {topic, event: reply}]
  ]);
  assert.deepEqual(retiredEntry(), retiredBefore, 'Retired database rows were changed');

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
  assert.equal((await dedicated.goto(`${origin}/diagnostics`)).status(), 404);
  assert.doesNotMatch(await dedicated.locator('body').textContent(), /View incidents|Trace /);
  await dedicated.goto(`${origin}/#/diagnostics`);
  await dedicated.waitForURL(`${origin}/#/topics`);
  assert.equal(await dedicated.locator('#incidents, #incident-page').count(), 0);
  assert.equal(await dialog.isVisible(), true);
  assert.equal(await resume(), lastChat);
  await dedicated.goto(`${origin}/`);
  await status(dedicated, 'Ready');
  assert.equal(dedicated.url(), bookmark);
  await dedicated.close();
  await page.locator('#topic-settings-back').click();
  await eventually(async () => !(await dialog.isVisible()), 'Original topic dialog did not close');
  assert.equal(await draft(page).inputValue(), `Unsent ${canary}`);
  const liveDocument = await page.evaluate(() => performance.timeOrigin);
  // Suppress lease probes briefly: the normal connection's verified identity
  // request must record the served build change even in a continuously open tab.
  const noLeaseProbe = route => route.request().postDataJSON()?.action === 'check'
    ? route.abort() : route.continue();
  await page.route('**/api/diagnostics', noLeaseProbe);
  await release(context, 'update');
  if (!(await gear.isVisible())) await page.goto(`${origin}/#/topics`);
  await assertQuiet();
  const update = await eventually(() => ledger().find(row => row[2] === 'outdated' && row[5] === initialBuild),
    'No silent observation of the newer build');
  await page.unroute('**/api/diagnostics', noLeaseProbe);
  assert.equal(update[5], initialBuild);
  assert.notEqual(update[7], initialBuild);
  assert.equal(await page.evaluate(() => performance.timeOrigin), liveDocument);
  await screenshot('after-update-gear');
  await settings();
  await assertQuiet();
  await captureSettings('after-update');
  await closeSettings();
  if (page.url() !== bookmark) await page.goto(bookmark);
  assert.equal(await draft(page).inputValue(), `Unsent ${canary}`);
  await page.reload();
  await status(page, 'Ready');
  clientBuild = await build();
  assert.equal(clientBuild.split('.')[0], update[7]);
  assert.equal(await draft(page).inputValue(), `Unsent ${canary}`);
  await haveTimings();
  await page.goto(`${origin}/#/topics`);
  await gear.waitFor();
  await assertQuiet();
  await screenshot('after-refresh-gear');
  await settings();
  await assertQuiet();
  await captureSettings('after-refresh');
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
  const unknownJS = await eventually(() => ledger().find(row =>
    row[2] === 'js-exception' && row[6] === '[["ui.js",99,7]]'),
    'Controlled page without Server-Timing did not report its exception');
  assert.equal(unknownJS[5], null);
  await settings();
  await assertQuiet();
  const priorHTTP = (await readRows('stock-boundary.jsonl')).filter(x => x.method === 'scheduled-jobs').length;
  await fault('http-invalid');
  await jobs.click();
  const unknownHTTP = await boundary('scheduled-jobs', priorHTTP);
  assert.equal((await traced(unknownHTTP.id, 'http-failed'))[5], null);
  assert.equal((await traced(unknownHTTP.id, 'proxy-http-error'))[5], null);
  await jobs.click();
  const priorSocket = (await readRows('stock-boundary.jsonl')).filter(x => x.method === 'session.active_list').length;
  const priorDrops = ledger().filter(row => row[2] === 'socket-disconnected').length;
  await fault('rpc-disconnect');
  const unknownRPC = await boundary('session.active_list', priorSocket);
  const [drop] = await incidents('socket-disconnected', priorDrops + 1);
  assert.equal(drop[5], null);
  assert.ok(JSON.parse(drop[6]).affected['topic.list']);
  assert.equal((await traced(unknownRPC.id.split(':')[0], 'stock-disconnected'))[5], null);

  // Roll back the code only. Deploying again must not require resetting any state.
  await release(context, 'baseline');
  await page.goto(bookmark);
  await page.reload();
  await status(page, 'Ready');
  assert.equal(await draft(page).inputValue(), `Unsent ${canary}`);
  assert.equal((await request('snapshot', {build: before})).status(), 200);
  assert.deepEqual(retiredEntry(), retiredBefore);
  assert.deepEqual(await (await notifications({action: 'status', ...normal})).json(), normalState);

  await release(context, 'update');
  await page.goto(`${origin}/#/topics`);
  await page.reload();
  await gear.waitFor();
  await assertQuiet();
  await settings();
  await timings.locator('summary').click();
  await timings.getByText('1 of 100 sends saved on this device.').waitFor();
  await button(page, 'Clear send timings').click();
  await button(page, 'Clear timings').click();
  await timings.getByText('Send timings cleared.').waitFor();
  assert.equal(owners().length, 1);
  await button(page, 'Sign out').click();
  await page.waitForURL(url => url.pathname === '/login');
  assert.equal((await request('check')).status(), 401);
  assert.equal((await request('report', {lease: first.lease, events: [
    {kind: 'js-exception', operation: 'script'}
  ]})).status(), 401);

  assert.equal((await context.request.get(`${model}/wings-other-account`)).status(), 204);
  await eventually(async () => (await context.request.post(`${origin}/auth/password-login`, {
    headers: {Origin: origin},
    data: {provider: 'basic', username: 'other-fixture', password: process.env.CHANNELS_TEST_PASSWORD, next: '/'}
  })).status() === 200, 'Second fixture account could not sign in');
  const next = await (await request('check')).json();
  assert.notEqual(next.lease, first.lease);
  const event = {kind: 'js-exception', operation: 'script', frames: [['ui.js', 100, 7]]};
  assert.equal((await request('report', {lease: first.lease, events: [event]})).status(), 403);
  assert.equal((await request('report', {lease: next.lease, events: [event]})).status(), 200);
  await eventually(() => owners().length === 2, 'No private partition for the second stock account');
  assert.equal((await request('snapshot')).status(), 410);
  return {stock: '8fc0374', beforeBuild: before.split('.')[0], firstBuild: initialBuild, servedUpdate: update[7],
    httpTrace: firstHTTP.id, rpcTrace, stockWireId: rpcRequest.id,
    push: {ordinary: sent.map(([, item]) => item.event), private: 0, oldDeliveryStatus: 410},
    healthySend: true, healthyOfflineReconnect: true, draftPreserved: true, sendTimingsCleared: true,
    installedWorkerControlled: true, unknownBuildCollected: ['javascript', 'http', 'websocket'],
    retiredRoutes: {'/diagnostics': 404, '/#/diagnostics': 'Topics', 'snapshot/view': 410},
    privacy: 'raw sidecar canaries absent; old lease rejected across signed-out and second-account boundaries'};
}).finally(async () => {
  if (existsSync(store)) await writeFile(join(artifacts, `incident-monitor-${device}-local-ledger.json`),
    JSON.stringify(ledger(), null, 2) + '\n', {mode: 0o600});
  await writeFile(join(artifacts, `incident-monitor-${device}-stock-boundary.json`),
    JSON.stringify(await readRows('stock-boundary.jsonl'), null, 2) + '\n', {mode: 0o600});
});
