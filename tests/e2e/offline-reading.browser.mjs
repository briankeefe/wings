import assert from 'node:assert/strict';
import {join} from 'node:path';
import {
  button,
  draft,
  eventually,
  origin,
  recentHistoryRecords,
  run,
  status
} from './browser.mjs';

const topic = number => `topic-${number.toString(16).padStart(32, '0')}`;
const bookmark = number => `${origin}/#/chat/${topic(number)}`;
const readingKey = 'channels.webapp.offline-reading.v1';
const resumeKey = 'channels.webapp.resume.v1';
const noteText = 'Unassigned fixture note';
const editor = tab => tab.getByRole('textbox', {name: 'New offline note'});
const reading = tab => tab.locator('#saved-reading');
const title = (tab, number) =>
  tab.getByRole('heading', {name: `Fixture topic ${number}`, exact: true});

await run('offline-reading', async ({context, page}) => {
  const root = new RegExp(`^${origin}/(?:index\\.html)?$`);
  const disconnectWorker = route =>
    route.request().serviceWorker()
      ? route.abort('internetdisconnected')
      : route.continue();
  const offline = async () => {
    await context.route(root, disconnectWorker);
    await context.setOffline(true);
  };
  const online = async () => {
    await context.unroute(root, disconnectWorker);
    await context.setOffline(false);
  };
  const openSettings = async () => {
    await page.goto(`${origin}/#/topics`);
    await page.locator('#app-gear').click();
  };
  const capture = (tab, label) =>
    tab.screenshot({
      path: join(
        process.env.CHANNELS_TEST_ARTIFACTS,
        `offline-reading-${process.argv[2]}-${label}.png`
      )
    });
  const recent = async () =>
    (await recentHistoryRecords(page)).find(row => Array.isArray(row.entries));
  const setting = page.getByRole('switch', {
    name: 'Read recent conversations offline'
  });
  const checked = (locator, value) =>
    eventually(
      async () =>
        (await locator.getAttribute('aria-checked')) === String(value),
      `Expected ${value} for ${locator}`
    );
  const openOffline = async (url, init) => {
    const tab = await context.newPage();
    if (init) await tab.addInitScript(init);
    const requests = [];
    tab.on('request', request =>
      requests.push(new URL(request.url()).pathname)
    );
    const response = await tab.goto(url);
    assert.equal(response.fromServiceWorker(), true);
    assert.equal(await response.headerValue('cache-control'), 'no-store');
    assert.match(
      await response.headerValue('content-security-policy'),
      /default-src 'none'.*frame-ancestors 'none'/
    );
    await tab.getByRole('heading', {name: 'Wings is offline'}).waitFor();
    assert.deepEqual(requests, [new URL(url).pathname]);
    return tab;
  };
  const absent = async tab => {
    await reading(tab).waitFor({state: 'hidden'});
    assert.doesNotMatch(
      await tab.locator('body').textContent(),
      /Fixture (?:topic|answer|private guidance)/
    );
  };
  const resume = hint =>
    page.evaluate(
      ([key, hint]) => {
        localStorage.setItem(key, JSON.stringify(hint));
      },
      [resumeKey, hint]
    );

  await page.goto(`${origin}/#/topics`);
  await page.getByRole('button', {name: /Fixture Matrix topic/}).click();
  await status(page, 'Ready');
  const gardenUrl = page.url();
  const gardenId = gardenUrl.split('/').at(-1);
  for (const number of [2, 1]) {
    await page.goto(bookmark(number));
    await status(page, 'Ready');
    await page
      .locator('#thread')
      .getByText(`Fixture answer ${number}`, {exact: true})
      .waitFor();
  }
  await eventually(async () => {
    const {entries = []} = (await recent()) ?? {};
    return [topic(1), topic(2), gardenId].every(id =>
      entries.some(row => row.id === id)
    );
  }, 'Three verified topic previews persisted');
  assert.ok((await recent()).entries.every(row => !row.name));
  await openSettings();
  await checked(setting, false);
  const notes = page.getByRole('switch', {name: 'Keep drafts on this device'});
  await notes.click();
  await checked(notes, true);
  await offline();
  const denied = await openOffline(bookmark(1));
  assert.equal(await editor(denied).inputValue(), '');
  await absent(denied);
  await capture(denied, 'default-denied');
  await denied.close();
  await online();

  await setting.click();
  await checked(setting, true);
  await capture(page, 'settings');
  const grant = await page.evaluate(
    key => JSON.parse(localStorage.getItem(key)),
    readingKey
  );
  const index = await recent();
  assert.equal(index.lease, grant.lease);
  assert.equal(index.generation, grant.generation);
  assert.equal(index.consent, grant.token);
  await offline();
  const list = await openOffline(`${origin}/#/topics`);
  await list
    .getByRole('link', {name: 'Fixture topic 1', exact: true})
    .waitFor();
  await list
    .getByRole('link', {name: 'Fixture topic 2', exact: true})
    .waitFor();
  await capture(list, 'topics');
  await list.getByRole('link', {name: 'Fixture topic 2', exact: true}).click();
  await title(list, 2).waitFor();
  await list.getByText('Fixture answer 2', {exact: true}).waitFor();
  await list.getByRole('link', {name: 'Back to Topics'}).click();
  await list
    .getByRole('link', {name: 'Fixture topic 1', exact: true})
    .waitFor();
  await list.close();
  const chat = await openOffline(bookmark(1));
  await title(chat, 1).waitFor();
  await chat.getByText('Fixture answer 1', {exact: true}).waitFor();
  assert.doesNotMatch(
    await reading(chat).textContent(),
    /Fixture private guidance/
  );
  assert.equal(await chat.locator('form, audio, video, img').count(), 0);
  assert.equal(
    await chat.getByRole('button', {name: 'Send', exact: true}).count(),
    0
  );
  assert.equal(await editor(chat).inputValue(), '');
  await capture(chat, 'bookmark');
  await editor(chat).fill(noteText);
  await chat.getByText(/Saved on this device/).waitFor();

  const garden = (await recentHistoryRecords(page)).find(
    row => row.id === gardenId
  );
  const anchor = garden.preview[18];
  const hint = {
    scope: grant.scope,
    id: gardenId,
    fence: garden.target,
    place: {id: anchor.id, offset: 20}
  };
  await resume(hint);
  const bare = await openOffline(`${origin}/`);
  const window = bare.getByRole('region', {name: 'Recent messages'});
  await window.getByText(anchor.text, {exact: true}).waitFor();
  const top = await window
    .getByText(anchor.text, {exact: true})
    .evaluate(
      el =>
        el.getBoundingClientRect().top -
        el.parentElement.getBoundingClientRect().top
    );
  assert.ok(
    Math.abs(top - 20) <= 1,
    `Offline anchor expected 20px, got ${top}px`
  );
  assert.equal(await window.locator('article').count(), 60);
  assert.equal(
    await window.getByText('Garden note 001', {exact: true}).count(),
    0
  );
  await capture(bare, 'resumed-chat');
  await bare.close();
  await resume({...hint, scope: 'unverified scope'});
  const mismatched = await openOffline(`${origin}/`);
  await mismatched
    .getByRole('link', {name: 'Fixture topic 1', exact: true})
    .waitFor();
  assert.equal(
    await mismatched.getByRole('region', {name: 'Recent messages'}).count(),
    0
  );
  await mismatched.close();
  const blocked = await openOffline(bookmark(1), () => {
    indexedDB.open = () => {
      throw new DOMException('Storage blocked', 'SecurityError');
    };
  });
  await absent(blocked);
  assert.equal(await editor(blocked).inputValue(), '');
  await blocked.close();

  await setting.click();
  await checked(setting, false);
  await absent(chat);
  assert.equal(await editor(chat).inputValue(), noteText);
  await eventually(async () => {
    const saved = await recent();
    return (
      !saved.consent &&
      saved.entries.some(row => row.id === topic(1)) &&
      saved.entries.every(row => !row.name)
    );
  }, 'Opt-out removes names but preserves the authenticated cache');
  const revoked = await openOffline(bookmark(1));
  await absent(revoked);
  assert.equal(await editor(revoked).inputValue(), '');
  await revoked.close();
  await chat.close();
  await online();

  await page.locator('#app-back').click();
  await page.goto(bookmark(1));
  await status(page, 'Ready');
  await button(page, 'Review offline note here').click();
  await button(page, 'Use draft in this context').waitFor();
  assert.equal(await draft(page).inputValue(), noteText);
  assert.ok(await button(page, 'Send').isDisabled());
  await draft(page).fill('');
  await openSettings();
  await setting.click();
  await checked(setting, true);
  await offline();
  const live = await openOffline(bookmark(1));
  await title(live, 1).waitFor();
  const deleted = await openOffline(bookmark(2));
  await title(deleted, 2).waitFor();
  await online();
  const peer = await context.newPage();
  await peer.goto(bookmark(2));
  await status(peer, 'Ready');
  await button(peer, 'Topic actions').click();
  await button(peer, 'Topic settings').click();
  await button(peer, 'Delete topic').click();
  await button(peer, 'Confirm').click();
  await peer.waitForURL(`${origin}/#/topics`);
  await deleted
    .getByText('This conversation isn’t saved for offline reading.')
    .waitFor();
  assert.equal(
    await deleted.getByText('Fixture answer 2', {exact: true}).count(),
    0
  );
  await title(live, 1).waitFor();
  await deleted.close();
  await peer.close();
  const httpError = route =>
    route.request().serviceWorker()
      ? route.fulfill({status: 503, body: 'Stock is unavailable'})
      : route.continue();
  await context.route(root, httpError);
  const rejected = await context.newPage();
  const error = await rejected.goto(`${origin}/index.html#/topics`);
  assert.equal(error.status(), 503);
  await rejected.getByText('Stock is unavailable').waitFor();
  await rejected.close();
  await context.unroute(root, httpError);
  await context.clearCookies();
  const signedOut = await context.newPage();
  await signedOut.goto(`${origin}/index.html#/topics`);
  await signedOut.waitForURL('**/login**');
  await absent(live);
  await editor(live).waitFor({state: 'hidden'});
  assert.deepEqual(await signedOut.evaluate(() => caches.keys()), []);
  return {
    defaultDenied: true,
    topicsAndBookmark: true,
    boundedResume: true,
    blockedStorage: true,
    optOutAcrossTabs: true,
    notes: true,
    revokedTopic: true,
    httpErrorUnchanged: true,
    expiredAuth: true
  };
});
