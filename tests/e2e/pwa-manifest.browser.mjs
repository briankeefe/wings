import assert from 'node:assert/strict';
import {origin, run} from './browser.mjs';

await run('pwa-manifest', async ({context, page}) => {
  const session = (await context.cookies(origin)).find(cookie =>
    /^hermes_session_at(?:_|$)/.test(cookie.name)
  );
  assert.ok(session, 'Stock Webapp login did not set a session cookie');

  const cdp = await context.newCDPSession(page);
  const [response, {manifest, errors}] = await Promise.all([
    page.waitForResponse(`${origin}/manifest.webmanifest`),
    page.goto(origin).then(() => cdp.send('Page.getAppManifest'))
  ]);
  const cookie = await response.request().headerValue('cookie');
  assert.ok(
    cookie?.split('; ').includes(`${session.name}=${session.value}`),
    'Chromium omitted the signed-in session cookie from the manifest request'
  );
  assert.equal(response.status(), 200);
  assert.deepEqual(errors, []);
  assert.equal(manifest.name, 'Wings');
  assert.equal(manifest.display, 'kStandalone');
  return {
    credentialedManifest: true,
    name: manifest.name,
    display: manifest.display
  };
});
