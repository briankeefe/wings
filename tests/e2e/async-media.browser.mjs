import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {
  button,
  createTopic,
  draft,
  eventually,
  origin,
  recentHistoryRecords,
  run,
  status
} from './browser.mjs';

await run('async-media', async ({context, page, screenshot}) => {
  const matched = process.env.CHANNELS_MEDIA_MATCHED === '1';
  const model = process.env.CHANNELS_TEST_MODEL;
  const frames = [], requests = [], sockets = [];
  const observe = (target, frames, requests, sockets) => target.on('websocket', socket => {
    const calls = new Map();
    const wire = {closed: false};
    sockets.push(wire);
    socket.on('close', () => { wire.closed = true; });
    socket.on('framesent', ({payload}) => {
      const request = JSON.parse(payload);
      requests.push(request);
      calls.set(request.id, request);
    });
    socket.on('framereceived', ({payload}) => {
      const frame = JSON.parse(payload);
      frames.push({...frame, request: calls.get(frame.id)});
      calls.delete(frame.id);
    });
  });
  observe(page, frames, requests, sockets);
  const post = async (path, code = 204) => {
    const response = await context.request.post(`${model}/${path}`);
    assert.equal(response.status(), code, `${path}: ${await response.text()}`);
    return response;
  };
  const send = async text => {
    await draft(page).fill(text);
    await button(page, 'Send').click();
  };
  const assistant = page.getByRole('article', {name: 'Assistant', exact: true})
    .and(page.locator('article:not([data-provisional])'));
  const photo = name => assistant.getByRole('img', {name: `${name}.png`, exact: true});
  const file = name => assistant.getByRole('link', {name: `${name}.txt`, exact: true});
  const decoded = async name => {
    await photo(name).waitFor();
    await photo(name).evaluate(img => img.decode());
    assert.deepEqual(await photo(name).evaluate(img => [img.naturalWidth, img.naturalHeight]), [640, 240]);
    assert.equal(await photo(name).count(), 1);
    assert.equal(await file(name).count(), 1);
    assert.equal(await assistant.getByRole('img', {name: 'fixture.png', exact: true}).count(), 0, 'Scratch MEDIA did not become an attachment');
  };
  const download = async name => {
    const [receipt] = await Promise.all([page.waitForEvent('download'), file(name).click()]);
    assert.equal(receipt.suggestedFilename(), `${name}.txt`);
    assert.deepEqual(await readFile(await receipt.path()), Buffer.from('Synthetic notes\n'));
  };
  const begin = async (name, title) => {
    if (title) await createTopic(page, title);
    await send(`Start fixture media ${name}`);
    await post(`wait-media/${name}`);
    await assistant.filter({hasText: 'The background worker is running.'}).waitFor();
    await status(page, 'Ready');
    return requests.findLast(request => request.method === 'prompt.submit').params.session_id;
  };
  const receiptFor = admission => frames.findLast(({request, result}) =>
    request?.method === 'prompt.receipt' && request.params.admission_id === admission && result?.status === 'terminal');
  const projection = async sid => eventually(async () =>
    (await (await post('project', 200)).json()).find(row => row[0] === sid),
    'Real projector did not find the stock terminal async receipt', 20_000);
  const evidence = {};

  if (matched) {
    await createTopic(page, 'Background media');
    await send('Show ordinary fixture media');
    await assistant.filter({hasText: 'Ordinary media is ready.'}).waitFor();
    await status(page, 'Ready');
    const baselineURL = page.url();
    const legacy = await context.browser().newContext({storageState: await context.storageState()});
    const legacyTab = await legacy.newPage();
    const legacyFrames = [], legacySockets = [];
    observe(legacyTab, legacyFrames, [], legacySockets);
    await legacyTab.goto(baselineURL);
    await status(legacyTab, 'Ready');
    const prefix = await eventually(async () =>
      (await recentHistoryRecords(legacyTab)).flatMap(record => record.parts ?? []).find(part => part?.cursor),
      '#156 wrote an ordinary prefix cursor before the background turn');
    const legacySocket = legacySockets.at(-1);
    await legacyTab.goto('about:blank');
    await eventually(() => legacySocket.closed, 'Legacy cache tab missed the stock live completion');
    const sid = await begin('baseline');
    await post('release-media/baseline');
    await assistant.filter({hasText: 'Baseline media is ready.'}).waitFor();
    await status(page, 'Ready');
    const [, admission, user, final] = await projection(sid);
    assert.equal(await photo('baseline').count(), 0);
    assert.equal(await file('baseline').count(), 0);
    await screenshot('before');
    assert.equal((await context.request.get(`${model}/wings-release/candidate`)).status(), 204);
    await eventually(async () => {
      try {
        return (await context.request.get(`${origin}/api/auth/me`)).ok();
      } catch {
        return false; // The matched upgrade replaces the proxy process.
      }
    }, 'The candidate proxy is ready');
    const prior = frames.length;
    await page.reload();
    await status(page, 'Ready');
    const continuation = frame => frame.request?.method === 'session.transcript' &&
      frame.request.params.session_id === sid && frame.request.params.cursor &&
      frame.result?.reset === false && frame.result.rows.length === 0;
    const before = await eventually(() => frames.slice(prior).findLast(continuation),
      'Reloaded candidate read the terminal stock cursor before publication');
    assert.equal(before.result.channel_admissions, undefined);
    assert.equal(await photo('baseline').count(), 0);
    const beforePublication = requests.length;
    await post('publish', 200);
    const after = await eventually(() => frames.slice(prior).find(frame => continuation(frame) &&
      frame.request.params.cursor === before.request.params.cursor &&
      frame.result.channel_admissions?.some(hint => hint[1] === admission)),
      'Publication refreshed the unchanged stock cursor without input', 22_000);
    assert.equal(requests.slice(beforePublication).find(r => r.method === 'session.transcript' &&
      r.params.session_id === sid).params.cursor, before.request.params.cursor);
    assert.deepEqual(after.result.channel_admissions.find(hint => hint[1] === admission), [user, admission, final]);
    await decoded('baseline');
    assert.equal(page.url(), baselineURL);
    await screenshot('after');
    try {
      const start = legacyFrames.length;
      await legacyTab.goto(baselineURL);
      await legacyTab.getByRole('img', {name: 'baseline.png', exact: true}).evaluate(img => img.decode());
      const appended = legacyFrames.slice(start).find(frame => frame.request?.method === 'session.transcript' &&
        frame.request.params.cursor === prefix.cursor);
      assert.equal(appended?.result?.reset, false, 'Cold candidate reused the actual #156 prefix');
      assert.ok(appended.result.rows.some(row => row.row_id === final));
    } finally {
      await legacy.close();
    }
    evidence.upgrade = 'cold candidate used an actual #156 disk prefix; mounted candidate recovered media on its unchanged cursor after publication';
  }

  const liveSid = await begin('live', 'Live background media');
  const liveURL = page.url();
  const starting = frames.length, sent = requests.filter(r => r.method === 'prompt.submit').length;
  await post('release-media/live');
  await decoded('live');
  await download('live');
  assert.equal(page.url(), liveURL);
  assert.equal(requests.filter(r => r.method === 'prompt.submit').length, sent);
  const start = frames.slice(starting).map(frame => frame.params).find(event =>
    event?.type === 'message.start' && event.session_id === liveSid && event.payload?.display_kind === 'async_delegation_complete');
  assert.ok(start, 'Stock marked the producer turn on message.start');
  const pending = frames.slice(starting).flatMap(frame => frame.params?.payload?.pending ?? [])
    .find(entry => entry.admission_id === start.admission_id);
  assert.ok(Array.isArray(JSON.parse(pending.input_id)), 'Stock pending uses the producer JSON identity');
  const completed = frames.slice(starting).map(frame => frame.params).find(event =>
    event?.type === 'message.complete' && event.admission_id === start.admission_id);
  const exact = completed.payload.persisted_turn;
  assert.equal(exact.submission_id, pending.input_id, 'Stock echoes the JSON producer identity, not a human submission');
  assert.equal(exact.row_ids[0], exact.user_row_id);
  assert.equal(exact.row_ids.at(-1), exact.final_assistant_row_id);
  const liveReceipt = receiptFor(start.admission_id).result;
  assert.equal(liveReceipt.ref.session_id, liveSid);
  assert.equal(liveReceipt.result.persisted_turn.final_assistant_row_id, exact.final_assistant_row_id);
  assert.deepEqual(liveReceipt.result.channel_files.map(file => file.name), ['live.png', 'live.txt']);
  assert.equal(await page.locator(`#thread article[data-id="${exact.final_assistant_row_id}"]`).count(), 1);
  await screenshot('media-only');
  await post('publish', 200);

  await page.reload();
  await status(page, 'Ready');
  await decoded('live');
  const sock = sockets.at(-1);
  await context.setOffline(true);
  await status(page, 'Offline');
  await context.setOffline(false);
  await eventually(() => sockets.at(-1) !== sock, 'A replacement browser socket was established');
  await status(page, 'Ready');
  await decoded('live');
  await page.goto(`${origin}/#/topics`);
  await page.locator('#topic-rows button').filter({hasText: 'Live background media'}).click();
  await status(page, 'Ready');
  await decoded('live');

  const coldSid = await begin('cold', 'Missed background media');
  const coldRoot = requests.findLast(request => request.method === 'prompt.submit').params.topic_id;
  const coldURL = page.url();
  const closed = sockets.at(-1);
  await page.goto('about:blank');
  await eventually(() => closed.closed, 'Browser socket closed before releasing the child');
  await post('release-media/cold');
  const [, coldAdmission] = await projection(coldSid);
  const missAt = frames.length;
  await page.goto(coldURL);
  await status(page, 'Ready');
  await assistant.filter({hasText: 'Cold media is ready.'}).waitFor();
  assert.equal(await photo('cold').count(), 0, 'No receipt for a missed event before index publication');
  assert.ok(!frames.slice(missAt).some(frame => frame.params?.admission_id === coldAdmission && frame.params.type === 'message.complete'));
  await post('publish', 200);
  await decoded('cold');
  await download('cold');
  await screenshot('missed-live');

  await send('Show ordinary fixture media');
  await decoded('ordinary');
  await download('ordinary');
  const denied = await page.evaluate(async ({root, session_id, admission_id}) => {
    const {ticket} = await (await fetch('/api/auth/ws-ticket', {method: 'POST'})).json();
    const socket = new WebSocket('/api/ws?native_dial=browser', [
      'hermes-gateway-v1', `hermes-gateway-ticket.${ticket}`
    ]);
    try {
      await new Promise((resolve, reject) => {
        socket.onopen = resolve;
        socket.onerror = reject;
      });
      let id = 0;
      const call = (method, params) => new Promise(resolve => {
        socket.onmessage = ({data}) => {
          const frame = JSON.parse(data);
          if (frame.id === id) resolve(frame);
        };
        socket.send(JSON.stringify({jsonrpc: '2.0', id: ++id, method, params}));
      });
      const listed = await call('topic.list', {});
      if (!listed.result?.topics.length) throw new Error('No signed-in topic listing');
      const history = await call('topic.history', {session_id: root});
      if (history.result?.target !== session_id) throw new Error('Missing test topic license');
      return await call('prompt.receipt', {session_id, admission_id, include_result: true});
    } finally {
      socket.close();
    }
  }, {root: coldRoot, session_id: coldSid, admission_id: start.admission_id});
  assert.ok(denied.error);
  assert.equal(denied.error.data?.reason, 'not_found');
  assert.equal(denied.result, undefined, 'A different topic cannot resolve the real live admission');
  const url = new URL(await file('cold').getAttribute('href'), origin);
  const unsigned = new URL(url);
  unsigned.pathname = unsigned.pathname.replace(/\/outputs\/[^/]+\//, `/outputs/${'0'.repeat(64)}/`);
  assert.equal((await context.request.get(unsigned.href)).status(), 404);
  const anonymous = await context.browser().newContext();
  try {
    assert.equal((await anonymous.request.get(url.href)).status(), 401);
  } finally {
    await anonymous.close();
  }
  return {
    ...evidence,
    live: 'real delegated worker; stock display kind and JSON producer identity; exact row proof without a human submission; MEDIA-only decoded and downloaded before publication',
    persistence: 'page reload, replacement socket, topic close/reopen; missed completion recovered in mounted Chat after actual atomic projector publication',
    controls: 'single image and file per reply; byte-correct downloads; ordinary reply; scratch path stripped; wrong-session receipt, invalid signature, and signed-out download denied'
  };
});
