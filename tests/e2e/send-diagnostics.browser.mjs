import assert from 'node:assert/strict';
import {
  button,
  createTopic,
  draft,
  eventually,
  origin,
  run,
  status
} from './browser.mjs';

await run('send-diagnostics', async ({context, page, screenshot}) => {
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.addInitScript(() => {
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = callback =>
      raf(time => {
        if (window.fixtureFrameDelay)
          setTimeout(() => callback(time), window.fixtureFrameDelay);
        else callback(time);
      });
  });

  const panel = page.locator('#send-diagnostics');
  const summary = panel.locator(':scope > summary');
  const reply = page.getByRole('article', {name: 'Assistant', exact: true});
  const records = () =>
    page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const open = indexedDB.open('wings-send-diagnostics');
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      try {
        return await new Promise((resolve, reject) => {
          if (!db.objectStoreNames.contains('sends')) return resolve([]);
          const request = db.transaction('sends').objectStore('sends').getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      } finally {
        db.close();
      }
    });
  const latest = async condition => {
    let sample;
    await eventually(async () => {
      sample = (await records()).at(-1);
      return condition(sample);
    }, `Missing checkpoints: ${condition}`);
    return sample;
  };
  const settings = async () => {
    await page.goto(`${origin}/#/topics`);
    await button(page, 'App settings').click();
  };
  const send = async text => {
    await draft(page).fill(text);
    await button(page, 'Send').click();
  };
  const releaseOutput = async () => {
    const response = await fetch(
      `${process.env.CHANNELS_TEST_MODEL}/release-reply`,
      {method: 'POST'}
    );
    assert.equal(response.status, 204);
  };

  const writes = [];
  const wire = [];
  let initializeDelay = 0;
  let responseDelay = 0;
  let cancelInitialize = false;
  let holdTranscripts = false;
  let fakeProfile = false;
  let initialized = false;
  let socket;
  const transcripts = [];
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    socket = browser;
    const requests = new Map();
    browser.onMessage(raw => {
      const request = JSON.parse(raw);
      requests.set(request.id, request.method);
      if (request.method === 'prompt.submit') writes.push(request.params);
      if (request.method === 'topic.initialize' && cancelInitialize) {
        initialized = true;
        return;
      }
      stock.send(raw);
    });
    stock.onMessage(raw => {
      const frame = JSON.parse(raw);
      const method = requests.get(frame.id);
      requests.delete(frame.id);
      if (frame.params?.type) wire.push(frame.params);
      if (method === 'topic.initialize' && initializeDelay)
        setTimeout(() => browser.send(raw), initializeDelay);
      else if (method === 'prompt.submit' && responseDelay)
        setTimeout(() => browser.send(raw), responseDelay);
      else if (method === 'session.transcript' && holdTranscripts)
        transcripts.push(() => browser.send(raw));
      else if (method === 'runtime.describe' && fakeProfile) {
        frame.result.profile_id = '/synthetic-different-profile';
        browser.send(JSON.stringify(frame));
      } else browser.send(raw);
    });
  });

  await settings();
  await summary.click();
  await panel.getByText('No send timings yet.', {exact: false}).waitFor();
  await screenshot('empty');
  await button(page, 'Back').click();

  await createTopic(page, 'Send timing fixture');
  const firstTopic = page.url();
  initializeDelay = 420;
  responseDelay = 300;
  await send('Hold diagnostic reply: synthetic secret A');
  await page.getByRole('article', {name: 'Unconfirmed user message'}).waitFor();
  assert.equal(writes.length, 0, 'Outgoing bubble precedes dispatch');
  await latest(row => row?.response !== undefined);
  assert.equal(await reply.count(), 0, 'Acknowledgement is not reply text');
  await page.evaluate(() => (window.fixtureFrameDelay = 190));
  holdTranscripts = true;
  await new Promise(resolve => setTimeout(resolve, 430));
  await releaseOutput();
  await reply.waitFor();
  const delayed = await latest(
    row => row?.outcome === 'replied' && row.rendered !== undefined
  );
  assert.ok(delayed.optimistic < delayed.dispatch, JSON.stringify(delayed));
  assert.ok(delayed.dispatch >= 400, JSON.stringify(delayed));
  assert.ok(
    delayed.response - delayed.dispatch >= 270,
    JSON.stringify(delayed)
  );
  assert.ok(delayed.first - delayed.response >= 400, JSON.stringify(delayed));
  assert.ok(delayed.rendered - delayed.first >= 165, JSON.stringify(delayed));
  holdTranscripts = false;
  for (const forward of transcripts.splice(0)) forward();
  await page.evaluate(() => (window.fixtureFrameDelay = 0));
  await status(page, 'Ready');

  responseDelay = 1100;
  await send('Synthetic secret B');
  await eventually(
    () => reply.count().then(n => n === 2),
    'Reply showed before the RPC result'
  );
  const earlyWithoutResponse = await latest(
    row => row?.first !== undefined && row.first !== delayed.first
  );
  assert.equal(earlyWithoutResponse.response, undefined);
  const early = await latest(
    row => row?.response !== undefined && row.first < row.response
  );
  assert.ok(early.rendered < early.response, JSON.stringify(early));
  await status(page, 'Ready');

  // One local attempt continues on the same socket while another topic sends.
  initializeDelay = responseDelay = 0;
  await createTopic(page, 'Second synthetic topic');
  const secondTopic = page.url();
  await page.goto(firstTopic);
  await status(page, 'Ready');
  await send('Hold diagnostic reply: background secret');
  await latest(row => row?.response !== undefined && row.first === undefined);
  await page.goto(secondTopic);
  await status(page, 'Ready');
  await send('Synthetic secret C');
  await reply.waitFor();
  await latest(row => row?.outcome === 'replied' && row.rendered !== undefined);
  await releaseOutput();
  await eventually(
    async () => (await records()).at(-2)?.outcome === 'replied',
    'Background completion correlated'
  );
  const background = (await records()).at(-2);
  assert.ok(background.first > background.dispatch);
  assert.equal(background.rendered, undefined);
  assert.equal(
    await reply.count(),
    1,
    'The other topic’s identical reply did not render here'
  );
  await status(page, 'Ready');

  await createTopic(page, 'Unsent synthetic topic');
  cancelInitialize = true;
  await send('Synthetic never dispatched');
  await eventually(() => initialized, 'Local prep request held');
  cancelInitialize = false;
  await socket.close();
  const unsent = await latest(row => row?.outcome === 'not-sent');
  assert.equal(unsent.dispatch, undefined);
  assert.equal(unsent.first, undefined);
  await status(page, 'Ready');

  await page.goto(secondTopic);
  await status(page, 'Ready');
  await send('Hold diagnostic reply: reconnect secret');
  await latest(
    row => row?.response !== undefined && row.outcome === 'unconfirmed'
  );
  await socket.close();
  await releaseOutput();
  await eventually(
    () => reply.count().then(n => n === 2),
    'Reconnect shows the saved reply'
  );
  const partial = (await records()).at(-1);
  assert.equal(
    partial.first,
    undefined,
    'History catch-up is not a live timing sample'
  );
  assert.equal(partial.rendered, undefined);

  await status(page, 'Ready');
  await send('Directive-only timing fixture');
  const noOutput = await latest(row => row?.outcome === 'no-output');
  assert.equal(noOutput.first, undefined);
  assert.equal(noOutput.rendered, undefined);
  await status(page, 'Ready');

  await send('Hold diagnostic reply: stop secret');
  await latest(
    row => row?.response !== undefined && row.outcome === 'unconfirmed'
  );
  await button(page, 'Topic actions').click();
  await button(page, 'Stop').click();
  await status(page, 'Stopping…');
  await releaseOutput();
  const interrupted = await latest(row => row?.outcome === 'interrupted');
  assert.equal(interrupted.rendered, undefined);
  assert.deepEqual(
    writes.map(frame => frame.text),
    [
      'Hold diagnostic reply: synthetic secret A',
      'Synthetic secret B',
      'Hold diagnostic reply: background secret',
      'Synthetic secret C',
      'Hold diagnostic reply: reconnect secret',
      'Directive-only timing fixture',
      'Hold diagnostic reply: stop secret'
    ]
  );
  assert.ok(wire.some(frame => frame.type === 'message.start'));
  assert.equal(
    new Set(writes.map(frame => frame.submission_id)).size,
    writes.length
  );

  await settings();
  await page
    .getByRole('heading', {name: 'Scheduled jobs'})
    .evaluate(el => el.closest('section').scrollIntoView());
  await screenshot('after');
  await summary.click();
  await panel.getByText('8 of 100 sends saved on this device.').waitFor();
  const [partition, ...samples] = await records();
  assert.match(partition, /^[0-9a-f]{64}$/);
  for (const sample of samples) {
    assert.ok(
      Object.keys(sample).every(key =>
        [
          'optimistic',
          'dispatch',
          'response',
          'first',
          'rendered',
          'outcome'
        ].includes(key)
      )
    );
    assert.ok(
      Object.entries(sample).every(
        ([key, value]) =>
          key === 'outcome' || (Number.isFinite(value) && value >= 0)
      )
    );
  }
  assert.ok(
    !/secret|Fixture reply|Synthetic|http|local-/.test(JSON.stringify(samples))
  );
  const cell = panel.getByRole('row', {name: /Render reply/}).getByRole('cell');
  assert.equal(await cell.last().textContent(), '3');
  await panel.getByRole('heading', {name: 'Longest observed waits'}).waitFor();
  await panel
    .getByText(/Send 2 · Reply received/)
    .first()
    .click();
  await panel
    .getByText('Reply text arrived before the submit response.')
    .first()
    .waitFor();
  await summary.evaluate(el =>
    el.closest('section').scrollIntoView({block: 'start'})
  );
  await screenshot('overview');
  await panel
    .getByText('Reply text arrived before the submit response.')
    .first()
    .evaluate(el => el.scrollIntoView({block: 'center'}));
  await screenshot('breakdown');
  assert.equal(
    await panel.evaluate(el => el.scrollWidth <= el.clientWidth),
    true
  );
  if (process.argv[2] === 'phone') {
    const viewport = page.viewportSize();
    await page.setViewportSize({width: 320, height: 700});
    assert.equal(
      await panel.evaluate(el => el.scrollWidth <= el.clientWidth),
      true
    );
    await page.setViewportSize(viewport);
  }

  await page.reload();
  await settings();
  await summary.click();
  await panel.getByText('8 of 100 sends saved on this device.').waitFor();
  await button(page, 'Clear send timings').click();
  await button(page, 'Cancel').click();
  assert.deepEqual((await records()).slice(1), samples);
  await button(page, 'Clear send timings').click();
  await button(page, 'Clear timings').click();
  await panel.getByText('Send timings cleared.').waitFor();
  assert.deepEqual(await records(), [partition]);

  // Exercise the real store at capacity, without running a hundred model calls.
  const capacity = await page.evaluate(async () => {
    const {SendDiagnostics, summarize} = await import('/send-diagnostics.js');
    const a = new SendDiagnostics();
    const b = new SendDiagnostics();
    a.use('synthetic fixture account and profile');
    b.use('synthetic fixture account and profile');
    await Promise.all([a.read(), b.read()]);
    for (let i = 1; i <= 103; i++)
      (i % 2 ? a : b).start(`fixture-${i}`, 0).mark('dispatch', i);
    await new Promise(resolve => setTimeout(resolve, 100));
    const rows = await a.read();
    const phases = summarize(rows, null, 'dispatch');
    const late = b.start('late cross-tab attempt', 0);
    await b.read();
    await a.clear();
    late.mark('dispatch', 123);
    await new Promise(resolve => setTimeout(resolve, 50));
    return {
      values: rows.map(row => row.dispatch),
      phases,
      afterLate: await a.read()
    };
  });
  assert.deepEqual(
    capacity.values,
    Array.from({length: 100}, (_, i) => i + 4)
  );
  assert.deepEqual(capacity.phases, {count: 100, median: 53.5, p95: 98});
  assert.deepEqual(capacity.afterLate, []);

  await page.reload();
  await page.goto(secondTopic);
  await status(page, 'Ready');
  await send('Persist before identity change');
  await latest(row => row?.outcome === 'replied');
  await page.route('**/api/auth/me', async route => {
    const response = await route.fetch();
    const auth = await response.json();
    await route.fulfill({
      response,
      json: {...auth, user_id: 'synthetic-second-account'}
    });
  });
  await page.reload();
  await settings();
  await summary.click();
  await panel.getByText('No send timings yet.', {exact: false}).waitFor();
  assert.notEqual((await records())[0], partition);
  await button(page, 'Back').click();
  await page.goto(secondTopic);
  await status(page, 'Ready');
  await send('Persist before profile change');
  await latest(row => row?.outcome === 'replied');
  fakeProfile = true;
  await page.reload();
  await settings();
  await summary.click();
  await panel.getByText('No send timings yet.', {exact: false}).waitFor();
  assert.equal((await records()).length, 1);
  fakeProfile = false;

  const blocked = await context.newPage();
  await blocked.addInitScript(() => {
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (name, version) {
      if (name === 'wings-send-diagnostics')
        throw new DOMException('Disabled', 'SecurityError');
      return open.call(this, name, version);
    };
  });
  await blocked.goto(secondTopic);
  await status(blocked, 'Ready');
  await draft(blocked).fill('Storage-disabled send');
  await button(blocked, 'Send').click();
  await blocked
    .getByRole('article', {name: 'User', exact: true})
    .filter({hasText: 'Storage-disabled send'})
    .waitFor();
  await blocked.goto(`${origin}/#/topics`);
  await button(blocked, 'App settings').click();
  await blocked.getByText('View send timings').click();
  await blocked
    .getByText('Send timings are unavailable.', {exact: false})
    .waitFor();
  await blocked.close();

  await page.reload();
  await page.goto(secondTopic);
  await status(page, 'Ready');
  await send('Persist until sign-out');
  await latest(row => row?.outcome === 'replied');
  await settings();
  await button(page, 'Sign out').click();
  await page.waitForURL('**/login**');
  assert.deepEqual(await records(), []);
  return {
    delayed,
    early,
    background,
    unsent,
    partial,
    noOutput,
    interrupted,
    phases: capacity.phases
  };
});
