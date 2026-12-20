import assert from 'node:assert/strict';
import {button, createTopic, draft, run, status} from './browser.mjs';

await run('tool-labels', async ({page, screenshot}) => {
  await createTopic(page, 'Tool labels');
  const live = page.locator('.tool-live');
  const comet = page.locator('#reply-comet');
  const traces = page.locator('details.tool-trace');
  const checkRows = async (trace, labels) => {
    assert.equal(await trace.getAttribute('open'), null);
    await trace.locator('summary').click();
    assert.deepEqual(
      (await trace.getByRole('listitem').allTextContents()).map(text =>
        text.trim()
      ),
      labels
    );
    const summary = trace.locator('summary');
    assert.equal(
      await summary
        .getByText(labels.length === 1 ? '1 call' : '4 calls', {exact: true})
        .isVisible(),
      true
    );
    assert.doesNotMatch(await summary.innerText(), /\bfailed\b/i);
  };
  const scenarios = [
    ['Check the image', 'Analyzing an image…', ['Analyze image'], 'vision'],
    [
      'Find calendar events',
      'Using Calendar find events…',
      ['Use tool', 'Calendar find events ×2', 'Calendar find events'],
      'custom'
    ]
  ];
  for (const [prompt, label, labels, name] of scenarios) {
    await draft(page).fill(prompt);
    await button(page, 'Send').click();
    await status(page, label);
    assert.equal(await live.innerText(), label);
    assert.equal(await live.getAttribute('aria-hidden'), 'true');
    assert.equal(
      await page.getByRole('status').filter({hasText: label}).count(),
      1
    );
    assert.equal(await comet.isVisible(), true);
    await screenshot(`${name}-live`);
    assert.equal(
      (
        await fetch(`${process.env.CHANNELS_TEST_MODEL}/release-reply`, {
          method: 'POST'
        })
      ).status,
      204
    );
    await status(page, 'Ready');
    await checkRows(traces.last(), labels);
    assert.equal(await live.count(), 0);
    assert.equal(await comet.isVisible(), false);
    assert.doesNotMatch(
      await page.locator('#thread').textContent(),
      /vision_analyze|mcp__|Private fixture (argument|output)/
    );
    await screenshot(`${name}-history`);
  }
  await page.reload();
  await status(page, 'Ready');
  assert.equal(await traces.count(), scenarios.length);
  for (const [i, [, , labels]] of scenarios.entries())
    await checkRows(traces.nth(i), labels);
});
