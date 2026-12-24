import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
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

await run('unread-read-retry', async ({page}) => {
  const fixture = process.env.CHANNELS_TEST_FIXTURE;
  const db = new DatabaseSync(`${fixture}/topics.sqlite`);
  const {id} = db.prepare('SELECT id FROM topics WHERE thread=8').get();
  const unread = db.prepare('SELECT seen FROM scheduled_unread WHERE topic=?');
  const stage = db.prepare(
    'UPDATE scheduled_unread SET event=?, stamp=?, seen=0, unread_count=2 WHERE topic=?'
  );
  const publish = event => stage.run(event, Date.now() / 1000, id);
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
          capture.resolve(() =>
            browser.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id: request,
                error: {code: -32000, message: 'Read refused'}
              })
            )
          );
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
  publish(latest);
  await createTopic(page, 'Other topic');
  const initial = hold(latest);
  await open(target);
  await draft(page).fill('Unsent fixture draft');
  const refuse = await initial();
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

  const newRow = Number(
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
  db.close();
  return [
    'same-socket exact retry',
    'one relist retry on persistent refusal',
    'no read in Search, offscreen, switched away, or before the replacement is revealed'
  ];
});
