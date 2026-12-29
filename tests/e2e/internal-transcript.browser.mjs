import assert from 'node:assert/strict';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {button, eventually, origin, run, status} from './browser.mjs';

await run('internal-transcript', async ({page, screenshot}) => {
  const fixture = process.env.CHANNELS_TEST_FIXTURE;
  const stock = new DatabaseSync(join(fixture, 'profile/state.db'), {
    readOnly: true
  });
  const transcript = stock.prepare('SELECT * FROM messages ORDER BY id');
  const original = transcript.all();
  const continued = new Set();
  let disconnect;
  let replays = 0;
  await page.routeWebSocket('**/api/ws?*', browser => {
    const server = browser.connectToServer();
    disconnect = () => browser.close();
    browser.onMessage(raw => {
      const frame = JSON.parse(raw);
      if (frame.method === 'session.events.since') replays++;
      if (frame.method !== 'session.transcript') return server.send(raw);
      // Use stock cursors and split each turn across pages.
      if (frame.params.cursor) continued.add(frame.params.cursor);
      server.send(
        JSON.stringify({...frame, params: {...frame.params, limit: 1}})
      );
    });
  });
  await page.goto(`${origin}/#/topics`);
  await page.getByRole('button', {name: /^Fixture Matrix topic\b/}).click();
  await status(page, 'Ready');
  assert.ok(continued.size >= original.length - 1);
  const feed = page.getByRole('region', {name: 'Message history'});
  const articles = feed.getByRole('article');
  const choices = [
    'A. Recheck the gauge',
    'B. Log the reading',
    'C. Open the shelter',
    'D. Wait for daylight'
  ].join('\n');
  const texts = await articles
    .locator(':scope > p, :scope > .reply-copy')
    .allTextContents();
  assert.deepEqual(
    texts.map(text => text.trim()),
    [
      '## Field **notes** for the lighthouse visit.',
      'The observation deck opens at noon.',
      'The lighthouse checklist is ready. The literal [SILENT] is documented below.',
      'Synthetic process packet: a human quoting the notification format.',
      '[SILENT]',
      'The lighthouse survey has resumed.',
      '[System note: Your previous turn was interrupted mid-run. Human quotation.]',
      'That is the recovery wording.',
      `Lighthouse weather\nToday: clear skies.\n\nWind: 8 mph\nVisibility: 10 miles\n\n${choices}\nCoastal forecast`
    ]
  );
  assert.deepEqual(
    await articles.evaluateAll(rows =>
      rows.map(row => row.getAttribute('aria-label'))
    ),
    [
      'User',
      'Assistant',
      'Assistant',
      'User',
      'Assistant',
      'Assistant',
      'User',
      'Assistant',
      'Scheduled result'
    ]
  );
  assert.equal(
    await articles
      .filter({hasText: 'The lighthouse survey has resumed.'})
      .locator('.message-actions')
      .count(),
    1,
    'Substantive recovery replies still support Copy and Reply'
  );
  const scheduled = feed.getByRole('article', {name: 'Scheduled result'});
  const persistedTime = original.at(-1).timestamp * 1000;
  const checkTime = async () => {
    const time = scheduled.locator('time');
    assert.equal(
      await time.getAttribute('datetime'),
      new Date(persistedTime).toISOString()
    );
    assert.equal(
      await time.textContent(),
      await page.evaluate(
        stamp =>
          new Date(stamp).toLocaleTimeString(undefined, {
            hour: 'numeric',
            minute: '2-digit'
          }),
        persistedTime
      )
    );
  };
  await checkTime();
  assert.equal(
    await scheduled.getByRole('heading').innerText(),
    'Lighthouse weather'
  );
  assert.equal(await scheduled.locator('strong').innerText(), 'Today:');
  assert.deepEqual(await scheduled.getByRole('listitem').allInnerTexts(), [
    'Wind: 8 mph',
    'Visibility: 10 miles'
  ]);
  assert.equal(
    await scheduled.getByText(/A\. Recheck the gauge/).innerText(),
    choices,
    'Lettered answers stay on separate visible lines without Markdown list syntax'
  );
  assert.equal(
    await scheduled
      .getByRole('link', {name: 'Coastal forecast'})
      .getAttribute('href'),
    'https://example.org/forecast'
  );
  assert.equal(await scheduled.locator('.message-actions').count(), 0);
  await screenshot('transcript');
  await button(page, 'Search').click();
  const query = page.getByRole('searchbox', {
    name: 'Search messages in this topic'
  });
  const search = async (text, expected) => {
    await query.fill(text);
    await query.press('Enter');
    await eventually(
      async () =>
        (await page.locator('#work-status').textContent()) === expected,
      `Search for ${text}: ${expected}`
    );
  };
  await search('private-beacon', '0 matches');
  await search('unattended completion', '0 matches');
  await search('Synthetic process packet', '1 match');
  await search('interrupted mid-run', '1 match');
  assert.equal(
    await page.getByRole('button', {name: /You.*Human quotation/}).count(),
    1
  );
  await search('Synthetic recovery input', '0 matches');
  await search('lighthouse survey has resumed', '1 match');
  await search('[SILENT]', '2 matches');
  await search('clear skies', '1 match');
  await page
    .getByRole('button', {name: /Scheduled result.*clear skies/})
    .click();
  await eventually(
    () =>
      feed
        .getByRole('article', {name: 'Scheduled result'})
        .evaluate(row => row === document.activeElement),
    'Search jump focuses the scheduled result'
  );
  await disconnect();
  await eventually(() => replays > 0, 'Reconnect requested stock event replay');
  await status(page, 'Ready');
  await checkTime();
  assert.deepEqual(
    await articles
      .locator(':scope > p, :scope > .reply-copy')
      .allTextContents(),
    texts
  );
  assert.deepEqual(transcript.all(), original, 'Hermes records remain intact');
  stock.close();
});
