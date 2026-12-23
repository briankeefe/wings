// Run against a disposable, password-gated Hermes/Channels instance only.
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {chromium, devices} = require(
  process.env.PLAYWRIGHT_MODULE || 'playwright'
);
const origin = process.env.CHANNELS_ORIGIN;
const screenshots = process.env.CHANNELS_SCREENSHOTS;
const login = {
  provider: 'basic',
  username: process.env.CHANNELS_USER,
  password: readFileSync(process.env.CHANNELS_PASSWORD_FILE, 'utf8').trim(),
  next: '/'
};

async function check(browser, device, options) {
  const context = await browser.newContext(options);
  try {
    const response = await context.request.post(
      `${origin}/auth/password-login`,
      {headers: {Origin: origin}, data: login}
    );
    assert.equal(response.status(), 200);
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    let outage = true,
      authChecks = 0,
      prompts = 0,
      drop;
    await page.route('**/api/auth/me', async route => {
      authChecks++;
      if (outage) await route.abort();
      else await route.continue();
    });
    await page.routeWebSocket('**/api/ws?*', socket => {
      const upstream = socket.connectToServer();
      drop = () => void socket.close();
      socket.onMessage(message => {
        if (JSON.parse(message).method === 'prompt.submit') prompts++;
        upstream.send(message);
      });
    });
    const visible = loc => loc.waitFor({state: 'visible'});
    const hidden = loc => loc.waitFor({state: 'hidden'});
    const status = page.locator('#topics-status');
    const rows = page.locator('#topics-rows-state');
    const retry = page.getByRole('button', {name: 'Retry', exact: true});
    const skeleton = page.locator('#topics-skeleton');
    const submit = page.getByRole('button', {name: 'Send', exact: true});
    const message = page.getByRole('textbox', {name: 'Message', exact: true});
    const name = `${device} recovery fixture`;
    const row = page.getByRole('button', {name, exact: true});
    const screenshot = async state => {
      if (screenshots)
        await page.screenshot({path: `${screenshots}/${device}-${state}.png`});
    };
    await page.goto(`${origin}/#/topics`);
    await visible(skeleton);
    assert.equal(await status.textContent(), 'Connecting to Hermes…');
    assert.equal(await retry.count(), 0);
    await screenshot('skeleton');
    const cold = authChecks;
    assert.equal(await rows.getAttribute('aria-busy'), 'true');
    outage = false;
    await hidden(skeleton);
    assert.ok(
      authChecks > cold,
      'the first list should arrive after an automatic retry'
    );
    await page.getByRole('button', {name: 'New topic'}).click();
    await page.getByRole('textbox', {name: 'Topic name'}).fill(name);
    await page.getByRole('button', {name: 'Create topic'}).click();
    await page.waitForFunction(
      () => document.querySelector('#chat-status').textContent === 'Ready'
    );
    const bookmark = page.url();
    const prompt =
      'Reply OK only. Reconnection regression.\n' +
      'Keep the current reading position.\n'.repeat(80);
    await message.fill(prompt);
    await submit.click();
    await page
      .getByRole('article', {name: 'Assistant', exact: true})
      .first()
      .waitFor({timeout: 105000});
    await page.waitForFunction(
      () => document.querySelector('#chat-status').textContent === 'Ready'
    );
    await page.goto(`${origin}/#/topics`);
    await visible(row);
    const rowTop = (await row.boundingBox()).y;
    outage = true;
    drop();
    await visible(rows.and(page.locator('[aria-busy=true]')));
    assert.equal(await status.textContent(), '');
    assert.equal((await row.boundingBox()).y, rowTop);
    assert.equal(await skeleton.isVisible(), false);
    assert.equal(await retry.count(), 0);
    await screenshot('reconnecting-topics');
    outage = false;
    await visible(rows.and(page.locator('[aria-busy=false]')));
    await row.click();
    await page.waitForFunction(
      () => document.querySelector('#chat-status').textContent === 'Ready'
    );
    const feed = page.getByRole('region', {name: 'Message history'});
    const position = await feed.evaluate(node => {
      node.scrollTop = 80;
      return node.scrollTop;
    });
    assert.equal(position, 80, 'Reconnect is exercised from older history');
    await message.fill('Keep this unsent draft.');
    await context.setOffline(true);
    await visible(page.locator('#chat-status').filter({hasText: /^Offline$/}));
    await visible(retry);
    await visible(
      page
        .getByRole('article', {name: 'User', exact: true})
        .filter({hasText: 'Reconnection regression.'})
    );
    assert.equal(await message.inputValue(), 'Keep this unsent draft.');
    assert.equal(await submit.isEnabled(), false);
    await screenshot('offline-chat');
    await context.setOffline(false);
    await page.waitForFunction(
      () => document.querySelector('#chat-status').textContent === 'Ready'
    );
    assert.equal(page.url(), bookmark);
    assert.equal(
      await feed.evaluate(node => node.scrollTop),
      position,
      'Reconnect preserves the reading position'
    );
    assert.equal(await message.inputValue(), 'Keep this unsent draft.');
    assert.equal(await submit.isEnabled(), true);
    assert.equal(prompts, 1, 'recovery must never replay a prompt');
    await screenshot('recovered-chat');
    console.log(
      `${device}: initial skeleton, automatic retry, retained topics/history/draft, no replay`
    );
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM
  });
  try {
    await check(browser, 'phone', {
      ...devices['Pixel 7'],
      deviceScaleFactor: 1
    });
    await check(browser, 'desktop', {viewport: {width: 1180, height: 760}});
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
