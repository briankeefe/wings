import markdownit from './markdown-it.mjs';

const markdown = markdownit({html: false, breaks: true});
markdown.validateLink = value => {
  if (!/^https?:\/\//i.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch {
    return false;
  }
};
markdown.renderer.rules.link_open = (tokens, i, options, _env, renderer) => {
  tokens[i].attrSet('rel', 'noreferrer');
  tokens[i].attrSet('target', '_blank');
  return renderer.renderToken(tokens, i, options);
};
// Only separately verified Channels attachments may create media elements.
markdown.renderer.rules.image = (tokens, i) =>
  markdown.utils.escapeHtml(tokens[i].content);

// Markdown-it emits inline alignment styles by default, which the app CSP blocks.
for (const rule of ['th_open', 'td_open']) {
  markdown.renderer.rules[rule] = (tokens, i, options, _env, renderer) => {
    const cell = tokens[i];
    const style = cell.attrIndex('style');
    if (style !== -1) {
      const alignment = cell.attrs
        .splice(style, 1)[0][1]
        .slice('text-align:'.length);
      cell.attrSet('class', `align-${alignment}`);
    }
    if (rule === 'th_open') cell.attrSet('scope', 'col');
    return renderer.renderToken(tokens, i, options);
  };
}

export function isQuotableReplyLine(line) {
  return (
    isQuotableText(line) &&
    (!line.includes('&') || isQuotableText(markdown.utils.unescapeAll(line)))
  );
}

function isQuotableText(line) {
  if (
    /\bMEDIA:|::preview\b|@(?:file|image):|\bfile:|\[\[(?:as_document|audio_as_voice)\]\]|\[SILENT\]/i.test(
      line
    )
  )
    return false;
  const path = /[/\\]\S/;
  if (!path.test(line)) return true;
  // Ignore validated web URL spans, not paths elsewhere on the same line.
  let start = 0;
  for (const link of markdown.linkify.match(line) ?? []) {
    if (link.raw.includes('\\') || !markdown.validateLink(link.raw)) continue;
    if (path.test(line.slice(start, link.index + 1))) return false;
    start = link.lastIndex;
  }
  return !path.test(line.slice(start));
}

export function renderReplyMarkdown(text) {
  return markdown.render(text);
}

export function actionableReply(text) {
  const lines = text
    .split(/\r\n?|\n/)
    .map(line => (isQuotableReplyLine(line) ? line : null));
  const env = {};
  const tokens = markdown.parse(text, env);
  let row;
  for (const [i, token] of tokens.entries()) {
    if (token.type === 'fence' || token.type === 'code_block') {
      // Only the code itself, not the language hint or either fence. The
      // closing fence may be absent, so count the rendered content lines.
      const start = token.map[0] + Number(token.type === 'fence');
      const count =
        token.content.split('\n').length - Number(token.content.endsWith('\n'));
      token.attrSet('data-reply-lines', `${start}:${start + count}`);
      continue;
    }
    // Markdown-it maps table rows rather than individual cells.
    if (token.type === 'tr_open') row = token;
    if (token.type !== 'inline') continue;
    const [start, end] = token.map ?? row.map;
    // Tight lists omit the paragraph element. Mark its list item instead.
    const block = !token.map
      ? row
      : tokens[i - 1].hidden
        ? tokens[i - 2]
        : tokens[i - 1];
    block.attrSet('data-reply-lines', `${start}:${end}`);

    // Check visible text too: Markdown can split a directive across inline tags.
    if (!/[:&\[]/.test(token.content)) continue;
    const visible = token.children
      .map(child =>
        child.type === 'softbreak' || child.type === 'hardbreak'
          ? '\n'
          : child.content
      )
      .join('');
    if (visible === token.content) continue;
    const rendered = visible.split('\n');
    if (rendered.length !== end - start) {
      if (!isQuotableText(visible)) lines.fill(null, start, end);
    } else {
      rendered.forEach((line, index) => {
        if (!isQuotableText(line)) lines[start + index] = null;
      });
    }
  }
  const eligible = lines.filter(line => line !== null);
  return {
    html: markdown.renderer.render(tokens, markdown.options, env),
    safe: eligible.join('\n').trim(),
    omitted: lines.length - eligible.length,
    lines
  };
}

export function replyExcerpt(text) {
  return text.length > 500
    ? `${text
        .slice(0, 500)
        .replace(/[\uD800-\uDBFF]$/, '')
        .trimEnd()}…`
    : text;
}
