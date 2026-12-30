import assert from 'node:assert/strict';
import {readFile, rename, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {
  attachmentPicker,
  button,
  createTopic,
  draft,
  eventually,
  origin,
  run,
  status
} from './browser.mjs';

await run('topic-delete', async ({context, page, screenshot}) => {
  const fixture = process.env.CHANNELS_TEST_FIXTURE;
  const registry = new DatabaseSync(join(fixture, 'topics.sqlite'));
  const stock = new DatabaseSync(join(fixture, 'profile/state.db'), {
    readOnly: true
  });
  const row = title =>
    registry.prepare('SELECT * FROM topics WHERE title=?').get(title);
  const related = (table, id) =>
    registry.prepare(`SELECT * FROM ${table} WHERE topic=?`).all(id);
  const listing = () => page.waitForURL(`${origin}/#/topics`);
  const openSettings = async () => {
    await status(page, 'Ready');
    await button(page, 'Topic actions').click();
    await button(page, 'Topic settings').click();
  };
  const openDelete = () => button(page, 'Delete topic').click();
  const confirm = () => button(page, 'Confirm').click();
  const caption = 'Keep this Hermes transcript and image';
  await createTopic(page, 'Disposable topic');
  const bookmark = page.url(),
    {id} = row('Disposable topic');
  const other = row('Fixture Matrix topic');
  const importedBookmark = `${origin}/#/chat/${other.id}`;
  registry
    .prepare(
      "INSERT INTO scheduled_unread(topic,event,stamp,seen) VALUES (?, 'reply:4', 1, 0), (?, 'reply:5', 1, 0)"
    )
    .run(id, other.id);
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRkcAAAAASUVORK5CYII=',
    'base64'
  );
  await draft(page).fill(caption);
  const picker = await attachmentPicker(page, 'Photos');
  await picker.setFiles({name: 'kept.png', mimeType: 'image/png', buffer: png});
  await button(page, 'Send').click();
  const image = page.locator('#thread article[data-role=user] img');
  await eventually(
    () => image.evaluateAll(images => images[0]?.naturalWidth),
    'The sent image should load'
  );
  await status(page, 'Ready');
  const [{segment}] = related('segments', id);
  const transcript = () =>
    stock
      .prepare('SELECT * FROM messages WHERE session_id=? ORDER BY id')
      .all(segment);
  const messages = transcript();
  assert.ok(
    messages.some(
      message => message.role === 'user' && message.content.includes(caption)
    )
  );
  const peer = await context.newPage();
  await peer.goto(bookmark);
  await status(peer, 'Ready');
  // The sender keeps its local blob. Check retention using the saved URL.
  const media = await peer
    .locator('#thread article[data-role=user] img')
    .evaluate(el => el.src);
  assert.ok(media.startsWith(`${origin}/media/inputs/`));

  const pinned = page.getByRole('heading', {name: 'Pinned', exact: true});
  await status(page, 'Ready');
  await button(page, 'Topic actions').click();
  await button(page, 'Pin topic').click();
  const back = button(page, 'Back to Topics');
  if (await back.isVisible()) await back.click();
  await pinned.waitFor();
  if (page.url() !== bookmark) await page.goto(bookmark);
  await openSettings();
  await page
    .getByRole('textbox', {name: 'Instructions'})
    .fill('Keep fixture notes.');
  await page.getByRole('heading', {name: 'Topic settings'}).click();
  await eventually(
    () => related('topic_instructions', id).length === 1,
    'Instructions autosaved'
  );
  const deleteButton = button(page, 'Delete topic');
  await deleteButton.scrollIntoViewIfNeeded();
  const destructiveButton = await deleteButton.elementHandle();
  const [outline, background] = await destructiveButton.evaluate(el => {
    const style = getComputedStyle(el);
    return [style.borderTopColor, style.backgroundColor];
  });
  assert.equal(background, 'rgba(0, 0, 0, 0)', 'Delete should start outlined');
  await screenshot('outlined');
  await openDelete();
  await button(page, 'Confirm').waitFor();
  assert.equal(await destructiveButton.textContent(), 'Confirm');
  assert.equal(
    await destructiveButton.evaluate(
      el => getComputedStyle(el).backgroundColor
    ),
    outline
  );
  await screenshot('filled');
  assert.match(
    await page.locator('#delete-topic-note').innerText(),
    /Disposable topic.*Hermes conversations, transcripts, and files stay intact/
  );
  assert.equal(
    await button(page, 'Cancel').evaluate(el => el === document.activeElement),
    true
  );
  await button(page, 'Cancel').click();
  assert.equal(await page.locator('#delete-topic-details').isVisible(), false);
  assert.equal(
    await deleteButton.evaluate(el => el === document.activeElement),
    true
  );
  assert.equal(await page.locator('#topic-settings').isVisible(), true);
  assert.equal(page.url(), bookmark);
  assert.equal(row('Disposable topic').id, id);
  await deleteButton.dblclick();
  await button(page, 'Confirm').waitFor();
  assert.equal(
    row('Disposable topic').id,
    id,
    'A double-click must not confirm deletion'
  );
  await button(page, 'Cancel').click();

  registry.exec(`CREATE TRIGGER fail_delete BEFORE DELETE ON topics WHEN old.id='${id}'
    BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END`);
  await openDelete();
  await confirm();
  await page
    .getByText('Couldn’t delete this topic. Try again.', {exact: true})
    .waitFor();
  await screenshot('failure-message');
  assert.equal(page.url(), bookmark);
  assert.equal(related('segments', id).length, 1);
  assert.equal(related('scheduled_unread', id).length, 1);
  assert.equal(related('topic_instructions', id).length, 1);
  assert.equal(
    registry.prepare('SELECT id FROM deleted_topics WHERE id=?').get(id),
    undefined
  );
  registry.exec('DROP TRIGGER fail_delete');

  await confirm();
  await listing();
  await peer.waitForURL(`${origin}/#/topics`);
  assert.equal(row('Disposable topic'), undefined);
  await pinned.waitFor({state: 'hidden'});
  for (const table of [
    'segments',
    'topic_instructions',
    'topic_models',
    'topic_emoji',
    'scheduled_unread'
  ]) {
    assert.deepEqual(related(table, id), []);
  }
  assert.deepEqual(row('Fixture Matrix topic'), other);
  assert.equal(related('scheduled_unread', other.id)[0].event, 'reply:5');
  assert.ok(stock.prepare('SELECT id FROM sessions WHERE id=?').get(segment));
  assert.deepEqual(transcript(), messages);
  const retainedMedia = await context.request.get(media);
  assert.equal(retainedMedia.status(), 200);
  assert.deepEqual(await retainedMedia.body(), png);
  await page.goto(bookmark);
  await listing();

  await page.goto(importedBookmark);
  await openSettings();
  await openDelete();
  await confirm();
  await listing();
  const indexPath = join(fixture, 'matrix.json');
  const index = JSON.parse(await readFile(indexPath, 'utf8'));
  index.generated_at = Date.now() / 1000;
  index.topics[0].name = 'Reprojected deleted import';
  index.topics.push({thread: 9, name: 'New projected topic'});
  await writeFile(`${indexPath}.next`, JSON.stringify(index));
  await rename(`${indexPath}.next`, indexPath);
  await page.goto(importedBookmark);
  await listing();
  await page.getByText('New projected topic', {exact: true}).waitFor();
  assert.equal(
    registry.prepare('SELECT id FROM topics WHERE thread=8').get(),
    undefined
  );
  assert.equal(related('scheduled_unread', other.id).length, 0);
  registry.close();
  stock.close();
  return {
    cancel: 'Settings and topic retained',
    failure: 'Real SQLite failure rolled back; retry succeeded',
    persistence: 'Peer, old bookmarks, and updated import checked',
    ownership: 'Hermes session, transcript and image preserved'
  };
});
