import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {button, eventually, origin, run} from './browser.mjs';

await run('settings-stability', async ({context, page}) => {
  const {
    CHANNELS_SETTINGS_MATCHED: matched,
    CHANNELS_TEST_ARTIFACTS: artifacts
  } = process.env;
  const waitReply = (reply, name) => {
    const signal = AbortSignal.timeout(12_000);
    return Promise.race([
      reply,
      new Promise((_, reject) => {
        signal.addEventListener(
          'abort',
          () => reject(new Error(`No settings reply: ${name}`)),
          {once: true}
        );
      })
    ]);
  };
  let holdModel, holdSave;
  await context.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    const holds = new Map();
    browser.onMessage(raw => {
      const {id, method} = JSON.parse(raw);
      if (holdModel && method === 'topic.model-options') {
        if (holdModel.result) {
          const {result, resolve} = holdModel;
          holdModel = undefined;
          resolve({
            send: () =>
              browser.send(JSON.stringify({jsonrpc: '2.0', id, result}))
          });
          return;
        }
        holds.set(id, holdModel);
        holdModel = undefined;
      } else if (holdSave && method === 'app.model-default') {
        holds.set(id, holdSave);
        holdSave = undefined;
      }
      stock.send(raw);
    });
    stock.onMessage(raw => {
      const frame = JSON.parse(raw);
      const hold = holds.get(frame.id);
      if (!hold) return browser.send(raw);
      holds.delete(frame.id);
      hold.resolve({
        frame,
        send: (value = frame) => browser.send(JSON.stringify(value))
      });
    });
  });
  const monitor = target =>
    target.addInitScript(() => {
      const frames = (window.settingsFrames = []);
      function frame(now) {
        if (document.querySelector('#options')?.open) {
          const get = id => document.getElementById(id);
          const family = get('app-family');
          const trigger = family.previousElementSibling;
          const focus = document.activeElement;
          const effort = get('app-effort');
          const scroll = document.querySelector('#options .settings-scroll');
          const status = get('app-model-status');
          frames.push({
            now,
            family: get('app-family-current').textContent,
            triggerDisabled: trigger.getAttribute('aria-disabled') === 'true',
            triggerColor: getComputedStyle(trigger).backgroundColor,
            popover: family.matches(':popover-open'),
            radioCount: family.elements.length,
            effort: effort.selectedOptions[0]?.textContent,
            effortDisabled: effort.matches(':disabled'),
            modelStatus: status.textContent,
            paintedStatus: status.firstElementChild?.matches('.sr')
              ? ''
              : status.textContent,
            appearanceY: Math.round(
              get('follow-system').getBoundingClientRect().top +
                scroll.scrollTop
            ),
            scroll: scroll.scrollTop,
            focus:
              focus.id || focus.value || focus.getAttribute('popovertarget'),
            jobs: get('scheduled-jobs').open
              ? get('scheduled-jobs-status').textContent
              : null,
            timings: get('send-diagnostics').open
              ? get('send-diagnostics-status').textContent
              : null
          });
        }
        requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    });
  const scenario = async (target, label) => {
    target.on('pageerror', error => console.error(`${label}: ${error}`));
    const shot = name =>
      target.screenshot({
        path: join(
          artifacts,
          `settings-${process.argv[2]}-${label}-${name}.png`
        )
      });
    const settle = () =>
      target.evaluate(
        () =>
          new Promise(resolve => {
            requestAnimationFrame(() =>
              requestAnimationFrame(() => requestAnimationFrame(resolve))
            );
          })
      );
    const read = () => target.evaluate(() => window.settingsFrames.splice(0));
    const dialog = target.getByRole('dialog', {name: 'App settings'});
    const gear = button(target, 'App settings');
    const trigger = target.locator('[popovertarget="app-family"]');
    const menu = target.locator('#app-family');
    const effort = target.locator('#app-effort');
    const modelStatus = target.locator('#app-model-status');
    const follow = target.getByRole('switch', {name: 'Use system setting'});
    const open = () => gear.click();
    const close = async () => {
      await target.locator('#app-back').click();
      await dialog.waitFor({state: 'hidden'});
    };
    const pick = name => menu.getByRole('radio', {name, exact: true}).check();
    const whenSaved = () =>
      eventually(
        async () => (await menu.getAttribute('aria-disabled')) === 'false',
        'Expected model autosave'
      );
    const whenLabel = name =>
      target
        .locator('#app-family-current')
        .getByText(name, {exact: true})
        .waitFor();

    await monitor(target);
    await target.emulateMedia({colorScheme: 'light'});
    await target.goto(`${origin}/#/topics`);
    await target.getByText('Fixture Matrix topic', {exact: true}).waitFor();
    await target.evaluate(() => document.fonts.ready);
    holdModel = Promise.withResolvers();
    const coldReply = holdModel.promise;
    await open();
    const {frame, send} = await waitReply(coldReply, `${label} cold open`);
    const sonnet = frame.result.families.find(family => family.id === 'sonnet');
    assert.ok(
      sonnet?.levels.includes('low'),
      JSON.stringify(frame.result.families)
    );
    // A real pointer press even if the cold control is disabled.
    const {x, y, width, height} = await trigger.boundingBox();
    const method =
      process.argv[2] === 'phone'
        ? target.touchscreen.tap.bind(target.touchscreen)
        : target.mouse.click.bind(target.mouse);
    await method(x + width / 2, y + height / 2);
    await settle();
    await target.waitForFunction(() => {
      const status = document.getElementById('app-model-status');
      return status.textContent && !status.querySelector('.sr');
    });
    await shot('cold-pending');
    const coldPending = await read();
    send();
    await target.waitForFunction(
      () => !document.getElementById('app-model-status').textContent
    );
    await settle();
    await shot('cold-ready');
    const coldReady = await read();
    if (await menu.evaluate(el => el.matches(':popover-open')))
      await trigger.click();
    await trigger.press('Enter');
    await pick('Claude Sonnet');
    await whenSaved();
    await read();
    if (await menu.evaluate(el => el.matches(':popover-open')))
      await trigger.press('Enter');
    holdSave = Promise.withResolvers();
    const saveReply = holdSave.promise;
    await effort.focus();
    await effort.press('l');
    const saved = await saveReply;
    assert.deepEqual(saved.frame.result.app_default, ['sonnet', 'low']);
    if (label === 'after') {
      await effort.press('ArrowDown');
      assert.equal(await effort.inputValue(), 'low');
    }
    await settle();
    await shot('effort-saving');
    const saving = await read();
    saved.send();
    await whenSaved();
    await close();
    await read();

    holdModel = Promise.withResolvers();
    const warmReply = holdModel.promise;
    await open();
    const warm = await warmReply;
    await trigger.press('Enter');
    await settle();
    await shot('reopen-pending');
    const warmPending = await read();
    warm.send();
    await settle();
    await shot('reopen-ready');
    const warmReady = await read();
    await whenLabel('Claude Sonnet');
    assert.equal(await effort.inputValue(), 'low');
    if (await menu.evaluate(el => el.matches(':popover-open')))
      await target.keyboard.press('Escape');

    await follow.press('Space');
    assert.equal(await follow.getAttribute('aria-checked'), 'true');
    await target.getByRole('radio', {name: 'Lilac', exact: true}).check();
    assert.equal(
      await target.locator('html').getAttribute('data-palette'),
      'lilac'
    );
    await follow.press('Space');
    assert.equal(
      await target.locator('html').getAttribute('data-palette'),
      'electric'
    );

    const jobs = target.locator('#scheduled-jobs summary');
    const jobsStatus = target.locator('#scheduled-jobs-status');
    const timings = target.locator('#send-diagnostics summary').first();
    await jobs.click();
    await jobsStatus.getByText('No scheduled jobs.', {exact: true}).waitFor();
    await jobs.click();
    await timings.click();
    await target
      .getByText('No send timings yet. Send a message to start.')
      .waitFor();
    await timings.press('Enter');
    await settle();
    await read();
    const delayJobs = Promise.withResolvers();
    const jobsReachedStock = Promise.withResolvers();
    await target.route(
      '**/api/scheduled-jobs',
      async route => {
        const response = await route.fetch();
        jobsReachedStock.resolve();
        await delayJobs.promise;
        await route.fulfill({response}).catch(() => {});
      },
      {times: 1}
    );
    await jobs.press('Enter');
    await jobsReachedStock.promise;
    await settle();
    const jobsPending = await read();
    delayJobs.resolve();
    await jobsStatus.getByText('No scheduled jobs.', {exact: true}).waitFor();
    await jobs.press('Enter');
    await timings.press('Enter');
    await settle();
    const timingsReopen = await read();
    assert.equal(
      await timings.evaluate(el => document.activeElement === el),
      true
    );
    await timings.press('Enter');

    // Replay the latest real stock response within the short visual grace.
    await close();
    await target.reload();
    await target.getByText('Fixture Matrix topic', {exact: true}).waitFor();
    holdModel = {...Promise.withResolvers(), result: warm.frame.result};
    const fastReply = holdModel.promise;
    await open();
    const fast = await waitReply(fastReply, `${label} fast cold open`);
    await target.waitForFunction(() => window.settingsFrames.length > 0);
    fast.send();
    await whenLabel('Claude Sonnet');
    await settle();
    assert.equal(await effort.inputValue(), 'low');
    const coldFast = await read();

    await close();
    holdModel = Promise.withResolvers();
    const failedReply = holdModel.promise;
    await open();
    const failed = await failedReply;
    failed.send({
      jsonrpc: '2.0',
      id: failed.frame.id,
      error: {code: -32000, message: 'model options unavailable'}
    });
    await modelStatus
      .getByText('Couldn’t check signed-in providers.', {exact: false})
      .waitFor();
    if (label === 'after') await whenLabel('Claude Sonnet');
    await close();
    await read();

    holdModel = Promise.withResolvers();
    const retryReply = holdModel.promise;
    await open();
    const retry = await retryReply;
    await settle();
    await shot('retry-pending');
    const retryPending = await read();
    retry.send();
    await target.waitForFunction(
      () => !document.getElementById('app-model-status').textContent
    );
    await settle();
    const retryReady = await read();

    if (label === 'after') {
      await close();
      holdModel = Promise.withResolvers();
      const changedReply = holdModel.promise;
      await open();
      const changed = await changedReply;
      await trigger.press('Enter');
      changed.frame.result.families = changed.frame.result.families.filter(
        family => family.id !== 'sonnet'
      );
      changed.send();
      await settle();
      await whenLabel('Claude Sonnet');
      assert.equal(
        await target.evaluate(() => document.activeElement.value),
        'sonnet'
      );
      await target.keyboard.press('Escape');
      await whenLabel('Saved family unavailable');
      assert.equal(
        await effort.locator('option:checked').textContent(),
        'Saved level unavailable'
      );
      await close();
      await open();
      await whenLabel('Claude Sonnet');
      await close();
      await target.reload();
      await target.getByText('Fixture Matrix topic', {exact: true}).waitFor();
      await open();
      await whenLabel('Claude Sonnet');
      assert.equal(await effort.inputValue(), 'low');
      await close();

      await read();
      holdModel = Promise.withResolvers();
      const closedReply = holdModel.promise;
      await open();
      const closed = await closedReply;
      await close();

      holdModel = Promise.withResolvers();
      const staleReply = holdModel.promise;
      await open();
      const stale = await staleReply;
      closed.frame.result.app_default = ['', ''];
      closed.send();
      await settle();
      await whenLabel('Claude Sonnet');
      await trigger.press('Enter');
      await pick('Hermes default');
      await whenSaved();
      stale.send();
      await settle();
      await whenLabel('Hermes default');
      assert.equal(await effort.inputValue(), '');
    }
    assert.equal(
      await dialog
        .locator(
          '#incidents-attention, #incidents, #incident-push, #incident-page'
        )
        .count(),
      0
    );
    const evidence = {
      coldPending,
      coldReady,
      coldFast,
      retryPending,
      retryReady,
      saving,
      warmPending,
      warmReady,
      jobsPending,
      timingsReopen
    };
    await writeFile(
      join(artifacts, `settings-${process.argv[2]}-${label}-frames.json`),
      JSON.stringify(evidence, null, 2)
    );

    if (label === 'before') {
      await trigger.click();
      await pick('Hermes default');
      await whenSaved();
    }
    await close();
    assert.equal(
      await gear.evaluate(el => document.activeElement === el),
      true
    );
    return evidence;
  };

  if (matched === '1') {
    const baseline = await context.newPage();
    try {
      await scenario(baseline, 'before');
    } finally {
      await baseline.close();
    }
    const released = await fetch(
      `${process.env.CHANNELS_TEST_MODEL}/wings-release/candidate`
    );
    assert.equal(released.status, 204);
    await eventually(async () => {
      try {
        return (await context.request.get(`${origin}/api/auth/me`)).ok();
      } catch {
        return false;
      }
    }, 'Candidate proxy serves the same signed-in origin');
  }
  const evidence = await scenario(page, 'after');
  const {
    coldPending,
    coldReady,
    coldFast,
    retryPending,
    retryReady,
    saving,
    warmPending,
    warmReady,
    jobsPending,
    timingsReopen
  } = evidence;
  assert.ok(
    coldPending.length &&
      coldReady.length &&
      warmPending.length &&
      warmReady.length
  );
  assert.ok(
    coldPending.every(
      frame =>
        frame.triggerDisabled &&
        !frame.popover &&
        frame.family === '' &&
        !frame.effort &&
        frame.modelStatus === 'Checking signed-in providers…'
    )
  );
  assert.equal(coldPending.at(-1).focus, 'app-family');
  assert.equal(coldPending[0].paintedStatus, '');
  assert.equal(
    coldPending.at(-1).paintedStatus,
    'Checking signed-in providers…'
  );
  const fastPending = coldFast.filter(frame => frame.triggerDisabled);
  const fastReady = coldFast.find(frame => !frame.triggerDisabled);
  assert.ok(fastPending.length && fastReady);
  assert.ok(fastReady.now - fastPending[0].now < 150);
  assert.ok(fastPending.every(frame => !frame.family && !frame.effort));
  assert.ok(coldFast.every(frame => !frame.paintedStatus));
  assert.ok(retryPending.length && retryReady.length);
  assert.ok(
    [...retryPending, ...retryReady].every(
      frame =>
        !frame.modelStatus &&
        frame.family === 'Claude Sonnet' &&
        frame.effort === 'Low'
    )
  );
  assert.ok(coldReady.every(frame => frame.focus === 'app-family'));
  if (process.argv[2] === 'phone')
    assert.equal(
      new Set([...coldPending, ...coldReady].map(frame => frame.triggerColor))
        .size,
      1
    );
  assert.equal(
    new Set([...coldPending, ...coldReady].map(frame => frame.appearanceY))
      .size,
    1
  );
  assert.ok(
    warmPending.every(
      frame =>
        frame.family === 'Claude Sonnet' &&
        frame.effort === 'Low' &&
        !frame.triggerDisabled
    )
  );
  assert.ok(
    warmReady.every(frame => frame.popover && frame.focus === 'sonnet')
  );
  const savingLow = saving.filter(frame => frame.effort === 'Low');
  assert.ok(savingLow.length);
  assert.ok(
    savingLow.every(
      frame => frame.focus === 'app-effort' && !frame.effortDisabled
    )
  );
  assert.ok(jobsPending.some(frame => frame.jobs !== null));
  assert.ok(
    jobsPending.every(
      frame => frame.jobs === null || frame.jobs === 'No scheduled jobs.'
    )
  );
  assert.ok(timingsReopen.some(frame => frame.timings !== null));
  assert.ok(
    timingsReopen.every(
      frame =>
        frame.timings === null ||
        frame.timings.startsWith('No send timings yet.')
    )
  );
  return {
    coldFrames: coldPending.length,
    warmFrames: warmPending.length,
    resolvedFrames: warmReady.length
  };
});
