import {labelsForTool} from './hermes-client.js';
import {
  actionableReply,
  renderReplyMarkdown,
  replyExcerpt
} from './reply-markdown.mjs';

const $ = selector => document.querySelector(selector);
const screen = $('.screen'),
  conversation = $('.conversation'),
  feed = $('#feed'),
  thread = $('#thread');
const returnPlace = $('#return-place'),
  jumpLatest = $('#jump-latest');
const workspace = $('#workspace'),
  find = $('#find'),
  keyword = $('#keyword'),
  results = $('#results');
const search = $('#search'),
  files = $('#files'),
  preview = $('#image-preview'),
  imageContent = $('#image-content');
const topicsBack = $('#topics-back'),
  dismiss = $('#dismiss');
// Allow a desktop rail and two readable columns before splitting the workspace.
const wide = matchMedia('(min-width: 65rem) and (min-height: 38rem)');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
reducedMotion.addEventListener('change', () => {
  if (!reducedMotion.matches) return;
  for (const animation of thread.getAnimations({subtree: true})) {
    if (animation.id === 'message-arrival') animation.cancel();
  }
});
let page,
  opener,
  match,
  query,
  loaded,
  restoreScroll,
  rows = new Map(),
  attachments = new Map();
let bottomPosition,
  followPaused = false,
  newestRow = 0;
let optimisticRows = new Map(),
  settledImageRow;
let sendAnchor,
  sendRoom = 0;
let unreadAnchor;
let offeredPlace, hiddenPlace, readWatch, positionFrame;
let scheduledTimeFormat;
const arrivalOffset = 20;

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}
function button(className, text, action) {
  const element = node('button', className, text);
  element.type = 'button';
  element.onclick = action;
  return element;
}
function say(text) {
  const status = $('#work-status');
  if (status.textContent !== text) status.textContent = text;
}
function fileURL(raw) {
  if (!raw) return null;
  try {
    const url = new URL(raw, location.href);
    return url.origin === location.origin &&
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}
const inputImagePath =
  /^\/media\/inputs\/([a-f0-9]{32})\/[a-f0-9]{64}\/([a-z0-9_.-]+)$/;

function exactImageEcho({message: pending, images}, message) {
  return (
    images?.length &&
    images.length === message.files.length &&
    images.length === pending.uploadedImages?.length &&
    images.every(({type}, i) => {
      const file = message.files[i];
      if (typeof file?.url !== 'string') return false;
      const path = inputImagePath.exec(file.url);
      return (
        file.type === type &&
        path?.[1] === pending.submissionId &&
        path[2] === pending.uploadedImages[i]
      );
    })
  );
}

function releaseImages(images, discard = true) {
  for (const image of images ?? []) {
    if (
      discard &&
      preview.open &&
      imageContent.firstElementChild?.getAttribute('src') === image.url
    )
      preview.close();
    URL.revokeObjectURL(image.url);
    image.url = null;
  }
}
function fileLink(file, url, label = file.name || 'Download attachment') {
  const link = node('a', 'attachment-link', label);
  link.href = url;
  link.download = '';
  return link;
}
function image(file, url, loading) {
  const img = node('img');
  img.alt = file.name || 'Image attachment';
  img.loading = loading;
  img.decoding = 'async';
  img.src = url;
  return img;
}
function video(file, url) {
  const player = node('video');
  player.controls = player.playsInline = true;
  player.preload = 'metadata';
  player.setAttribute('aria-label', file.name);
  player.addEventListener(
    'error',
    () => {
      player.replaceWith(
        node('p', 'file-note', 'Playback unavailable.'),
        fileLink(file, url)
      );
    },
    {once: true}
  );
  player.src = url;
  return player;
}
function showImage(file, url) {
  const img = image(file, url, 'eager');
  img.addEventListener(
    'error',
    () => img.replaceWith(node('p', 'file-note', 'Image unavailable.')),
    {once: true}
  );
  imageContent.replaceChildren(img);
  $('#image-caption').textContent = file.name || 'Image attachment';
  preview.showModal();
}
preview.addEventListener('close', () => {
  if (!preview.open) imageContent.replaceChildren();
});

function thumbnail(file, url, local) {
  const thumb = button('thumb', '', () => {
    const source = local ? (local.url ?? local.savedURL) : url;
    if (source) showImage(file, source);
  });
  const img = image(file, url, local ? 'eager' : 'lazy');
  img.addEventListener(
    'error',
    () => thumb.replaceWith(node('p', 'file-note', 'Image unavailable.')),
    {once: true}
  );
  thumb.append(img);
  return thumb;
}

async function copyText(value, status, success = 'Copied') {
  status.textContent = '';
  try {
    await navigator.clipboard.writeText(value);
    status.textContent = success;
  } catch {
    status.textContent = 'Copy unavailable';
  }
}

function replyProse(html, cached) {
  const prose = node('div', 'reply-copy');
  prose.innerHTML = html;
  if (cached)
    for (const link of prose.querySelectorAll('a[href]'))
      link.removeAttribute('href');
  for (const code of prose.querySelectorAll('pre > code')) {
    const pre = code.parentElement;
    const language = code.className.startsWith('language-')
      ? code.className.slice(9)
      : '';
    const bar = node('div', 'reply-code-bar');
    bar.append(
      node(
        'span',
        'reply-code-language',
        /^(?:sh|bash|shell)$/i.test(language) ? 'Shell' : language || 'Text'
      )
    );
    if (!cached) {
      const status = node('span', 'reply-code-status');
      status.setAttribute('role', 'status');
      const copy = button('reply-code-copy', 'Copy', () =>
        copyText(code.textContent, status)
      );
      bar.append(status, copy);
    }
    const block = node('div', 'reply-code');
    pre.replaceWith(block);
    block.append(bar, pre);
  }
  for (const table of prose.querySelectorAll('table')) {
    for (const header of table.tHead.rows[0].cells) {
      const cells = Array.from(table.rows, row => row.cells[header.cellIndex]);
      if (
        cells.every(
          cell =>
            cell.textContent.trim().length <= 16 && !cell.querySelector('br')
        )
      ) {
        for (const cell of cells) cell.classList.add('compact-cell');
      }
    }
    const scroll = node('div', 'reply-table');
    table.replaceWith(scroll);
    scroll.append(table);
  }
  return prose;
}

export function liveToolLabel(message) {
  const call = message?.live && message.calls.at(-1);
  return call ? `${labelsForTool(call.name)[0]}…` : '';
}
function activityRow(message) {
  if (message.live) {
    const {calls} = message;
    const status = node('p', 'tool-trace tool-live');
    status.setAttribute('aria-hidden', 'true');
    const label = liveToolLabel(message);
    if (label && calls.at(-1).state === 'running') {
      const text = node('span', 'tool-wave');
      for (const [index, word] of label.split(' ').entries()) {
        if (index) text.append(' ');
        const part = node('span', '', word);
        part.style.animationDelay = `${index * 100}ms`;
        text.append(part);
      }
      status.append(text);
    } else status.textContent = label;
    return status;
  }
  const {groups} = message;
  const count = groups.reduce((total, group) => total + group.count, 0);
  const trace = node('details', 'tool-trace');
  const summary = node('summary');
  summary.append(
    node('span', 'tool-title', 'Tool activity'),
    node('span', 'tool-count', `${count} ${count === 1 ? 'call' : 'calls'}`)
  );
  const list = node('ol');
  list.setAttribute('role', 'list');
  for (const {label, count, unrecorded} of groups) {
    const item = node(
      'li',
      '',
      count > 1 ? `${label} ×${count} ` : `${label} `
    );
    if (unrecorded) item.append(node('span', '', 'No result recorded'));
    list.append(item);
  }
  trace.append(summary, list);
  return trace;
}

function sameMessage(a, b) {
  if (a.role === 'separator' || b.role === 'separator')
    return a.role === b.role && a.content === b.content;
  if (a.role === 'activity' || b.role === 'activity') {
    if (a.role !== b.role || a.live !== b.live) return false;
    if (a.live)
      return (
        a.calls.length === b.calls.length &&
        a.calls.every(
          (call, i) =>
            call.name === b.calls[i].name && call.state === b.calls[i].state
        )
      );
    return (
      a.groups.length === b.groups.length &&
      a.groups.every(({label, count, unrecorded}, i) => {
        const other = b.groups[i];
        return (
          label === other.label &&
          count === other.count &&
          unrecorded === other.unrecorded
        );
      })
    );
  }
  return (
    a.role === b.role &&
    a.cached === b.cached &&
    a.text === b.text &&
    a.editFence === b.editFence &&
    a.event === b.event &&
    a.timestamp === b.timestamp &&
    a.provisional === b.provisional &&
    a.optimistic === b.optimistic &&
    a.settled === b.settled &&
    a.files.length === b.files.length &&
    (a.fileNames?.length ?? 0) === (b.fileNames?.length ?? 0) &&
    (!a.fileNames || a.fileNames.every((name, i) => name === b.fileNames[i])) &&
    a.files.every(
      (file, i) =>
        file.url === b.files[i].url &&
        file.name === b.files[i].name &&
        file.type === b.files[i].type
    )
  );
}
function addMessageActions(article, {reply, edit}) {
  const prose = reply && article.querySelector('.reply-copy');
  const {safe, omitted, lines} = reply ?? {};
  const skipped = `${omitted} ${omitted === 1 ? 'line' : 'lines'}`;

  // Selection identifies the source passage, never the text to submit. Even
  // selecting a single word from a path must exclude its entire source line.
  function passage(start, end = start) {
    const first = start.closest('[data-reply-lines]');
    const last = end.closest('[data-reply-lines]');
    if (!first || !last) return '';
    const from = Number(first.dataset.replyLines.split(':')[0]);
    const to = Number(last.dataset.replyLines.split(':')[1]);
    return eligibleLines(from, to);
  }
  function eligibleLines(from, to) {
    return lines
      .slice(from, to)
      .filter(line => line !== null)
      .join('\n')
      .trim();
  }
  function selection() {
    if (!prose) return;
    const selected = getSelection();
    if (!selected || selected.isCollapsed) return;
    const range = selected.getRangeAt(0);
    if (!range.intersectsNode(prose)) return;
    const element = node => (node.nodeType === 1 ? node : node.parentElement);
    const start = element(range.startContainer);
    // Triple-click includes the next paragraph boundary, even outside the
    // message at the end of the feed. Only quote the mapped source block.
    const block = start.closest('[data-reply-lines]');
    if (
      block &&
      prose.contains(block) &&
      start.matches('pre > code') &&
      range.startContainer === range.endContainer &&
      range.startContainer.nodeType === Node.TEXT_NODE
    ) {
      const code = range.startContainer.data;
      const base = Number(block.dataset.replyLines.split(':')[0]);
      const line = offset =>
        base + code.slice(0, offset).split('\n').length - 1;
      return eligibleLines(
        line(range.startOffset),
        line(range.endOffset - 1) + 1
      );
    }
    if (
      block &&
      prose.contains(block) &&
      selected.toString().trim() === block.innerText.trim()
    )
      return passage(block);
    if (!prose.contains(range.commonAncestorContainer)) return '';
    return passage(start, element(range.endContainer));
  }
  let target;
  const actions = node('div', 'message-actions');
  const activate = button('sr message-actions-key', 'Message actions', () =>
    openAt(null, selection())
  );
  activate.setAttribute('aria-keyshortcuts', 'Shift+F10 ContextMenu');
  activate.setAttribute('aria-expanded', 'false');
  const popup = node('div', 'message-actions-popup');
  popup.popover = 'auto';
  popup.setAttribute('role', 'group');
  popup.setAttribute('aria-label', 'Message actions');
  popup.addEventListener('beforetoggle', event => {
    activate.setAttribute('aria-expanded', String(event.newState === 'open'));
    if (event.newState === 'closed') {
      target = undefined;
      popup.removeAttribute('style');
    }
  });
  if (edit) {
    const control = button('', 'Edit and resend', () => {
      popup.hidePopover();
      article.dispatchEvent(
        new CustomEvent('message-edit', {bubbles: true, detail: edit})
      );
    });
    control.autofocus = true;
    popup.append(control);
  } else {
    const status = node('span', 'message-copy-status');
    status.setAttribute('role', 'status');
    function action(label, icon, run) {
      const control = button('', label, run);
      control.insertAdjacentHTML(
        'afterbegin',
        `<svg class="icon" aria-hidden="true"><use href="#${icon}"/></svg>`
      );
      return control;
    }
    const doCopy = () => {
      target = undefined;
      void copyText(
        safe,
        status,
        omitted ? `Copied with ${skipped} omitted` : 'Copied'
      );
    };
    const doReply = () => {
      const text = target ?? selection() ?? safe;
      popup.hidePopover();
      target = undefined;
      if (!text) {
        status.textContent = 'This passage can’t be quoted.';
        return;
      }
      article.dispatchEvent(
        new CustomEvent('message-reply', {
          bubbles: true,
          detail: replyExcerpt(text)
        })
      );
    };
    const copy = action('Copy', 'i-copy', () => {
      popup.hidePopover();
      doCopy();
    });
    copy.autofocus = true;
    popup.append(copy, action('Reply', 'i-reply', doReply));
    if (omitted) {
      const hint = `Copy skips ${skipped}`;
      copy.setAttribute('aria-description', hint);
      popup.append(node('span', 'message-copy-status', hint));
    }
    const inline = node('div', 'message-actions-inline');
    inline.append(
      action('Copy', 'i-copy', doCopy),
      action('Reply', 'i-reply', doReply)
    );
    actions.append(inline, status);
    // Activating the inline buttons can collapse a native selection.
    actions.addEventListener('pointerdown', () => {
      if (!popup.matches(':popover-open')) target = selection();
    });
  }
  actions.prepend(activate, popup);
  article.append(actions);

  const nativeTarget = target =>
    target.closest(
      'a,button,input,select,textarea,label,summary,[contenteditable],video,audio,img,pre,code,.reply-code,.message-actions'
    );
  const selecting = () => getSelection()?.isCollapsed === false;
  const clamp = (value, min, max) => Math.max(min, Math.min(value, max));

  function openAt(point, passage, touch = false) {
    if (!actions.isConnected || !article.checkVisibility()) return;
    const frame = feed.getBoundingClientRect();
    const viewport = window.visualViewport;
    const vx = viewport?.offsetLeft ?? 0;
    const vy = viewport?.offsetTop ?? 0;
    const left = Math.max(frame.left, vx);
    const top = Math.max(frame.top, vy);
    const right = Math.min(frame.right, vx + (viewport?.width ?? innerWidth));
    const bottom = Math.min(
      frame.bottom,
      vy + (viewport?.height ?? innerHeight)
    );
    const edge = 6;
    if (right - left <= edge * 2 || bottom - top <= edge * 2) return;
    const row = point ?? article.getBoundingClientRect();
    const x = clamp(point?.x ?? row.left, left, right);
    const y = clamp(point?.y ?? row.bottom, top, bottom);
    target = passage;
    Object.assign(popup.style, {
      left: `${x}px`,
      top: `${y}px`,
      maxWidth: `${right - left - edge * 2}px`,
      maxHeight: `${bottom - top - edge * 2}px`
    });
    if (!popup.matches(':popover-open')) popup.showPopover({source: article});
    const {width, height} = popup.getBoundingClientRect();
    const offset = touch ? 8 : 0;
    const above = y - height - offset;
    const near =
      (touch || y + height > bottom - edge) && above >= top + edge
        ? above
        : y + offset;
    popup.style.left = `${clamp(x, left + edge, right - width - edge)}px`;
    popup.style.top = `${clamp(near, top + edge, bottom - height - edge)}px`;
  }

  article.addEventListener('keydown', event => {
    const context =
      event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');
    const activateRow =
      event.target === article &&
      !event.shiftKey &&
      (event.key === 'Enter' || event.key === ' ');
    if (
      (event.target !== article && event.target !== activate) ||
      event.isComposing ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey ||
      !(context || activateRow)
    )
      return;
    event.preventDefault();
    if (!event.repeat) openAt(null, selection());
  });

  let press;
  article.addEventListener('contextmenu', event => {
    if (event.defaultPrevented || nativeTarget(event.target)) return;
    if (
      press ||
      event.pointerType === 'touch' ||
      event.sourceCapabilities?.firesTouchEvents
    ) {
      if (!press) return;
      press.context = true;
      event.preventDefault();
      // Android Chrome can select a word before dispatching contextmenu.
      // This press started with no selection, so discard only that new one.
      getSelection()?.removeAllRanges();
      return;
    }
    event.preventDefault();
    const point = {x: event.clientX, y: event.clientY};
    const selected = selection();
    // Avoid light-dismiss when a browser dispatches contextmenu on mouse-down.
    const open = () =>
      requestAnimationFrame(() => {
        if (article.contains(document.elementFromPoint(point.x, point.y)))
          openAt(point, selected);
      });
    if (!event.buttons) {
      open();
      return;
    }
    const release = new AbortController();
    const options = {once: true, signal: release.signal};
    const cancel = () => release.abort();
    document.addEventListener(
      'pointerup',
      event => {
        cancel();
        if (article.contains(event.target)) open();
      },
      options
    );
    document.addEventListener('pointercancel', cancel, options);
    window.addEventListener('blur', cancel, options);
  });

  // Touch events still track the contact when native context-menu handling
  // cancels its pointer. Leave normal taps, selection and scrolling native.
  article.addEventListener(
    'touchstart',
    event => {
      press = undefined;
      if (
        event.touches.length !== 1 ||
        nativeTarget(event.target) ||
        selecting()
      )
        return;
      const {identifier, clientX: x, clientY: y} = event.changedTouches[0];
      press = {
        identifier,
        x,
        y,
        block: event.target.closest('[data-reply-lines]'),
        time: event.timeStamp
      };
    },
    {passive: true}
  );
  article.addEventListener(
    'touchmove',
    event => {
      if (!press) return;
      const touch = event.touches[0];
      if (
        event.touches.length !== 1 ||
        Math.hypot(press.x - touch.clientX, press.y - touch.clientY) > 10
      )
        press = undefined;
    },
    {passive: true}
  );
  function finishTouch(event) {
    const held = press;
    press = undefined;
    if (
      !held ||
      event.touches.length ||
      event.changedTouches[0]?.identifier !== held.identifier ||
      (event.type === 'touchcancel'
        ? !held.context
        : event.timeStamp - held.time < 500) ||
      selecting()
    )
      return;
    // Only a completed hold consumes the release click.
    if (event.cancelable) event.preventDefault();
    requestAnimationFrame(() => {
      if (
        !selecting() &&
        article.contains(document.elementFromPoint(held.x, held.y))
      )
        openAt(held, held.block ? passage(held.block) : undefined, true);
    });
  }
  article.addEventListener('touchend', finishTouch);
  article.addEventListener('touchcancel', finishTouch);
}

function insertMessageBody(article, message, before = null) {
  const reply =
    message.role === 'assistant' &&
    !message.cached &&
    !message.provisional &&
    Number.isSafeInteger(message.id) &&
    message.text
      ? actionableReply(message.text)
      : null;
  if (message.text)
    article.insertBefore(
      message.role === 'assistant' || message.role === 'cron'
        ? replyProse(
            reply?.html ?? renderReplyMarkdown(message.text),
            message.cached
          )
        : node('p', '', message.text),
      before
    );
  for (const name of message.fileNames ?? [])
    article.insertBefore(node('p', 'file-note', `Attached: ${name}`), before);
  return reply;
}

function scheduledHeader(author, timestamp) {
  const header = node('header', 'cron-header');
  const label = node('span', 'cron-label');
  label.innerHTML =
    '<svg class="icon" aria-hidden="true"><use href="#i-clock"/></svg>';
  label.append(node('span', '', author));
  if (timestamp !== undefined) {
    const date = new Date(timestamp * 1000);
    scheduledTimeFormat ??= new Intl.DateTimeFormat(undefined, {
      hour: 'numeric',
      minute: '2-digit'
    });
    const time = node('time', '', scheduledTimeFormat.format(date));
    time.dateTime = date.toISOString();
    const dot = node('span', '', '·');
    dot.setAttribute('aria-hidden', 'true');
    const stamp = node('span', 'cron-time');
    stamp.append(dot, time);
    label.append(stamp);
  }
  header.append(label);
  return header;
}

function messageRow(message, id, images, existing) {
  if (message.role === 'activity') {
    const activity = activityRow(message);
    if (!message.live) activity.dataset.id = id;
    return activity;
  }
  if (message.role === 'separator') {
    const boundary = node('div', 'context-separator', message.content);
    boundary.dataset.id = id;
    boundary.dataset.role = message.role;
    boundary.setAttribute('role', 'separator');
    boundary.setAttribute('aria-label', message.content);
    return boundary;
  }
  const user = message.role === 'user';
  const scheduled = message.role === 'cron';
  const author = user ? 'User' : scheduled ? 'Scheduled result' : 'Assistant';
  const article =
    existing ??
    node('article', user ? 'msg yours' : scheduled ? 'msg cron-note' : 'msg');
  if (existing) article.replaceChildren();
  article.dataset.id = id;
  article.dataset.role = message.role;
  article.toggleAttribute('data-provisional', Boolean(message.provisional));
  article.setAttribute(
    'aria-label',
    message.optimistic && !message.settled ? 'Unconfirmed user message' : author
  );
  article.tabIndex = -1;
  if (scheduled) article.append(scheduledHeader(author, message.timestamp));
  const reply = insertMessageBody(article, message);
  for (const file of message.files) {
    const url = fileURL(file.url);
    if (!url) continue;
    if (file.type.startsWith('image/')) {
      article.append(thumbnail(file, url));
      if (message.role === 'assistant')
        article.append(
          fileLink(file, url, `Download ${file.name || 'Image attachment'}`)
        );
    } else if (file.type.startsWith('video/')) {
      article.append(video(file, url));
    } else {
      article.append(fileLink(file, url));
    }
  }
  for (const local of images ?? [])
    article.append(thumbnail(local, local.url, local));
  if (reply?.safe) addMessageActions(article, {reply});
  else if (message.editFence && !message.cached)
    addMessageActions(article, {edit: message});
  return article;
}
function placeChildren(parent, children) {
  // Leave unchanged rows (including media controls and focused nodes) mounted.
  let cursor = parent.firstElementChild;
  for (const child of children) {
    if (child === cursor) cursor = cursor.nextElementSibling;
    else parent.insertBefore(child, cursor);
  }
  while (cursor) {
    const next = cursor.nextElementSibling;
    cursor.remove();
    cursor = next;
  }
}
function restorePosition() {
  if (restoreScroll === undefined || !loaded || !feed.clientHeight) return;
  // An empty resume frame can precede the first transcript by several paints.
  if (restoreScroll === null && !rows.size) return;
  if (restoreScroll === null) followBottom();
  else if (typeof restoreScroll === 'number') feed.scrollTop = restoreScroll;
  else {
    const row = rows.get(String(restoreScroll.id))?.element;
    if (row) {
      stopBottom(true);
      feed.scrollTop = row.offsetTop - restoreScroll.offset;
    } else followBottom();
  }
  restoreScroll = undefined;
}
function layoutWorkspace() {
  const full = page === 'search' || (page === 'files' && !wide.matches);
  if (full && !conversation.hidden) {
    hiddenPlace = readingPlace(true);
    if (bottomPosition !== undefined) stopBottom();
    if (loaded && feed.clientHeight) restoreScroll = feed.scrollTop;
  }
  conversation.hidden = full;
  const split = Boolean(page) && !full;
  screen.toggleAttribute('data-split', split);
  dismiss.ariaLabel = dismiss.title = split ? 'Close Files' : 'Back to chat';
  dismiss
    .querySelector('use')
    .setAttribute('href', split ? '#i-close' : '#i-back');
  restorePosition();
  schedulePosition();
}
wide.addEventListener('change', () => {
  const disappearing =
    page === 'files' &&
    !wide.matches &&
    conversation.contains(document.activeElement);
  layoutWorkspace();
  if (disappearing) $('#work-title').focus({preventScroll: true});
});
function setWorkspace(next) {
  if (page === next) return;
  page = next;
  workspace.hidden = !page;
  workspace.dataset.page = page || '';
  find.hidden = page !== 'search';
  search.setAttribute('aria-expanded', String(page === 'search'));
  files.setAttribute('aria-expanded', String(page === 'files'));
  topicsBack.ariaLabel = topicsBack.title =
    page === 'files' ? 'Back to chat' : 'Back to Topics';
  for (const player of results.querySelectorAll('audio,video')) player.pause();
  attachments = new Map();
  results.replaceChildren();
  say('');
  layoutWorkspace();
}
export function dismissWorkspace() {
  if (!page) return false;
  setWorkspace(null);
  if (opener?.getClientRects().length) opener.focus({preventScroll: true});
  else
    (files.getClientRects().length ? files : $('#topic-overflow')).focus({
      preventScroll: true
    });
  return true;
}
function clearMatch() {
  match?.classList.remove('matched');
  match = null;
}
function bottomGap() {
  return feed.scrollHeight - feed.clientHeight - feed.scrollTop;
}
export function readingPlace(forResume = false) {
  if (conversation.hidden)
    return forResume ? hiddenPlace : hiddenPlace || undefined;
  // An automatic Send anchor isn't a place the reader scrolled back to.
  if (sendAnchor && !sendAnchor.manual) return;
  if (!feed.clientHeight || !loaded) return;
  if (bottomGap() < 36) return forResume ? null : undefined;
  const top = feed.scrollTop;
  for (const {message, element} of rows.values()) {
    if (!Number.isSafeInteger(message.id) || message.cached) continue;
    const offset = element.offsetTop - top;
    if (offset >= feed.clientHeight) break;
    if (offset + element.offsetHeight > 0) return {id: message.id, offset};
  }
}
export function offerPlace(place) {
  if (place && (sendAnchor || !rows.has(String(place.id)) || bottomGap() > 1))
    return;
  offeredPlace = place;
  returnPlace.hidden = !place;
  if (place) followBottom();
}
returnPlace.onclick = () => {
  const row = offeredPlace && rows.get(String(offeredPlace.id))?.element;
  if (!row) return;
  stopBottom(true);
  clearMatch();
  feed.scrollTop = row.offsetTop - offeredPlace.offset;
  offerPlace();
  feed.focus({preventScroll: true});
  schedulePosition();
};
jumpLatest.onclick = () => {
  clearMatch();
  if (sendAnchor) {
    sendAnchor.streaming = true;
    sendAnchor.manual = false;
    sendAnchor.top = undefined;
    updateSendAnchor();
    feed.setAttribute('data-anchor-send', '');
  } else {
    clearUnreadAnchor();
    followBottom();
  }
  feed.focus({preventScroll: true});
};

export function watchRead(watch, retry) {
  readWatch = watch;
  if (retry) checkVisibleRows(retry);
  else schedulePosition();
}
function schedulePosition() {
  positionFrame ??= requestAnimationFrame(updatePosition);
}
function updatePosition() {
  positionFrame = undefined;
  if (!feed.clientHeight) return;
  // A resize can run this frame before the bottom observer restores the tail.
  if (bottomPosition !== undefined && bottomGap() > 1 && !movedUp()) return;
  // Removing the inline action expands the feed. Don't pull a small scroll
  // back to the bottom or leave the latest control visible at the bottom.
  if (
    offeredPlace &&
    (bottomGap() >= 36 + returnPlace.offsetHeight ||
      !rows.has(String(offeredPlace.id)))
  )
    offerPlace();
  const hideLatest = Boolean(offeredPlace) || bottomGap() < 36;
  if (jumpLatest.hidden !== hideLatest) jumpLatest.hidden = hideLatest;
  checkVisibleRows();
}
export function checkVisibleRows(retry) {
  if (
    !readWatch?.active() ||
    page ||
    document.hidden ||
    !document.hasFocus() ||
    document.querySelector('dialog[open], :popover-open')
  )
    return;
  if (bottomPosition !== undefined && bottomGap() > 1 && !movedUp()) return;
  // Clip to both the feed and the visible screen (including a mobile keyboard).
  const clip = feed.getBoundingClientRect();
  const viewport = window.visualViewport;
  const top = Math.max(clip.top, viewport?.offsetTop ?? 0);
  const bottom = Math.min(
    clip.bottom,
    viewport ? viewport.offsetTop + viewport.height : innerHeight
  );
  if (bottom <= top) return;
  // Search layout offsets (relative to #feed), then hit-test just the rows
  // near the viewport. Arrival motion can paint a row below its layout box.
  const start = feed.scrollTop + top - clip.top - arrivalOffset - 1;
  const end = feed.scrollTop + bottom - clip.top + 1;
  const children = thread.children;
  let first = 0,
    last = children.length;
  while (first < last) {
    const mid = (first + last) >>> 1;
    const row = children[mid];
    if (row.offsetTop + row.offsetHeight <= start) first = mid + 1;
    else last = mid;
  }
  for (
    let row = children[first];
    row && row.offsetTop < end;
    row = row.nextElementSibling
  ) {
    const message = rows.get(row.dataset.id)?.message;
    if ((retry && !retry.has(message?.event)) || !readWatch.wants(message))
      continue;
    const rect = row.getBoundingClientRect();
    const visibleTop = Math.max(top, rect.top);
    const visibleBottom = Math.min(bottom, rect.bottom);
    if (
      visibleBottom > visibleTop &&
      row.checkVisibility?.({
        opacityProperty: true,
        visibilityProperty: true
      }) !== false &&
      row.contains(
        document.elementFromPoint(
          rect.x + rect.width / 2,
          (visibleTop + visibleBottom) / 2
        )
      )
    )
      readWatch.see(message);
  }
}
const positionObserver = new ResizeObserver(schedulePosition);
const unreadObserver = new ResizeObserver(fitUnreadRoom);
positionObserver.observe(feed);
positionObserver.observe(thread);
window.visualViewport?.addEventListener('resize', schedulePosition);
window.visualViewport?.addEventListener('scroll', schedulePosition);
window.addEventListener('focus', schedulePosition);
document.addEventListener('visibilitychange', schedulePosition);
document.addEventListener('toggle', schedulePosition, true);
document.addEventListener('close', schedulePosition, true);
function movedUp() {
  // A shrinking transcript can clamp scrollTop without the reader moving.
  return (
    feed.scrollTop <
    Math.min(bottomPosition, feed.scrollHeight - feed.clientHeight) - 1
  );
}
const bottomObserver = new ResizeObserver(() => {
  if (bottomPosition === undefined || !feed.clientHeight) return;
  if (movedUp()) stopBottom(true);
  else followBottom();
});
function stopBottom(paused = false) {
  bottomObserver.disconnect();
  feed.removeAttribute('data-follow-bottom');
  bottomPosition = undefined;
  followPaused = paused;
}
// The spacer is outside #thread so measuring the transcript never counts its own spacer.
function setSendRoom(height) {
  if (height === sendRoom) return;
  sendRoom = height;
  if (height) feed.style.setProperty('--send-room', `${height}px`);
  else feed.style.removeProperty('--send-room');
}
function stopSendAnchor() {
  sendAnchor = undefined;
  feed.removeAttribute('data-anchor-send');
  setSendRoom(0);
  sendObserver.disconnect();
}
function clearUnreadAnchor() {
  if (!unreadAnchor) return;
  unreadAnchor = undefined;
  unreadObserver.disconnect();
  setSendRoom(0);
}
function fitUnreadRoom() {
  if (unreadAnchor === undefined || !feed.clientHeight) return;
  const row = rows.get(unreadAnchor)?.element;
  if (!row) {
    clearUnreadAnchor();
    return;
  }
  setSendRoom(
    Math.max(0, row.offsetTop - 8 - (thread.offsetHeight - feed.clientHeight))
  );
}
function updateSendAnchor() {
  const height = feed.clientHeight;
  const {row, top, manual} = sendAnchor ?? {};
  if (!height || !row?.isConnected) return;
  if (
    !manual &&
    top !== undefined &&
    Math.abs(feed.scrollTop - Math.min(top, feed.scrollHeight - height)) > 1
  ) {
    sendAnchor.manual = true;
    feed.removeAttribute('data-anchor-send');
  }
  // Keep the last sent message reachable at the top even after manual scrolling.
  // offsetTop ignores the arrival animation's translate.
  const target = row.offsetTop - 8;
  setSendRoom(Math.max(0, target - (thread.offsetHeight - height)));
  if (!sendAnchor.manual) {
    const bottom = feed.scrollHeight - height;
    feed.scrollTop = sendAnchor.streaming ? Math.max(target, bottom) : target;
    sendAnchor.top = feed.scrollTop;
  }
}
const sendObserver = new ResizeObserver(updateSendAnchor);
function followBottom() {
  if (!feed.clientHeight) return;
  if (bottomPosition === undefined) {
    feed.setAttribute('data-follow-bottom', '');
    bottomObserver.observe(thread);
    bottomObserver.observe(feed);
  }
  feed.scrollTop = feed.scrollHeight;
  bottomPosition = feed.scrollTop;
  followPaused = false;
}
feed.addEventListener('scroll', () => {
  if (!feed.clientHeight) return;
  schedulePosition();
  if (sendAnchor) {
    if (!sendAnchor.manual) updateSendAnchor();
    else if (sendAnchor.streaming && bottomGap() <= 1) {
      sendAnchor.manual = false;
      sendAnchor.top = feed.scrollTop;
      feed.setAttribute('data-anchor-send', '');
    }
    return;
  }
  if (bottomPosition !== undefined && movedUp()) stopBottom(true);
  else if (followPaused && bottomGap() <= 1) {
    const row = rows.get(unreadAnchor)?.element;
    if (!row || Math.abs(feed.scrollTop - Math.max(0, row.offsetTop - 8)) > 1) {
      clearUnreadAnchor();
      followBottom();
    }
  }
});

export function jump(id) {
  const row = rows.get(id)?.element;
  if (!row) return;
  offerPlace();
  if (page === 'search' || !wide.matches) setWorkspace(null);
  clearUnreadAnchor();
  stopSendAnchor();
  stopBottom();
  clearMatch();
  match = row;
  row.classList.add('matched');
  row.focus({preventScroll: true});
  row.scrollIntoView({block: 'nearest'});
}
export function revealUnread(id) {
  const row = rows.get(String(id))?.element;
  if (!row) return;
  stopBottom(true);
  unreadAnchor = String(id);
  fitUnreadRoom();
  unreadObserver.observe(thread);
  unreadObserver.observe(feed);
  feed.scrollTop = row.offsetTop - 8;
}
export function revealNotification(rowId) {
  offerPlace();
  setWorkspace(null);
  clearUnreadAnchor();
  stopSendAnchor();
  stopBottom();
  clearMatch();
  if (document.activeElement === feed) feed.blur();
  const row = rows.get(String(rowId))?.element;
  if (row) row.scrollIntoView({block: 'start'});
  else followBottom();
}

function fileRow(id, file, url) {
  const item = node('div', 'attachment-item');
  const name = file.name || 'Attachment';
  if (file.type.startsWith('image/')) {
    const resource = button('resource', '', () => showImage(file, url));
    const thumbnail = image(file, url, 'lazy');
    thumbnail.setAttribute('aria-hidden', 'true');
    const label = node('span', 'item-copy');
    label.append(
      node('span', 'item-title', name),
      node('span', 'meta', 'Preview image')
    );
    resource.append(thumbnail, label);
    item.append(resource);
  } else if (file.type.startsWith('video/')) {
    item.append(node('div', 'item-title', name), video(file, url));
  } else {
    item.append(fileLink(file, url));
  }
  item.append(button('file-origin', 'Jump to message', () => jump(id)));
  return item;
}
function renderFiles() {
  const next = new Map();
  for (const [id, {message}] of rows) {
    if (message.role === 'separator' || message.role === 'activity') continue;
    message.files.forEach((file, index) => {
      const url = fileURL(file.url);
      if (!url) return;
      const key = JSON.stringify([id, index, url, file.name, file.type]);
      next.set(key, attachments.get(key) ?? fileRow(id, file, url));
    });
  }
  for (const [key, item] of attachments) {
    if (!next.has(key)) {
      item.querySelector('audio,video')?.pause();
      item.remove();
    }
  }
  attachments = next;
  const count = attachments.size;
  placeChildren(
    results,
    count
      ? attachments.values()
      : [node('p', 'empty', 'No attachments in this channel.')]
  );
  say(`${count} ${count === 1 ? 'attachment' : 'attachments'}.`);
}
export function searchPattern(query) {
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
}
export function messageResult(message, hit, action, topicName) {
  const end = hit.index + hit[0].length;
  const result = button('result', '', action);
  const excerpt = node('span', 'item-copy');
  const author =
    message.role === 'user'
      ? 'You'
      : message.role === 'cron'
        ? 'Scheduled result'
        : 'Hermes';
  excerpt.append(
    node('span', 'meta', topicName ? `${topicName} · ${author}` : author),
    message.text.slice(Math.max(0, hit.index - 45), hit.index),
    node('mark', '', hit[0]),
    message.text.slice(end, end + 65)
  );
  result.append(excerpt);
  return result;
}
function renderSearch() {
  if (!query) {
    results.replaceChildren(
      node(
        'p',
        'empty',
        'Enter a word or phrase to search this channel’s message history.'
      )
    );
    say('');
    return;
  }
  const pattern = searchPattern(query);
  const found = [];
  for (const [id, {message}] of rows) {
    if (
      message.provisional ||
      message.optimistic ||
      message.role === 'separator' ||
      message.role === 'activity'
    )
      continue;
    const hit = pattern.exec(message.text);
    if (hit) found.push(messageResult(message, hit, () => jump(id)));
  }
  const count = found.length;
  const label = `${count} ${count === 1 ? 'match' : 'matches'}`;
  results.replaceChildren(
    ...(count
      ? [node('p', 'section-label', label), ...found]
      : [node('p', 'empty', 'No matching messages.')])
  );
  say(label);
}
export function setWorkspaceTopicName(name) {
  if (page)
    $('#work-context').textContent = page === 'search' ? name : `# ${name}`;
}
export function openWorkspace(next, topicName, trigger) {
  opener = trigger;
  setWorkspace(next);
  setWorkspaceTopicName(topicName);
  $('#work-title').textContent = next === 'search' ? 'Search' : 'Files';
  if (next === 'files') renderFiles();
  else renderSearch();
  (page === 'search' ? keyword : $('#work-title')).focus({preventScroll: true});
}
dismiss.onclick = dismissWorkspace;
document.addEventListener('keydown', event => {
  if (
    page &&
    event.key === 'Escape' &&
    !event.isComposing &&
    !event.defaultPrevented &&
    !document.querySelector('dialog[open], :popover-open')
  ) {
    event.preventDefault();
    dismissWorkspace();
  }
});
keyword.oninput = () => {
  if (query) {
    query = '';
    renderSearch();
  }
};
$('#clear-search').onclick = () => {
  keyword.value = '';
  query = '';
  renderSearch();
  keyword.focus();
};
find.onsubmit = event => {
  event.preventDefault();
  query = keyword.value.trim();
  renderSearch();
};
export function clearView() {
  offeredPlace = hiddenPlace = readWatch = undefined;
  returnPlace.hidden = jumpLatest.hidden = true;
  stopBottom();
  clearUnreadAnchor();
  stopSendAnchor();
  if (preview.open) preview.close();
  imageContent.replaceChildren();
  clearMatch();
  setWorkspace(null);
  loaded = false;
  newestRow = 0;
  for (const row of optimisticRows.values()) releaseImages(row.images);
  optimisticRows.clear();
  releaseImages(settledImageRow?.images);
  settledImageRow = undefined;
  restoreScroll = null; // Anchor the first visible snapshot, not the previous visit.
  query = '';
  keyword.value = '';
  rows.clear();
  thread.replaceChildren();
}

function animateArrival(element, sent = false) {
  const animation = element.animate(
    {
      opacity: [sent ? 0.4 : 0.2, 1],
      translate: [`0 ${sent ? arrivalOffset : 14}px`, 'none']
    },
    {
      duration: sent ? 260 : 300,
      easing: 'cubic-bezier(0.25, 0.7, 0.45, 1)'
    }
  );
  animation.id = 'message-arrival';
  animation.onfinish = schedulePosition;
}

export function renderMessages(
  messages,
  live,
  sent,
  settlingCache = false,
  place
) {
  if (place) restoreScroll = place;
  const motion =
    loaded &&
    !reducedMotion.matches &&
    !document.hidden &&
    !conversation.hidden;
  const animate = live && motion;
  const followingUpdate = live || settlingCache;
  // Stock's persisted message IDs increase; an older page may insert rows but cannot advance this watermark.
  const previousNewest = newestRow;
  const arrivals = animate ? [] : null;
  let steerArrived = false;
  if (bottomPosition !== undefined) {
    if (!followingUpdate && !sent) stopBottom();
    else if (movedUp()) stopBottom(true);
  }
  if (sent) {
    clearUnreadAnchor();
    restoreScroll = undefined;
    offerPlace();
    stopBottom(true);
    sendAnchor = {id: sent, before: feed.scrollTop};
    feed.setAttribute('data-anchor-send', '');
    sendObserver.observe(thread);
    sendObserver.observe(feed);
  }
  const atTail =
    followingUpdate && loaded && feed.clientHeight && bottomGap() < 36;
  let follow = atTail && !sendAnchor && !sendRoom && !followPaused;
  const previousTail = follow ? thread.lastElementChild : null;
  const hadPreview = thread.lastElementChild?.hasAttribute('data-provisional');
  const growsPreview =
    hadPreview &&
    messages.at(-1)?.provisional &&
    rows.get(String(messages.at(-1).id))?.message.text !== messages.at(-1).text;
  // Each openTopic result is a full snapshot, never an append-only event.
  const unique = new Map(
    messages.map(message => [String(message.id), message])
  );
  const next = new Map();
  const nextOptimistic = new Map();
  const moved = new Set();
  let changed = !loaded || unique.size !== rows.size;
  const former = rows.keys();
  // The cache omits actions and attachments, so its elements may be replaced.
  const cachedAnchor =
    settlingCache && !follow && (!sendAnchor || sendAnchor.manual)
      ? [...thread.children].find(
          element =>
            unique.has(element.dataset.id) &&
            element.getBoundingClientRect().bottom >
              feed.getBoundingClientRect().top
        )
      : undefined;
  const cachedTop = cachedAnchor?.getBoundingClientRect().top;
  let anchoredRow,
    nextSend = false;
  for (const [id, message] of unique) {
    if (former.next().value !== id) changed = true;
    const prior = rows.get(id);
    const echo =
      message.submissionId && optimisticRows.get(message.submissionId);
    const stream = message.streamId && rows.get(message.streamId);
    const old = prior ?? echo ?? stream;
    if (!old && message.steerPreview) steerArrived = true;
    if (old && old !== prior) moved.add(old.element);
    if (typeof message.id === 'number')
      newestRow = Math.max(newestRow, message.id);
    if (
      old &&
      old.message.submissionId === message.submissionId &&
      sameMessage(old.message, message)
    ) {
      if (old !== prior && message.role === 'activity')
        old.element.dataset.id = id;
      next.set(id, old);
    } else {
      let element;
      const localEcho =
        echo && !message.optimistic && exactImageEcho(echo, message);
      if (
        localEcho ||
        (echo &&
          !echo.images?.length &&
          !message.optimistic &&
          !message.files.length)
      ) {
        element = echo.element;
        element.dataset.id = id;
        element.setAttribute('aria-label', 'User');
        while (element.firstElementChild?.matches('p'))
          element.firstElementChild.remove();
        insertMessageBody(element, message, element.firstChild);
        if (message.editFence) addMessageActions(element, {edit: message});
      } else if (echo && message.optimistic) {
        element = echo.element;
        element.setAttribute(
          'aria-label',
          message.settled ? 'User' : 'Unconfirmed user message'
        );
      } else if (old?.message.provisional && message.role === 'assistant') {
        element = messageRow(message, id, undefined, old.element);
      } else {
        const images = message.stagedImages?.map(item => {
          const {file, url} = item;
          item.url = null;
          return {
            name: file.name,
            type: file.type,
            url: url ?? URL.createObjectURL(file)
          };
        });
        element = messageRow(message, id, images);
        if (element.matches('details.tool-trace') && old?.element.open)
          element.open = true;
        next.set(id, {message, element, images});
      }
      if (
        arrivals &&
        !old &&
        message.role === 'assistant' &&
        (message.provisional || (!hadPreview && message.id > previousNewest))
      )
        arrivals.push(element);
      if (old && match === old.element) {
        match = element;
        match.classList.add('matched');
      }
      if (old && old.element !== element) old.element.replaceWith(element);
      if (!next.has(id))
        next.set(id, {
          message,
          element,
          images:
            localEcho || (echo && message.optimistic) ? echo.images : undefined
        });
      if (localEcho) {
        releaseImages(settledImageRow?.images, false);
        if (settledImageRow) settledImageRow.images = undefined;
        settledImageRow = next.get(id);
        for (const [i, local] of echo.images.entries())
          local.savedURL = message.files[i].url;
      }
      changed = true;
    }
    const row = next.get(id);
    if (message.optimistic) nextOptimistic.set(message.submissionId, row);
    if (sendAnchor && message.role === 'user' && message.submissionId) {
      if (message.submissionId === sendAnchor.id)
        anchoredRow = next.get(id).element;
      else if (anchoredRow) nextSend = true;
    }
  }
  for (const [submissionId, row] of optimisticRows)
    if (
      row.images &&
      nextOptimistic.get(submissionId)?.images !== row.images &&
      settledImageRow?.images !== row.images
    )
      releaseImages(row.images);
  if (
    settledImageRow &&
    next.get(settledImageRow.element.dataset.id) !== settledImageRow
  ) {
    releaseImages(settledImageRow.images);
    settledImageRow = undefined;
  }
  optimisticRows = nextOptimistic;
  if (sendAnchor) {
    if (nextSend) {
      stopSendAnchor();
      followPaused = !atTail;
      follow = atTail;
    } else {
      sendAnchor.row = anchoredRow;
    }
  }
  if (changed) {
    // A prepended page must keep the mounted rows in place even if the browser anchors the whole thread.
    const first =
      live &&
      !sent &&
      (!sendAnchor || sendAnchor.manual) &&
      bottomPosition === undefined &&
      feed.clientHeight &&
      thread.firstElementChild;
    const anchor =
      first &&
      next.get(first.dataset.id)?.element === first &&
      next.values().next().value.element !== first
        ? first
        : null;
    const before = anchor?.getBoundingClientRect().top;
    for (const [id, {element}] of rows)
      if (!next.has(id) && !moved.has(element)) element.remove();
    rows = next;
    placeChildren(
      thread,
      [...rows.values()].map(row => row.element)
    );
    if (anchor) {
      const shift = anchor.getBoundingClientRect().top - before;
      if (shift) feed.scrollTop += shift;
    } else if (cachedAnchor) {
      const element = next.get(cachedAnchor.dataset.id).element;
      feed.scrollTop += element.getBoundingClientRect().top - cachedTop;
    }
    if (page === 'files') renderFiles();
  }
  loaded = true;
  restorePosition();
  if (sendAnchor && !sendAnchor.row) {
    const {before, manual} = sendAnchor;
    stopSendAnchor();
    if (!manual) feed.scrollTop = before;
  } else if (sendAnchor) {
    if (
      growsPreview &&
      thread.offsetHeight - feed.clientHeight > sendAnchor.row.offsetTop - 8
    )
      sendAnchor.streaming = true;
    updateSendAnchor();
  }
  if (
    follow &&
    changed &&
    (steerArrived || thread.lastElementChild !== previousTail)
  )
    followBottom();
  if (changed) schedulePosition();
  if (motion && sent && anchoredRow) animateArrival(anchoredRow, true);
  if (arrivals) for (const element of arrivals) animateArrival(element);
}
