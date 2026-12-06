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
  if (/\bMEDIA:|::preview\b|@file:|\bfile:/i.test(line)) return false;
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
