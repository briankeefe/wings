import assert from 'node:assert/strict';
import {join} from 'node:path';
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

await run('tool-labels', async ({context, page, screenshot}) => {
  let gate, holdSession;
  await context.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    const methods = new Map();
    browser.onMessage(raw => {
      const {id, method, params} = JSON.parse(raw);
      if (method === 'prompt.submit' && params.text === 'Find calendar events')
        gate = [];
      methods.set(id, {
        method,
        session: params?.session_id,
        cursor: params?.cursor
      });
      stock.send(raw);
    });
    stock.onMessage(raw => {
      const {id, result} = JSON.parse(raw);
      const request = methods.get(id);
      methods.delete(id);
      if (
        gate &&
        ['session.transcript', 'prompt.receipt'].includes(request?.method) &&
        (!holdSession || holdSession === request.session)
      )
        gate.push({
          ...request,
          rows: result?.rows?.length,
          forward: () => browser.send(raw)
        });
      else browser.send(raw);
    });
  });
  const release = () => {
    const held = gate;
    gate = undefined;
    holdSession = undefined;
    for (const {forward} of held) forward();
  };
  const privateDetails =
    /vision_analyze|mcp__|call_labels_|Private fixture (argument|output)/;
  const receipts = {};
  await createTopic(page, 'Tool labels');
  const live = page.locator('.tool-live');
  const comet = page.locator('#reply-comet');
  const traces = page.locator('details.tool-trace');
  const checkRows = async (trace, labels) => {
    assert.equal(await trace.getAttribute('open'), null);
    await trace.locator('summary').click();
    assert.deepEqual(
      (await trace.getByRole('listitem').allTextContents()).map(text =>
        text.trim()
      ),
      labels
    );
    const summary = trace.locator('summary');
    assert.equal(
      await summary
        .getByText(labels.length === 1 ? '1 call' : '4 calls', {exact: true})
        .isVisible(),
      true
    );
    assert.doesNotMatch(await summary.innerText(), /\bfailed\b/i);
  };
  const scenarios = [
    ['Check the image', 'Analyzing an image…', ['Analyze image'], 'vision'],
    [
      'Find calendar events',
      'Using Calendar find events…',
      ['Use tool', 'Calendar find events ×2', 'Calendar find events'],
      'custom'
    ]
  ];
  const releaseReply = async () =>
    assert.equal(
      (
        await fetch(`${process.env.CHANNELS_TEST_MODEL}/release-reply`, {
          method: 'POST'
        })
      ).status,
      204
    );
  for (const [prompt, label, labels, name] of scenarios) {
    await draft(page).fill(prompt);
    await button(page, 'Send').click();
    await status(page, label);
    assert.equal(await live.innerText(), label);
    assert.equal(await live.getAttribute('aria-hidden'), 'true');
    assert.equal(
      await page.getByRole('status').filter({hasText: label}).count(),
      1
    );
    assert.equal(await comet.isVisible(), true);
    await screenshot(`${name}-live`);
    if (name === 'custom')
      assert.ok(gate, 'Live tools render with verification gated');
    await releaseReply();
    let preview;
    if (name === 'custom') {
      await eventually(() => gate.length, 'Stock history or receipt is held');
      await live.waitFor({state: 'hidden'});
      preview = traces.last();
      if ((await preview.locator('.tool-count').textContent()) === '4 calls')
        await checkRows(preview, labels);
      receipts.liveSettlesBeforeHistory =
        (await preview.getAttribute('open')) !== null;
      await screenshot('custom-settled-held');
      release();
    }
    await status(page, 'Ready');
    if (!preview) await checkRows(traces.last(), labels);
    else {
      await eventually(
        () =>
          page
            .locator(
              '#thread article[data-role="assistant"]:not([data-provisional])'
            )
            .count()
            .then(count => count >= 2),
        'Both replies settled to stock history'
      );
      receipts.liveExpansionSurvives =
        (await traces.last().getAttribute('open')) !== null;
    }
    assert.equal(await live.count(), 0);
    assert.equal(await comet.isVisible(), false);
    assert.doesNotMatch(
      await page.locator('#thread').textContent(),
      privateDetails
    );
    await screenshot(`${name}-history`);
  }
  const bookmark = page.url();
  const topicId = bookmark.split('/').at(-1);
  const storage = async () =>
    (await recentHistoryRecords(page)).find(row => row.id === topicId);
  await eventually(
    async () =>
      (await storage())?.preview.some(
        row => row.text === 'Find calendar events'
      ),
    'Both tool turns persisted'
  );
  const saved = await storage();
  assert.doesNotMatch(JSON.stringify(saved), privateDetails);

  const labels = scenarios.at(-1)[2];
  const firstFrame = () => {
    const observer = new MutationObserver(() => {
      const reply = document.querySelector(
        '#thread > article:last-child[data-role="assistant"]'
      );
      if (!reply?.textContent.includes('Verified list item')) return;
      observer.disconnect();
      window.firstToolFrame =
        reply.previousElementSibling?.querySelector('.tool-count')
          ?.textContent ?? 'missing';
    });
    observer.observe(document, {subtree: true, childList: true});
  };
  const inspect = async (surface, thread, capture) => {
    const last = thread.locator('details.tool-trace').last();
    await thread.getByText('Verified list item').last().waitFor();
    await capture(`${surface}-held`);
    const count = await last.count();
    receipts[surface] = count
      ? await last.locator('.tool-count').innerText()
      : 'missing';
    if (!count) return;
    await checkRows(last, labels);
    assert.doesNotMatch(await thread.textContent(), privateDetails);
    await capture(`${surface}-expanded`);
    return last.elementHandle();
  };
  const checkHeld = async (tab, surface, capture) => {
    await eventually(
      () => gate.length,
      `Stock verification is held on ${surface}`
    );
    if (surface === 'warm') {
      const transcript = gate.find(
        frame => frame.method === 'session.transcript'
      );
      assert.ok(transcript?.cursor, 'Warm revalidation keeps the stock cursor');
      assert.equal(transcript.rows, 0, 'No unchanged rows reread');
    }
    const mounted = await inspect(surface, tab.locator('#thread'), capture);
    receipts[`${surface}FirstFrame`] = await tab.evaluate(
      () => window.firstToolFrame
    );
    release();
    await status(tab, 'Ready');
    assert.equal(
      await tab.locator('#thread details.tool-trace').count(),
      scenarios.length
    );
    if (mounted)
      assert.equal(
        await mounted.evaluate(element => element.isConnected && element.open),
        true
      );
  };
  const capture = tab => label =>
    tab.screenshot({
      path: join(
        process.env.CHANNELS_TEST_ARTIFACTS,
        `tool-labels-${process.argv[2]}-${label}.png`
      )
    });

  await page.goto(`${origin}/#/topics`);
  await page.locator('#app-gear').click();
  const offline = page.getByRole('switch', {
    name: 'Read recent conversations offline'
  });
  await offline.click();
  await eventually(
    () => offline.getAttribute('aria-checked').then(value => value === 'true'),
    'Offline reading enabled'
  );
  await page.locator('#app-back').click();
  await page.goto(`${origin}/#/topics`);
  await page.evaluate(firstFrame);
  holdSession = saved.target;
  gate = [];
  await page.getByRole('button', {name: /Tool labels/}).click();
  await checkHeld(page, 'warm', screenshot);

  await page.close();
  const restarted = await context.newPage();
  await restarted.addInitScript(firstFrame);
  holdSession = saved.target;
  gate = [];
  await restarted.goto(bookmark);
  await checkHeld(restarted, 'restart', capture(restarted));

  const root = new RegExp(`^${origin}/(?:index\\.html)?$`);
  await context.route(root, route =>
    route.request().serviceWorker()
      ? route.abort('internetdisconnected')
      : route.continue()
  );
  await context.setOffline(true);
  const cold = await context.newPage();
  assert.equal((await cold.goto(bookmark)).fromServiceWorker(), true);
  await cold.getByRole('heading', {name: 'Wings is offline'}).waitFor();
  await inspect('offline', cold.locator('#saved-transcript'), capture(cold));
  await cold.close();
  await context.setOffline(false);
  await context.unroute(root);
  await status(restarted, 'Ready');
  await button(restarted, 'Topic actions').click();
  await button(restarted, 'Topic settings').click();
  await button(restarted, 'Start fresh').click();
  await button(restarted, 'Confirm start fresh').click();
  await restarted.getByRole('separator', {name: 'Fresh context'}).waitFor();
  await status(restarted, 'Ready');
  await draft(restarted).fill('Find calendar events after fresh');
  await button(restarted, 'Send').click();
  await status(restarted, 'Using Calendar find events…');
  await releaseReply();
  await status(restarted, 'Ready');
  await draft(restarted).fill('Plain follow-up');
  await button(restarted, 'Send').click();
  await restarted.getByText('No tools this time.', {exact: true}).waitFor();
  await status(restarted, 'Ready');
  assert.equal(await restarted.locator('#thread .tool-live').count(), 0);
  assert.equal(
    await restarted.locator('#thread details.tool-trace').count(),
    3
  );

  const staged = await context.newPage();
  await staged.addInitScript(() => {
    indexedDB.open = () => {
      throw new DOMException('Fixture storage blocked', 'SecurityError');
    };
  });
  holdSession = saved.target;
  gate = [];
  await staged.goto(bookmark);
  await eventually(() => gate.length, 'Archived stock verification is held');
  const latest = staged.locator('#thread');
  await latest.getByText('No tools this time.', {exact: true}).waitFor();
  assert.equal(await latest.locator('details.tool-trace').count(), 1);
  assert.equal(await latest.locator('.tool-live').count(), 0);
  const active = latest.locator('details.tool-trace');
  await eventually(async () => {
    const displayed = await active.locator('li').allTextContents();
    return displayed.map(label => label.trim()).join('\n') === labels.join('\n');
  }, 'Active receipt labels arrive while the older transcript remains held');
  await checkRows(active, labels);
  const open = await active.elementHandle();
  await draft(staged).fill('Keep this draft during archive verification');
  const top = (await active.boundingBox()).y;
  release();
  await status(staged, 'Ready');
  assert.equal(await latest.locator('details.tool-trace').count(), 3);
  assert.equal(
    await open.evaluate(element => element.isConnected && element.open),
    true
  );
  const stagedShift = (await open.boundingBox()).y - top;
  assert.ok(
    Math.abs(stagedShift) <= 1,
    `Staged scroll shift: ${stagedShift}px`
  );
  assert.equal(
    await draft(staged).inputValue(),
    'Keep this draft during archive verification'
  );
  console.log(JSON.stringify(receipts));
  assert.deepEqual(receipts, {
    liveSettlesBeforeHistory: true,
    liveExpansionSurvives: true,
    warm: '4 calls',
    warmFirstFrame: '4 calls',
    restart: '4 calls',
    restartFirstFrame: '4 calls',
    offline: '4 calls'
  });
  return {...receipts, stagedShift};
});
