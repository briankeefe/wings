import assert from 'node:assert/strict';
import {setDefaultResultOrder} from 'node:dns';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium, devices} from 'playwright';

setDefaultResultOrder('ipv4first');
export const origin = process.env.CHANNELS_ORIGIN;

export async function eventually(check, description, timeout = 12_000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail(description);
}

export const button = (page, name) =>
  page.getByRole('button', {name, exact: true});
export const draft = page =>
  page.getByRole('textbox', {name: 'Message', exact: true});
export const status = (page, text) =>
  eventually(
    async () => (await page.locator('#chat-status').textContent()) === text,
    `Expected conversation status: ${text}`
  );

export async function attachmentPicker(page, option = 'Files') {
  await button(page, 'Attach files').click();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    button(page.locator(':popover-open'), option).click()
  ]);
  return chooser;
}

export async function checkBlockedReturn(page) {
  const field = draft(page);
  const before = await field.inputValue();
  await field.press('Control+End');
  await field.press('Enter');
  if (process.argv[2] === 'phone') {
    assert.equal(await field.inputValue(), `${before}\n`);
    await field.press('Backspace');
  }
  assert.equal(await field.inputValue(), before);
}

export function recentHistoryRecords(page) {
  return page.evaluate(async () => {
    const name = 'channels.recent-history.v1';
    if (!(await indexedDB.databases()).some(db => db.name === name)) return [];
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(name);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('history');
        const rows = tx.objectStore('history').getAll();
        tx.oncomplete = () => {
          db.close();
          resolve(rows.result);
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error);
        };
      };
    });
  });
}

export async function trackMessageArrivals(page) {
  await page.addInitScript(() => {
    const animate = Element.prototype.animate;
    window.arrivals = [];
    Element.prototype.animate = function (...args) {
      const animation = animate.apply(this, args);
      if (this.matches('#thread article')) {
        window.arrivals.push(this.dataset.role);
        if (window.captureArrival) {
          animation.pause();
          animation.currentTime = 24;
        }
      }
      return animation;
    };
  });
  return () => page.evaluate(() => window.arrivals);
}

export async function createTopic(page, name) {
  await page.goto(`${origin}/#/topics`);
  await button(page, 'New topic').click();
  await page.getByRole('textbox', {name: 'Topic name'}).fill(name);
  await button(page, 'Create topic').click();
  await status(page, 'Ready');
}

export async function run(suite, check) {
  const device = process.argv[2];
  const password = process.env.CHANNELS_TEST_PASSWORD;
  const artifacts = process.env.CHANNELS_TEST_ARTIFACTS;
  assert.match(origin ?? '', /^http:\/\/channels\.localhost:\d+$/);
  assert.ok(
    password && artifacts && ['phone', 'desktop'].includes(device),
    'Run through tests/e2e/run.py'
  );
  const browser = await chromium.launch({headless: true});
  try {
    const context = await browser.newContext(
      device === 'phone'
        ? {...devices['Pixel 7'], deviceScaleFactor: 1}
        : {viewport: {width: 1180, height: 760}}
    );
    assert.equal(
      (await context.request.get(`${origin}/api/auth/me`)).status(),
      401
    );
    const login = await context.request.post(`${origin}/auth/password-login`, {
      headers: {Origin: origin},
      data: {provider: 'basic', username: 'fixture', password, next: '/'}
    });
    assert.equal(login.status(), 200);
    assert.equal(
      (await context.request.get(`${origin}/api/auth/me`)).status(),
      200
    );
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    const screenshot = state =>
      page.screenshot({
        path: join(artifacts, `${suite}-${device}-${state}.png`)
      });
    try {
      const evidence = await check({context, page, screenshot});
      const receipt = join(artifacts, `${suite}-${device}.json`);
      await writeFile(
        receipt,
        `${JSON.stringify({suite, device, evidence}, null, 2)}\n`
      );
      console.log(`PASS ${suite} ${device}: ${receipt}`);
    } catch (error) {
      await screenshot('failure').catch(() => {});
      throw error;
    }
  } finally {
    await browser.close();
  }
}
