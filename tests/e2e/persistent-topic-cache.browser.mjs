import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  eventually,
  origin,
  recentHistoryRecords,
  run,
  status
} from './browser.mjs';

const baseline = process.env.CHANNELS_CACHE_BASELINE === '1';
const largeSession = process.env.CHANNELS_CACHE_SESSION;
const shortSession = `local-${'1'.padStart(64, '0')}`;
const bookmark = i =>
  `${origin}/#/chat/topic-${i.toString(16).padStart(32, '0')}`;
const change = (session, action) =>
  execFileSync(
    process.env.CHANNELS_CACHE_PYTHON,
    [
      '-B',
      fileURLToPath(new URL('./topic-cache.seed.py', import.meta.url)),
      session,
      action
    ],
    {
      env: {
        ...process.env,
        HERMES_HOME: process.env.CHANNELS_CACHE_PROFILE,
        PYTHONPATH: process.env.CHANNELS_CACHE_HERMES
      }
    }
  );
const tally = (frames, method) => {
  const requested = frames.filter(frame => frame.method === method);
  const delivered = requested.filter(frame => frame.delivered);
  return {
    requests: requested.length,
    rows: delivered.reduce((sum, frame) => sum + frame.rows, 0),
    bytes:
      requested.reduce((sum, frame) => sum + frame.requestBytes, 0) +
      delivered.reduce((sum, frame) => sum + frame.replyBytes, 0)
  };
};

await run('persistent-topic-cache', async ({context, page}) => {
  let scope, hideAuth, selected;
  await context.routeWebSocket('**/api/ws?*', socket => {
    const server = socket.connectToServer();
    const pending = new Map();
    socket.onMessage(raw => {
      const request = JSON.parse(raw);
      const shot = scope;
      if (shot) {
        shot.methods.push(request.method);
        if (
          request.params?.session_id === shot.session &&
          ['session.transcript', 'session.resume'].includes(request.method)
        ) {
          const frame = {
            method: request.method,
            cursor: !!request.params.cursor,
            requestBytes: Buffer.byteLength(raw)
          };
          pending.set(request.id, {shot, frame});
          shot.frames.push(frame);
        }
        if (request.method === 'topic.history' && shot.binding)
          pending.set(request.id, {binding: shot.binding});
      }
      server.send(raw);
    });
    server.onMessage(async raw => {
      const reply = JSON.parse(raw);
      const match = pending.get(reply.id);
      if (match) {
        pending.delete(reply.id);
        const {shot, frame, binding} = match;
        if (binding) {
          binding.received = true;
          await binding.promise;
        } else {
          frame.replyBytes = Buffer.byteLength(raw);
          frame.rows = (
            reply.result?.rows ??
            reply.result?.messages ??
            []
          ).length;
          frame.reset = reply.result?.reset;
          if (
            shot.hold &&
            frame.method === 'session.transcript' &&
            !shot.held
          ) {
            shot.held = frame;
            await shot.hold.promise;
          }
          frame.delivered = true;
        }
      }
      socket.send(raw);
    });
  });
  await context.route('**/api/auth/me', async route => {
    const gate = hideAuth;
    if (gate) {
      gate.received = true;
      await gate.promise;
    }
    await route.continue();
  });
  const storage = () => recentHistoryRecords(page);
  const articles = () => page.locator('#thread article');
  const settled = () => status(page, 'Ready');
  const idbHas = async text => JSON.stringify(await storage()).includes(text);
  const capture = label =>
    page.screenshot({
      path: join(
        process.env.CHANNELS_TEST_ARTIFACTS,
        `persistent-topic-cache-${process.argv[2]}-${label}.png`
      )
    });
  const assertReadOnly = async shot => {
    assert.equal(await page.locator('#search').isDisabled(), true);
    assert.equal(await page.locator('#files').isDisabled(), true);
    assert.equal(await page.locator('#thread .message-actions').count(), 0);
    assert.ok(
      !shot.methods.some(method =>
        ['topic.read', 'topic.initialize', 'prompt.submit'].includes(method)
      )
    );
  };
  const reopen = async (url, session, gate = false) => {
    await page.close();
    assert.ok(page.isClosed());
    page = await context.newPage();
    page.setDefaultTimeout(12_000);
    await page.addInitScript(() => {
      const observer = new MutationObserver(() => {
        if (!document.querySelector('#thread article')) return;
        observer.disconnect();
        requestAnimationFrame(
          () => (window.firstTranscriptFrame = performance.now())
        );
      });
      observer.observe(document, {subtree: true, childList: true});
    });
    const shot = (scope = {
      session,
      hold: Promise.withResolvers(),
      methods: [],
      frames: []
    });
    if (gate) {
      hideAuth = Promise.withResolvers();
      shot.binding = Promise.withResolvers();
    }
    await page.goto(url);
    if (gate) {
      await eventually(() => hideAuth.received, 'Fresh auth request arrived');
      assert.equal(
        await articles().count(),
        0,
        'No transcript before fresh auth'
      );
      const auth = hideAuth;
      hideAuth = undefined;
      auth.resolve();
      await eventually(
        () => shot.binding.received,
        'Registered binding response held'
      );
      assert.equal(
        await articles().count(),
        0,
        'No transcript before binding verification'
      );
      const binding = shot.binding;
      shot.binding = undefined;
      binding.resolve();
    }
    await eventually(() => shot.held, 'Stock transcript response held');
    return shot;
  };
  const firstFrame = async () =>
    Math.round(
      await eventually(
        () => page.evaluate(() => window.firstTranscriptFrame),
        'Transcript reached a render frame'
      )
    );
  const stats = shot => ({
    transcript: tally(shot.frames, 'session.transcript'),
    resume: tally(shot.frames, 'session.resume')
  });

  await page.goto(`${origin}/#/topics`);
  await page.getByRole('button', {name: /Fixture Matrix topic/}).click();
  await settled();
  const largeBookmark = page.url();
  await articles()
    .last()
    .getByText('Garden reply 115', {exact: true})
    .waitFor();
  if (!baseline)
    await eventually(
      () => idbHas('Garden reply 115'),
      'Verified garden tail committed'
    );
  for (let i = 1; i <= 10; i++) {
    await page.goto(bookmark(i));
    await settled();
    await articles().getByText(`Fixture answer ${i}`, {exact: true}).waitFor();
  }
  if (!baseline) {
    await eventually(
      async () => (await storage()).length === 12,
      'Eleven message topics persisted'
    );
    assert.equal(await idbHas('Fixture private guidance'), false);
    assert.equal(await idbHas('Garden note 001'), false);
    await eventually(
      () => idbHas('Fixture answer 1'),
      'First short topic survived eight more opens'
    );
  }

  const large = await reopen(largeBookmark, largeSession, true);
  if (!baseline)
    await articles()
      .last()
      .getByText('Garden reply 115', {exact: true})
      .waitFor();
  const largePreviewRows = await articles().count();
  assert.equal(largePreviewRows, baseline ? 0 : 60);
  await assertReadOnly(large);
  const largeBefore = stats(large);
  await capture('large-held');
  large.hold.resolve();
  await articles()
    .last()
    .getByText('Garden reply 115', {exact: true})
    .waitFor();
  const largeFirstMs = await firstFrame();
  await settled();
  assert.equal(await articles().count(), 230);
  assert.equal(await articles().first().textContent(), 'Garden note 001');
  const largeSettled = stats(large);

  const short = await reopen(bookmark(1), shortSession);
  if (!baseline)
    await articles().getByText('Fixture answer 1', {exact: true}).waitFor();
  const shortPreviewRows = await articles().count();
  assert.equal(shortPreviewRows, baseline ? 0 : 2);
  await assertReadOnly(short);
  const shortBefore = stats(short);
  await capture('short-held');
  short.hold.resolve();
  await articles().getByText('Fixture answer 1', {exact: true}).waitFor();
  const shortFirstMs = await firstFrame();
  await settled();
  const shortSettled = stats(short);
  assert.equal(shortSettled.transcript.rows, baseline ? 2 : 0);

  if (!baseline) {
    change(shortSession, 'append');
    const delta = await reopen(bookmark(1), shortSession);
    await articles()
      .last()
      .getByText('Fixture answer 1', {exact: true})
      .waitFor();
    assert.equal(delta.held.cursor, true);
    await assertReadOnly(delta);
    delta.hold.resolve();
    await articles().getByText('New garden reply', {exact: true}).waitFor();
    await settled();
    assert.equal(await articles().count(), 3);
    assert.equal(stats(delta).transcript.rows, 1);
    await eventually(
      () => idbHas('New garden reply'),
      'Verified delta committed'
    );
    selected = stats(delta);

    change(shortSession, 'rewrite');
    const reset = await reopen(bookmark(1), shortSession);
    assert.equal(reset.held.reset, true);
    reset.hold.resolve();
    await settled();
    assert.equal(await articles().count(), 1);
    assert.equal(
      await articles().first().textContent(),
      'Rewritten garden note'
    );
    await eventually(
      () => idbHas('Rewritten garden note'),
      'Reset replaces the cached transcript'
    );
    assert.equal(await idbHas('New garden reply'), false);

    await page.close();
    page = await context.newPage();
    const refused = [];
    await page.exposeFunction('recordQuota', () => refused.push(true));
    await page.addInitScript(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        if (this.name === 'history' && key) {
          void window.recordQuota();
          throw new DOMException(
            'Synthetic quota refusal',
            'QuotaExceededError'
          );
        }
        return put.call(this, value, key);
      };
    });
    scope = undefined;
    await page.goto(bookmark(1));
    await settled();
    await eventually(
      () => refused.length,
      'Browser attempted an IndexedDB write after validation'
    );
    assert.equal(
      await articles().first().textContent(),
      'Rewritten garden note'
    );
    assert.equal(await page.locator('#search').isDisabled(), false);
    await context.clearCookies();
    await page.goto(bookmark(1).replace('/#', '/index.html#'));
    await page.waitForURL('**/login**');
    assert.equal(await articles().count(), 0);
    assert.deepEqual(
      await storage(),
      [],
      'Detected auth loss purged IndexedDB'
    );
  }
  return {
    largeBefore,
    largeSettled,
    largePreviewRows,
    largeFirstMs,
    shortBefore,
    shortSettled,
    shortPreviewRows,
    shortFirstMs,
    delta: selected
  };
});
