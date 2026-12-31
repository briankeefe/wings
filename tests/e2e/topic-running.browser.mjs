import assert from 'node:assert/strict';
import {
  button,
  createTopic,
  draft,
  eventually,
  origin,
  run,
  status
} from './browser.mjs';

await run('topic-running', async ({context, page, screenshot}) => {
  const phone = process.argv[2] === 'phone';
  const subject = page
    .locator('#topic-rows button')
    .filter({hasText: 'Fixture Matrix topic'});
  const indicator = subject.locator('.running-mark');
  const pinned = subject.getByText('Pinned', {exact: true});
  const pinnedHeading = page.getByRole('heading', {
    name: 'Pinned',
    exact: true
  });
  const unread = subject.locator('.unread-mark');
  const other = button(page, 'Other conversation');
  const back = () => button(page, 'Back to Topics').click();
  const actions = () => button(page, 'Topic actions').click();
  const release = async path => {
    assert.equal(
      (
        await fetch(`${process.env.CHANNELS_TEST_MODEL}/${path}`, {
          method: 'POST'
        })
      ).status,
      204
    );
  };
  const begin = async () => {
    await draft(page).fill('Steering late turn');
    await button(page, 'Send').click();
    await release('wait-late');
    await status(page, 'Receiving reply');
  };
  const assertPaintedEdge = async () => {
    await page.emulateMedia({reducedMotion: 'reduce'});
    const {x, y, width} = await subject.boundingBox();
    const left = Math.round(x);
    const center = Math.round(x + width / 2);
    const strip = await page.screenshot({
      clip: {x: left - 1, y: Math.round(y), width: center - left + 2, height: 7}
    });
    const [rail, above, corner, track, join, fill] = await page.evaluate(
      async ({png, middle}) => {
        const image = await createImageBitmap(
          new Blob([Uint8Array.from(atob(png), byte => byte.charCodeAt(0))])
        );
        const canvas = new OffscreenCanvas(image.width, image.height);
        const ink = canvas.getContext('2d');
        ink.drawImage(image, 0, 0);
        return [
          [0, 0],
          [middle, 1],
          [1, 2],
          [middle, 3],
          [3, 3],
          [middle, 4]
        ].map(([x, y]) => [...ink.getImageData(x, y, 1, 1).data].join(','));
      },
      {png: strip.toString('base64'), middle: center - left + 1}
    );
    assert.equal(above, rail, 'The Comet does not paint above the 2px inset');
    assert.equal(
      corner,
      rail,
      'The Comet does not overhang the rounded corner'
    );
    assert.notEqual(track, rail, 'The Comet paints the top of the highlight');
    assert.notEqual(join, rail, 'The track stays attached at the left curve');
    assert.notEqual(
      fill,
      rail,
      'The highlight begins directly below the track'
    );
    assert.notEqual(track, fill, 'The track is distinct from the highlight');
    await page.emulateMedia({reducedMotion: 'no-preference'});
  };

  await createTopic(page, 'Other conversation');
  if (phone) await back();
  const secondRow = page
    .locator('#topic-rows button')
    .filter({hasText: 'Other conversation'});
  const second = secondRow.locator('.running-mark');
  await unread.waitFor();
  const {width: dotWidth, height: dotHeight} = await unread.boundingBox();
  assert.deepEqual([dotWidth, dotHeight], [8, 8], 'Unread uses the small dot');
  const titleSpan = async row => {
    const {x, width} = await row.locator('.topic-copy').boundingBox();
    return {x, width};
  };
  assert.deepEqual(
    await titleSpan(subject),
    await titleSpan(secondRow),
    'Rows with and without unread reserve the same title space'
  );
  await subject.click();
  await status(page, 'Ready');
  await actions();
  await button(page, 'Pin topic').click();
  if (phone) await back();
  await pinned.waitFor();
  await unread.waitFor();
  const geometry = () =>
    Promise.all(
      [subject, subject.locator('.topic-copy'), unread].map(item =>
        item.boundingBox()
      )
    );
  const idle = await geometry();
  assert.equal(await indicator.isVisible(), false);
  if (phone) await subject.click();
  await status(page, 'Ready');
  await draft(page).fill('Unsent draft');
  if (phone) await back();
  assert.equal(
    await indicator.isVisible(),
    false,
    'A draft is not a running reply'
  );
  if (phone) await subject.click();
  await status(page, 'Ready');
  await page.evaluate(() => {
    const starts = new WeakMap();
    const sweep = event =>
      event.target.matches('.topic-reply-sweep') &&
      event.target
        .getAnimations()
        .find(animation => animation.animationName === event.animationName);
    window.sweepOffsets = [];
    document.addEventListener(
      'animationstart',
      event => {
        const animation = sweep(event);
        if (animation) starts.set(animation, animation.startTime);
      },
      true
    );
    document.addEventListener('animationstart', event => {
      const animation = sweep(event);
      if (animation)
        window.sweepOffsets.push(
          animation.startTime +
            animation.effect.getTiming().delay -
            starts.get(animation)
        );
    });
  });
  await begin();
  if (!phone) {
    assert.equal(await subject.getAttribute('aria-current'), 'true');
    await indicator.waitFor();
    await assertPaintedEdge();
  }

  if (phone) await back();
  await other.click();
  await status(page, 'Ready');
  assert.equal(await page.locator('#reply-comet').isVisible(), false);
  const otherUrl = page.url();
  if (phone) await back();
  await indicator.waitFor();
  assert.equal(await second.isVisible(), false, 'The idle topic stays quiet');
  await page
    .getByRole('button', {
      name: /Fixture Matrix topic.*Hermes reply in progress.*unread.*Pinned/i
    })
    .waitFor();
  await pinnedHeading.waitFor();
  await secondRow.waitFor();
  assert.equal(page.url(), phone ? `${origin}/#/topics` : otherUrl);
  await unread.waitFor();
  assert.deepEqual(
    await geometry(),
    idle,
    'Showing the indicator moves neither the title nor the other markers'
  );
  const {x, y, width} = await subject.boundingBox();
  if (!phone) {
    await subject.hover();
    await assertPaintedEdge();
    await page.mouse.move(0, 0);
  }
  const trackBox = (inset = phone ? 0 : 2) => ({
    x,
    y: y + inset,
    width,
    height: 2
  });
  assert.deepEqual(
    await indicator.boundingBox(),
    trackBox(),
    'The track spans the painted top edge of the topic row'
  );
  await page.emulateMedia({reducedMotion: 'no-preference'});
  const sweep = indicator.locator('.topic-reply-sweep');
  assert.notEqual(
    await sweep.evaluate(el => getComputedStyle(el).backgroundImage),
    'none'
  );
  const initialX = (await sweep.boundingBox()).x;
  await eventually(async () => {
    const {x} = await sweep.boundingBox();
    return Math.abs(x - initialX) > 1;
  }, 'The sweep moves horizontally along the row');
  for (const media of [{reducedMotion: 'reduce'}, {forcedColors: 'active'}]) {
    await page.emulateMedia({reducedMotion: 'no-preference', ...media});
    assert.deepEqual(
      await indicator.boundingBox(),
      trackBox(media.forcedColors ? 0 : undefined)
    );
    const {paint, ink, animations} = await indicator.evaluate(el => {
      const style = getComputedStyle(el);
      return {
        paint: style.backgroundColor,
        ink: style.color,
        animations: el.getAnimations({subtree: true}).length
      };
    });
    assert.notEqual(paint, 'rgba(0, 0, 0, 0)');
    assert.equal(paint, ink, 'The fallback is a solid accent line');
    assert.equal(animations, 0);
  }
  await page.emulateMedia({reducedMotion: 'no-preference', forcedColors: null});
  await screenshot('working-with-unread-and-pin');
  const rowStart = () => sweep.evaluate(el => el.getAnimations()[0]?.startTime);
  const firstStart = phone
    ? null
    : await eventually(rowStart, 'The first topic has a running sweep');

  if (phone) await other.click();
  await status(page, 'Ready');
  await draft(page).fill('Hold the second reply');
  await button(page, 'Send').click();
  await status(page, 'Receiving reply');
  if (phone) await back();
  await second.waitFor();
  assert.equal(
    await secondRow.locator('.unread-mark').isVisible(),
    false,
    'A running topic does not need an unread marker'
  );
  await eventually(
    () =>
      page.evaluate(() => {
        const sweeps = Array.from(
          document.querySelectorAll('#topic-rows .topic-reply-sweep'),
          el => el.getAnimations()[0]?.effect.getComputedTiming()
        ).filter(Boolean);
        return (
          sweeps.length === 2 &&
          sweeps.every(sweep => sweep.currentIteration >= 1) &&
          Math.abs(sweeps[0].progress - sweeps[1].progress) < 0.001
        );
      }),
    'The later topic joins the first topic on the same beat'
  );
  if (!phone)
    assert.equal(await rowStart(), firstStart, 'The first sweep never resets');
  const offsets = await page.evaluate(() => window.sweepOffsets);
  assert.ok(
    offsets.length >= 2 && offsets.every(offset => Math.abs(offset) < 0.01),
    `Each sweep starts at its own left edge, including a later reply: ${offsets}`
  );
  await page.emulateMedia({reducedMotion: null});
  await release('release-tool');
  await second.waitFor({state: 'hidden'});
  assert.equal(await indicator.isVisible(), true);

  // Reconnect on a route that never mounts the running topic's session.
  await page.reload();
  await indicator.waitFor();
  await context.setOffline(true);
  await indicator.waitFor({state: 'hidden'});
  assert.equal(await pinned.isVisible(), true);
  assert.equal(await unread.isVisible(), true);
  await context.setOffline(false);
  await indicator.waitFor();
  await release('release');
  await indicator.waitFor({state: 'hidden'});
  assert.equal(await pinned.isVisible(), true);
  assert.equal(await unread.isVisible(), true);
  assert.deepEqual(await geometry(), idle);
  await screenshot('settled-in-background');

  await subject.click();
  await page
    .locator('#thread')
    .getByText('The original reply finished.')
    .waitFor();
  await status(page, 'Ready');
  await begin();
  if (phone) await back();
  await indicator.waitFor();
  if (phone) await subject.click();
  await actions();
  await button(page, 'Stop').click();
  try {
    await status(page, 'Ready');
    await page.goto(phone ? `${origin}/#/topics` : otherUrl);
    await pinned.waitFor();
    await indicator.waitFor({state: 'hidden'});
  } finally {
    await release('release');
  }
  return {
    draft: 'not running',
    switchedTopic: true,
    progressTrack:
      '2px at the painted edge, including selected and hovered desktop corners; left entry before synchronization; static in reduced motion and forced colors',
    nameAndMarkersDoNotMove: true,
    reconnect: 'hidden offline; restored while running',
    backgroundCompletion: 'cleared while keeping unread and pinned',
    stop: 'cleared'
  };
});
