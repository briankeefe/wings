import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  actionableReply,
  isQuotableReplyLine,
  renderReplyMarkdown,
  replyExcerpt
} from '../src/reply-markdown.mjs';

test('formats assistant Markdown without loading remote media or rendering raw HTML', () => {
  const html = renderReplyMarkdown(
    [
      '## Status',
      '',
      '- **Done**',
      '',
      '[Guide](https://example.org/docs)',
      '',
      '```js',
      'const a = "<tag>";',
      '```',
      '',
      '<iframe src="https://example.org"></iframe>',
      '',
      '![A remote photo](https://example.org/photo.png)',
      '',
      '[unsafe](javascript:alert%281%29) [internal](/auth/logout) [invalid](https://name:pw@example.org)'
    ].join('\n')
  );
  assert.match(html, /<h2>Status<\/h2>/);
  assert.match(html, /<ul>\s*<li><strong>Done<\/strong><\/li>/);
  assert.match(
    html,
    /<a href="https:\/\/example\.org\/docs" rel="noreferrer" target="_blank">Guide<\/a>/
  );
  assert.match(
    html,
    /<pre><code class="language-js">const a = &quot;&lt;tag&gt;&quot;/
  );
  assert.match(html, /&lt;iframe/);
  assert.match(html, /A remote photo/);
  assert.equal((html.match(/<a\b/g) ?? []).length, 1);
  assert.doesNotMatch(html, /<(?:img|iframe)\b/);
});

test('keeps table alignment under the app CSP without inline styles', () => {
  const html = renderReplyMarkdown(
    '| Item | Count | State |\n| :--- | ---: | :---: |\n| Test | 42 | Pass |'
  );
  assert.ok(html.includes('<th class="align-right" scope="col">Count</th>'));
  assert.ok(html.includes('<td class="align-left">Test</td>'));
  assert.ok(html.includes('<td class="align-right">42</td>'));
  assert.ok(html.includes('<td class="align-center">Pass</td>'));
  assert.doesNotMatch(html, /style=/);
});

test('retains web links but excludes lines containing local paths or internal directives', () => {
  const link = '[Guide](https://example.org/docs/field_(north)?format=pdf)';
  assert.equal(isQuotableReplyLine(link), true);
  for (const line of [
    `${link} /private/report.txt`,
    String.raw`C:\private\report.txt ${link}`,
    `@file:${link}`,
    '[Local](/private/report.txt)',
    '[Malformed](http:///private/report.txt)',
    '[Credentialed](https://user:password@example.org/docs)'
  ]) {
    assert.equal(isQuotableReplyLine(line), false, line);
  }
});

test('copy and targeted quotes use only eligible source lines, even across markup', () => {
  const opening = 'Project background. '.repeat(52);
  const final = '**Decision:** use the [guide](https://example.org/guide).';
  const {safe, lines, omitted} = actionableReply(
    [
      opening,
      '',
      'Step 2: `src/proxy.py`',
      'Step 3: src&#47;proxy.py',
      'M**EDIA**:private',
      '',
      final
    ].join('\n')
  );
  assert.equal(omitted, 3);
  assert.equal(safe, `${opening}\n\n\n${final}`);
  assert.doesNotMatch(replyExcerpt(safe), /Decision/);
  assert.equal(replyExcerpt(lines.at(-1)), final);
  assert.equal(replyExcerpt('a'.repeat(499) + '𐐀'), 'a'.repeat(499) + '…');
  const table = actionableReply(
    'Item | State\n---|---\nM**EDIA**:private | done'
  );
  assert.equal(table.safe, 'Item | State\n---|---');
});
