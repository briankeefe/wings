import assert from 'node:assert/strict';
import {readFile, rename, symlink} from 'node:fs/promises';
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

await run('tool-cache-compat', async ({context, page, screenshot}) => {
  const {
    CHANNELS_CURRENT_ASSETS: current,
    CHANNELS_PREVIOUS_ASSETS: previous,
    CHANNELS_ACTIVE_ASSETS: active
  } = process.env;
  assert.ok(current && previous && active);
  let held;
  await context.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    const verification = new Set();
    browser.onMessage(raw => {
      const {id, method} = JSON.parse(raw);
      if (['session.transcript', 'prompt.receipt'].includes(method))
        verification.add(id);
      stock.send(raw);
    });
    stock.onMessage(raw => {
      const reading = verification.delete(JSON.parse(raw).id);
      if (held && reading) held.push(() => browser.send(raw));
      else browser.send(raw);
    });
  });
  const release = () => {
    const frames = held;
    held = undefined;
    for (const forward of frames) forward();
  };
  const send = async prompt => {
    await draft(page).fill(prompt);
    await button(page, 'Send').click();
  };
  const settle = async (tab, text) => {
    await tab
      .locator('#thread article:not([data-provisional])')
      .getByText(text)
      .waitFor();
    await status(tab, 'Ready');
  };
  const traces = thread => thread.locator('details.tool-trace');
  const toolReply = thread => thread.getByText('Verified list item');
  const expand = async thread => {
    const trace = traces(thread);
    assert.equal(await trace.count(), 1);
    assert.equal(await trace.locator('.tool-count').textContent(), '4 calls');
    assert.equal(await trace.getAttribute('open'), null);
    await trace.locator('summary').click();
    assert.deepEqual(
      (await trace.getByRole('listitem').allTextContents()).map(text =>
        text.trim()
      ),
      ['Use tool', 'Calendar find events ×2', 'Calendar find events']
    );
  };
  const root = new RegExp(`^${origin}/(?:index\\.html)?$`);
  const offline = async (bookmark, withTools) => {
    await context.route(root, route =>
      route.request().serviceWorker()
        ? route.abort('internetdisconnected')
        : route.continue()
    );
    await context.setOffline(true);
    try {
      const tab = await context.newPage();
      try {
        assert.equal((await tab.goto(bookmark)).fromServiceWorker(), true);
        await tab.getByRole('heading', {name: 'Wings is offline'}).waitFor();
        const thread = tab.locator('#saved-transcript');
        await toolReply(thread).waitFor();
        await thread.getByText('No tools this time.').waitFor();
        if (withTools) await expand(thread);
        else assert.equal(await traces(thread).count(), 0);
        assert.doesNotMatch(
          await thread.textContent(),
          /Private fixture|call_labels_|mcp__|invalid stored label/
        );
      } finally {
        await tab.close();
      }
    } finally {
      await context.unroute(root);
      await context.setOffline(false);
    }
  };
  const serve = async directory => {
    await symlink(directory, `${active}.next`, 'dir');
    await rename(`${active}.next`, active);
    const response = await context.request.get(`${origin}/topic-cache.js`);
    assert.deepEqual(
      await response.body(),
      await readFile(join(directory, 'topic-cache.js'))
    );
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      const before = registration.active;
      await registration.update();
      const next =
        registration.installing ?? registration.waiting ?? registration.active;
      if (!next || next === before)
        throw new Error('Worker version did not change');
      if (next.state !== 'activated')
        await new Promise((resolve, reject) => {
          next.addEventListener('statechange', () => {
            if (next.state === 'activated') resolve();
            if (next.state === 'redundant')
              reject(new Error('Worker update failed'));
          });
        });
    });
  };

  await createTopic(page, 'Tool cache compatibility');
  for (const name of ['one', 'two']) {
    await send(`Cache budget ${name}`);
    await settle(page, `Cache budget ${name} saved.`);
  }
  await send('Find calendar events');
  await status(page, 'Using Calendar find events…');
  assert.equal(
    (
      await fetch(`${process.env.CHANNELS_TEST_MODEL}/release-reply`, {
        method: 'POST'
      })
    ).status,
    204
  );
  await settle(page, 'Verified list item');
  const bookmark = page.url();
  const id = bookmark.split('/').at(-1);
  await button(page, 'Topic actions').click();
  await button(page, 'Topic settings').click();
  await button(page, 'Start fresh').click();
  await button(page, 'Confirm start fresh').click();
  await page.getByRole('separator', {name: 'Fresh context'}).waitFor();
  await status(page, 'Ready');
  await send('Plain follow-up');
  await settle(page, 'No tools this time.');
  const records = () => recentHistoryRecords(page);
  const saved = async () => (await records()).find(row => row.id === id);
  const legacy = await eventually(async () => {
    const entry = await saved();
    return entry?.preview.at(-1)?.text === 'No tools this time.' && entry;
  }, 'The previous app saved a text-only v1 preview');
  assert.equal(legacy.toolActivity, undefined);
  assert.ok(legacy.parts.at(-1)?.rows.length);
  assert.ok(
    legacy.preview.some(row => row.text?.startsWith('Cache budget two saved.'))
  );
  assert.ok(
    !legacy.preview.some(row => row.text?.startsWith('Cache budget one saved.'))
  );
  await page.goto(`${origin}/#/topics`);
  await page.locator('#app-gear').click();
  const consent = page.getByRole('switch', {
    name: 'Read recent conversations offline'
  });
  await consent.click();
  await eventually(
    () => consent.getAttribute('aria-checked').then(value => value === 'true'),
    'Previous app enabled offline reading'
  );
  await page.locator('#app-back').click();
  await offline(bookmark, false);

  const openHeld = async (label, withTools) => {
    // Leave the document so it cannot keep the previous version's loaded modules.
    await page.goto('about:blank');
    held = [];
    await page.goto(bookmark);
    await eventually(() => held.length, `${label} transcript held`);
    const thread = page.locator('#thread');
    await toolReply(thread).waitFor();
    await thread.getByText('No tools this time.').waitFor();
    if (withTools) {
      await expand(thread);
      return traces(thread).elementHandle();
    }
    assert.equal(await traces(thread).count(), 0);
  };
  const checkDisk = async () => {
    const entry = await eventually(async () => {
      const record = await saved();
      return record?.toolActivity?.length && record;
    }, 'The new app saved its optional tool summaries');
    const text = JSON.stringify(entry);
    const bytes = Buffer.byteLength(text);
    const index = (await records()).find(row => Array.isArray(row.entries));
    assert.ok(bytes <= 128 * 1024);
    assert.equal(index.entries.find(row => row.id === id).size, bytes);
    assert.deepEqual(
      entry.preview.map(row => row.id),
      legacy.preview.map(row => row.id)
    );
    assert.deepEqual(entry.parts.at(-1).rows, legacy.parts.at(-1).rows);
    assert.deepEqual(
      entry.toolActivity.map(row => row.before),
      [entry.preview.find(row => row.text?.includes('Verified list item')).id]
    );
    assert.doesNotMatch(
      text,
      /Private fixture|call_labels_|mcp__|tool_call_id/
    );
    assert.ok(!entry.preview.some(row => row.role === 'activity'));
    return bytes;
  };

  await serve(current);
  await openHeld('Upgraded legacy preview', false);
  release();
  await status(page, 'Ready');
  const firstSize = await checkDisk();
  await offline(bookmark, true);

  await serve(previous);
  await offline(bookmark, false);
  await openHeld('Rolled back preview', false);
  assert.ok((await saved()).toolActivity.length);
  await screenshot('rollback-held');
  release();
  await status(page, 'Ready');
  await expand(page.locator('#thread'));
  await eventually(
    async () => !(await saved()).toolActivity,
    'The previous app refreshed the v1 text entry'
  );
  await offline(bookmark, false);

  await serve(current);
  await offline(bookmark, false);
  await openHeld('Re-upgraded text preview', false);
  release();
  await status(page, 'Ready');
  const finalSize = await checkDisk();
  // An invalid sidecar must not hide the text or render extra disclosures.
  await page.evaluate(
    id =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open('channels.recent-history.v1');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction('history', 'readwrite');
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onabort = () => reject(tx.error);
          const store = tx.objectStore('history');
          const get = store.get(id);
          get.onsuccess = () => {
            const entry = get.result;
            const [summary] = entry.toolActivity;
            const prefix = summary.id.slice(0, summary.id.lastIndexOf(':'));
            entry.toolActivity.push(
              summary,
              {...summary, id: `${prefix}:9999998`, before: -1},
              {
                ...summary,
                id: `${prefix}:9999999`,
                groups: [
                  {
                    label: 'invalid stored label<script>',
                    count: 1,
                    unrecorded: false
                  }
                ]
              }
            );
            store.put(entry, id);
          };
        };
      }),
    id
  );
  held = [];
  await offline(bookmark, true);
  const mounted = await openHeld('Re-upgraded populated preview', true);
  assert.equal((await saved()).toolActivity.length, 4);
  await screenshot('re-upgrade-expanded-held');
  release();
  await status(page, 'Ready');
  assert.equal(
    await mounted.evaluate(element => element.isConnected && element.open),
    true
  );
  await offline(bookmark, true);
  return {
    firstSize,
    finalSize,
    cursorOffsets: legacy.parts.at(-1).rows.map(row => row.offset),
    invalidSummariesIgnored: true
  };
});
