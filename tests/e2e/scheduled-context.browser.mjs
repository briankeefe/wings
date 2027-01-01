import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {rename, symlink} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {
  button,
  draft,
  eventually,
  origin,
  recentHistoryRecords,
  run,
  status
} from './browser.mjs';

await run('scheduled-context', async ({page, context, screenshot}) => {
  const [digest, words, ordinary, live, inbox] = JSON.parse(
    process.env.CHANNELS_SCHEDULED_TOPICS
  );
  const matched = process.env.CHANNELS_ACTIVE_ASSETS;
  const requests = [],
    displayed = new Map(),
    raw = new Map();
  let hold, release, clipCarrier;
  await page.routeWebSocket('**/api/ws?*', browser => {
    const server = browser.connectToServer();
    const pending = new Map();
    browser.onMessage(wire => {
      const req = JSON.parse(wire);
      pending.set(req.id, req);
      requests.push(req);
      if (req.method === 'session.resume' && req.params.session_id === hold) {
        hold = undefined;
        release = () => server.send(wire);
      } else if (req.method === 'session.transcript') {
        // Real stock cursors: force the carrier and its originals onto separate pages.
        server.send(
          JSON.stringify({...req, params: {...req.params, limit: 1}})
        );
      } else server.send(wire);
    });
    server.onMessage(wire => {
      const frame = JSON.parse(wire);
      const {id, result} = frame;
      const req = pending.get(id);
      pending.delete(id);
      if (req?.method === 'session.transcript' && result?.rows)
        for (const row of result.rows) displayed.set(row.row_id, row);
      if (req?.method === 'session.resume' && result?.messages)
        raw.set(result.session_id, result.messages);
      const clipped =
        clipCarrier && result?.rows?.find(row => row.text === clipCarrier);
      if (clipped) {
        clipped.text = 'Truncated fixture fragment';
        clipped.truncated = true;
        return browser.send(JSON.stringify(frame));
      }
      browser.send(wire);
    });
  });
  const path = topic => `${origin}/#/chat/${topic.root}`;
  const row = topic => page.locator(`[data-topic-id="${topic.root}"]`);
  const timeline = page.locator('#thread');
  const user = text =>
    timeline.locator('article[data-role="user"]').filter({hasText: text});
  const scheduled = timeline.getByRole('article', {name: 'Scheduled result'});
  const topicList = () => page.goto(`${origin}/#/topics`);
  const open = async topic => {
    await row(topic).click();
    await status(page, 'Ready');
  };
  const record = async topic =>
    (await recentHistoryRecords(page)).find(entry => entry.id === topic.root);
  const waitRecord = topic =>
    eventually(() => record(topic), `Saved ${topic.title}`);
  const model = process.env.CHANNELS_TEST_MODEL;
  const candidate = async (topic, count, pasted = 0, broken = false) => {
    assert.equal(await scheduled.count(), count);
    const source = raw.get(topic.target);
    const carrier = source.find(entry => entry._absorbed_message_uids?.length);
    assert.equal(carrier.content, topic.carrier);
    assert.equal(carrier._absorbed_message_uids.length, count);
    const first = source.find(
      entry => entry.archived && entry.message_uid === carrier.message_uid
    );
    assert.equal(first.display_kind, 'internal_notification');
    const last = source.find(
      entry => entry.message_uid === carrier._absorbed_message_uids.at(-1)
    );
    assert.equal(last.content, topic.typed);
    assert.ok(last.display_metadata.submission_id && last.message_id);
    assert.ok(
      displayed.has(carrier.row_id),
      'Stock itself still projects the carrier'
    );
    assert.equal(
      await timeline.locator(`[data-id="${carrier.row_id}"]`).count(),
      Number(broken)
    );
    const matching = await user(topic.typed).allTextContents();
    assert.equal(matching.length, 1 + pasted + Number(broken));
    return {
      carrier: carrier.row_id,
      typed: last.row_id,
      scheduled: first.row_id
    };
  };

  await topicList();
  await eventually(
    async () =>
      (await row(inbox).locator('.topic-preview').textContent()) ===
      inbox.typed,
    'Inbox chooses the standalone typed row even without a final reply'
  );
  assert.equal(
    requests.filter(req => req.method === 'session.resume').length,
    0
  );
  const warmed = await waitRecord(ordinary);
  assert.ok(
    warmed.preview.some(entry => entry.text === 'An ordinary forecast question')
  );
  const resumes = target =>
    requests.filter(
      req => req.method === 'session.resume' && req.params.session_id === target
    ).length;
  assert.equal(
    resumes(ordinary.target),
    0,
    'A cold single-line topic warms without resume'
  );
  hold = ordinary.target;
  await row(ordinary).click();
  await eventually(() => release, 'First ordinary foreground mount is held');
  await timeline
    .getByText('An ordinary forecast question', {exact: true})
    .waitFor();
  release();
  release = undefined;
  await status(page, 'Ready');
  assert.equal(resumes(ordinary.target), 1);
  await timeline.getByText('No rain until tomorrow.', {exact: true}).waitFor();
  await waitRecord(ordinary);
  await topicList();
  await open(digest);
  const initial = await candidate(digest, 3, 2, Boolean(matched));
  if (matched) {
    await waitRecord(digest);
    assert.ok(
      (await record(digest)).preview.some(entry => entry.id === initial.carrier)
    );
    await timeline
      .locator(`[data-id="${initial.scheduled}"]`)
      .scrollIntoViewIfNeeded();
    await screenshot('baseline');
    await symlink(
      process.env.CHANNELS_CURRENT_ASSETS,
      `${matched}.next`,
      'dir'
    );
    await rename(`${matched}.next`, matched);
    await page.addInitScript(id => {
      const selector = `#thread [data-id="${id}"]`;
      window.sawLegacyCarrier = false;
      new MutationObserver(records => {
        for (const {addedNodes} of records)
          for (const node of addedNodes)
            if (
              node.nodeType === 1 &&
              (node.matches(selector) || node.querySelector(selector))
            )
              window.sawLegacyCarrier = true;
      }).observe(document, {childList: true, subtree: true});
    }, initial.carrier);
    hold = digest.target;
    await page.reload();
    await eventually(
      () => release,
      'Candidate requested the authorized raw mount'
    );
    await page.waitForTimeout(200);
    assert.equal(
      await timeline.locator(`[data-id="${initial.carrier}"]`).count(),
      0,
      'Unversioned carrier preview is not painted while raw evidence is held'
    );
    release();
    release = undefined;
    await status(page, 'Ready');
    await candidate(digest, 3, 2);
    assert.equal(await page.evaluate(() => window.sawLegacyCarrier), false);
  }
  await timeline
    .locator(`[data-id="${initial.scheduled}"]`)
    .scrollIntoViewIfNeeded();
  await screenshot('repaired');
  assert.equal(
    await timeline
      .getByText('The tide marker 3 is ready.', {exact: true})
      .count(),
    1
  );
  assert.deepEqual(await timeline.locator('.tool-count').allTextContents(), [
    '1 call'
  ]);
  assert.equal(
    await user(digest.carrier).count(),
    2,
    'Intentional exact twins still show'
  );

  await button(page, 'Search').click();
  const search = page.getByRole('searchbox', {
    name: 'Search messages in this topic'
  });
  await search.fill(digest.typed);
  await search.press('Enter');
  await eventually(
    async () =>
      (await page.locator('#work-status').textContent()) === '3 matches',
    'Chat Search includes the question and the two pastes, not the carrier'
  );
  await page.goto(`${path(digest)}/scheduled/${digest.cron[0]}`);
  await status(page, 'Ready');
  assert.equal(
    await timeline
      .locator(`[data-id="${initial.scheduled}"]`)
      .evaluate(element => {
        const rect = element.getBoundingClientRect();
        const feed = document.querySelector('#feed').getBoundingClientRect();
        return rect.top >= feed.top && rect.top < feed.bottom;
      }),
    true,
    'Exact scheduled deep link targets the original'
  );
  assert.ok(
    requests.some(
      req => req.method === 'topic.read' && req.params.event === digest.cron[0]
    )
  );
  await topicList();
  await button(page, 'Search topics').click();
  await page
    .getByRole('searchbox', {name: 'Search topics by name or recent message'})
    .fill(digest.typed);
  await eventually(
    async () => (await page.locator('#recent-results button').count()) === 3,
    'Topics Search cannot rediscover the carrier'
  );
  await page.locator('#topic-filter-toggle').click();

  if (matched) {
    hold = ordinary.target;
    await page.goto(path(ordinary));
    await eventually(
      () => release,
      'Ordinary old cache is validating in the foreground'
    );
    await timeline
      .getByText('An ordinary forecast question', {exact: true})
      .waitFor();
    release();
    release = undefined;
    await status(page, 'Ready');
  }
  await topicList();
  await open(words);
  const single = await candidate(words, 1);
  const missing = await context.newPage();
  let rawReads = 0,
    settled;
  try {
    await missing.routeWebSocket('**/api/ws?*', browser => {
      const server = browser.connectToServer();
      server.onMessage(wire => {
        const frame = JSON.parse(wire);
        if (
          frame.result?.session_id === words.target &&
          frame.result.messages
        ) {
          rawReads++;
          frame.result.messages = frame.result.messages.filter(
            row => row.row_id !== single.carrier
          );
          frame.result.messages[0].archived_truncated = true;
        } else {
          settled =
            frame.result?.rows?.find(row =>
              row.text?.includes('Verified list item')
            )?.row_id ?? settled;
          return browser.send(wire);
        }
        browser.send(JSON.stringify(frame));
      });
    });
    await missing.goto(path(words));
    await status(missing, 'Ready');
    await missing.locator(`#thread [data-id="${single.carrier}"]`).waitFor();
    assert.equal(rawReads, 2, 'Initial mount and one evidence lookup');
    await draft(missing).fill('An ordinary follow-up');
    await button(missing, 'Send').click();
    await eventually(() => settled, 'A new reply has reached stock history');
    await missing.locator(`#thread [data-id="${settled}"]`).waitFor();
    await status(missing, 'Ready');
    assert.equal(
      rawReads,
      2,
      'Later refresh does not resume again for the same unavailable row'
    );
    assert.equal(
      await missing.locator(`#thread [data-id="${single.carrier}"]`).count(),
      1
    );
  } finally {
    await missing.close();
  }
  await topicList();
  await open(digest);
  await candidate(digest, 3, 2);

  await topicList();
  await open(live);
  await timeline.getByText('No pending result yet.', {exact: true}).waitFor();
  const env = {
    ...process.env,
    HOME: process.env.CHANNELS_TEST_FIXTURE,
    HERMES_HOME: process.env.CHANNELS_CACHE_PROFILE
  };
  const arrival = JSON.parse(
    execFileSync(
      process.env.CHANNELS_CACHE_PYTHON,
      [
        '-B',
        fileURLToPath(new URL('./scheduled-context.seed.py', import.meta.url)),
        'arrival'
      ],
      {cwd: process.env.CHANNELS_CACHE_HERMES, env}
    ).toString()
  );
  clipCarrier = arrival.carrier;
  hold = live.target;
  await draft(page).fill('Continue watching the tide.');
  await button(page, 'Send').click();
  await eventually(
    () => release,
    'A new persisted carrier asks the already-mounted session for fresh evidence'
  );
  assert.equal(
    await user('Truncated fixture fragment').count(),
    0,
    'No provisional carrier before evidence'
  );
  release();
  release = undefined;
  await status(page, 'Ready');
  await candidate(arrival, 2);
  await timeline
    .getByText('Continue watching the tide.', {exact: true})
    .waitFor();
  const modelInput = await (
    await context.request.get(`${model}/model-requests`)
  ).json();
  assert.ok(
    modelInput.some(request =>
      request.some(
        message =>
          message.role === 'user' &&
          typeof message.content === 'string' &&
          message.content.includes(arrival.carrier)
      )
    ),
    'Wings did not strip the scheduled carrier from the model context'
  );
  return {
    before: matched ? initial : undefined,
    after: {
      cron: 3,
      singleCron: 1,
      exactPastes: 2,
      paged: true,
      chatSearch: 3,
      topicsSearch: 3,
      warm: true,
      legacySingleLine: Boolean(matched),
      coldLegacyWarmWithoutResume: true,
      unavailableRowResumes: rawReads,
      missingProofVisible: true,
      inbox: inbox.typed,
      scheduledJump: initial.scheduled,
      newCarrier: true,
      tools: 1,
      modelContextUnchanged: true
    }
  };
});
