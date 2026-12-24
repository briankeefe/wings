import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync, renameSync, writeFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {
  button,
  createTopic,
  draft,
  eventually,
  run,
  status
} from './browser.mjs';

await run('unread-read-retry', async ({page, screenshot}) => {
  const fixture = process.env.CHANNELS_TEST_FIXTURE;
  const db = new DatabaseSync(`${fixture}/topics.sqlite`);
  const {id} = db.prepare('SELECT id FROM topics WHERE thread=8').get();
  const unread = db.prepare('SELECT seen FROM topic_unread_events WHERE topic=? AND legacy=1');
  const stage = ['topic_unread_events', 'scheduled_unread'].map(table =>
    db.prepare(`UPDATE ${table} SET event=?, stamp=?, seen=0, unread_count=3 WHERE topic=?${table === 'topic_unread_events' ? ' AND legacy=1' : ''}`)
  );
  const publish = event => {
    const stamp = Date.now() / 1000;
    db.exec('BEGIN');
    for (const update of stage) update.run(event, stamp, id);
    db.exec('COMMIT');
  };
  const row = name =>
    page.getByRole('button', {name: new RegExp(`^${name}\\b`)});
  const target = row('Fixture Matrix topic');
  const feed = page.locator('#feed');
  const open = async topic => {
    if (process.argv[2] === 'phone')
      await button(page, 'Back to Topics').click();
    await topic.click();
    await status(page, 'Ready');
  };
  const twoFrames = () =>
    page.evaluate(
      () =>
        new Promise(done =>
          requestAnimationFrame(() => requestAnimationFrame(done))
        )
    );

  const reads = [];
  let listed, capture;
  let listings = 0;
  let sockets = 0;
  await page.routeWebSocket('**/api/ws?*', browser => {
    sockets++;
    const server = browser.connectToServer();
    browser.onMessage(raw => {
      const {method, params, id: request} = JSON.parse(raw);
      if (method === 'topic.read') {
        assert.equal(params.session_id, id);
        reads.push(params.event);
        if (capture?.event === params.event) {
          capture.resolve((accept = false) => {
            if (accept) server.send(raw);
            else
              browser.send(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: request,
                  error: {code: -32000, message: 'Read refused'}
                })
              );
          });
          capture = undefined;
          return;
        }
      }
      server.send(raw);
    });
    server.onMessage(raw => {
      const topic = JSON.parse(raw).result?.topics?.find(
        topic => topic.session_id === id
      );
      if (topic) {
        listed = topic.unread;
        listings++;
      }
      browser.send(raw);
    });
  });
  const hold = event => {
    capture = {event, ...Promise.withResolvers()};
    let refuse;
    void capture.promise.then(release => {
      refuse = release;
    });
    return async () => {
      await eventually(() => Boolean(refuse), `Held exact read ${event}`);
      return refuse;
    };
  };
  const relisted = async () => {
    const previous = listings;
    await eventually(
      () => listings > previous,
      'Received the next normal topic listing'
    );
    await twoFrames();
  };
  const cleared = () =>
    eventually(
      () => !listed && unread.get(id).seen === 1,
      'The exact read cleared the stored and listed badge'
    );

  const latest = 'reply:230';
  assert.equal(
    db.prepare('SELECT unread_count FROM scheduled_unread WHERE topic=?').get(id).unread_count,
    3
  );
  await createTopic(page, 'Other topic');
  const initial = hold(latest);
  await open(target);
  await draft(page).fill('Unsent fixture draft');
  const refuse = await initial();
  assert.equal(await page.locator('#latest-unread').textContent(), '');
  assert.equal(
    unread.get(id).seen,
    0,
    'The local clear did not wait for commit'
  );
  await relisted();
  assert.deepEqual(reads, [latest], 'No duplicate pending read');
  refuse();
  await cleared();
  assert.deepEqual(reads, [latest, latest]);
  assert.equal(await draft(page).inputValue(), 'Unsent fixture draft');
  assert.equal(sockets, 1, 'The successful retry did not reconnect');

  const persistent = 'reply:228';
  const first = hold(persistent);
  publish(persistent);
  await page.locator('#thread [data-id="228"]').scrollIntoViewIfNeeded();
  const refuseFirst = await first();
  await twoFrames();
  const retry = hold(persistent);
  refuseFirst();
  (await retry())();
  await relisted();
  await relisted();
  assert.equal(listed, persistent);
  assert.equal(unread.get(id).seen, 0);
  assert.deepEqual(reads.splice(0), [latest, latest, persistent, persistent]);

  const hidden = 'reply:226';
  const waiting = hold(hidden);
  publish(hidden);
  await page.locator('#thread [data-id="226"]').scrollIntoViewIfNeeded();
  const refuseHidden = await waiting();
  await feed.evaluate(el => {
    el.scrollTop = 0;
  });
  await button(page, 'Search').click();
  await feed.waitFor({state: 'hidden'});
  refuseHidden();
  await relisted();
  assert.deepEqual(reads, [hidden], 'Search did not retry');
  await button(page, 'Back to chat').click();
  assert.ok(
    await page
      .locator('#thread [data-id="226"]')
      .evaluate(
        row =>
          row.getBoundingClientRect().top >=
          document.getElementById('feed').getBoundingClientRect().bottom
      )
  );
  await relisted();
  assert.deepEqual(reads, [hidden], 'An offscreen row did not retry');
  await open(row('Other topic'));
  await relisted();
  assert.deepEqual(reads, [hidden], 'Switching topics did not retry');

  const appendReply = () => Number(
    execFileSync(
      process.env.CHANNELS_CACHE_PYTHON,
      [
        '-B',
        fileURLToPath(new URL('./topic-cache.seed.py', import.meta.url)),
        process.env.CHANNELS_CACHE_SESSION,
        'append'
      ],
      {
        env: {
          ...process.env,
          HERMES_HOME: process.env.CHANNELS_CACHE_PROFILE,
          PYTHONPATH: process.env.CHANNELS_CACHE_HERMES
        }
      }
    )
  );
  const newRow = appendReply();
  assert.ok(newRow > 230);
  const replacement = `reply:${newRow}`;
  publish(replacement);
  await eventually(
    () => listed === replacement,
    'Listed the newer unread event'
  );
  await relisted();
  assert.equal(unread.get(id).seen, 0);
  assert.deepEqual(reads, [hidden], 'The unseen replacement stayed unread');
  await open(target);
  await page.getByText('New garden reply', {exact: true}).waitFor();
  await cleared();
  assert.deepEqual(reads, [hidden, replacement]);
  assert.equal(sockets, 1);

  // Keep a verified legacy read in flight while a separately tracked reply
  // becomes unread. Acknowledging the old batch must leave the new row alone.
  const anchor = 'reply:110';
  const legacy = hold(anchor);
  publish(anchor);
  await page.locator('#thread [data-id="110"]').scrollIntoViewIfNeeded();
  const acceptLegacy = await legacy();
  const fresh = `reply:${appendReply()}`;
  const indexPath = `${fixture}/matrix.json`;
  const index = JSON.parse(readFileSync(indexPath, 'utf8'));
  index.generated_at = Date.now() / 1000;
  index.replies = [[process.env.CHANNELS_CACHE_SESSION, fresh, index.generated_at]];
  writeFileSync(`${indexPath}.next`, JSON.stringify(index));
  renameSync(`${indexPath}.next`, indexPath);
  const count = n => page.locator('#latest-unread', {hasText: `${n} unread`})
    .waitFor({state: 'attached'});
  await count(1);
  assert.equal(
    unread.get(id).seen,
    0,
    'Only the pending legacy batch was hidden'
  );
  assert.equal(reads.includes(fresh), false);
  await screenshot('pending-legacy-with-new-unread');
  acceptLegacy(true);
  await count(1);
  assert.equal(unread.get(id).seen, 1);
  assert.equal(listed, fresh);
  assert.equal(reads.includes(fresh), false);
  await screenshot('after-exact-legacy-ack');
  await button(page, 'Jump to latest 1 unread').click();
  await cleared();
  assert.equal(reads.at(-1), fresh);
  db.close();
  return [
    'three-count registry upgraded and acknowledged without guessed predecessors',
    'local legacy clear and its eventual acknowledgement left a newer exact event unread',
    'same-socket exact retry',
    'one relist retry on persistent refusal',
    'no read in Search, offscreen, switched away, or before the replacement is revealed'
  ];
});
