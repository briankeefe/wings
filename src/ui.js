import {
  HermesClient,
  requestId,
  summarizeTools,
  IMAGE_TYPES,
  IMAGE_LIMIT,
  IMAGE_BYTES,
  FILE_BYTES
} from './hermes-client.js';
import {
  clearView,
  checkVisibleRows,
  dismissWorkspace,
  jump,
  liveToolLabel,
  messageResult,
  offerPlace,
  openWorkspace,
  readingPlace,
  renderMessages,
  revealNotification,
  revealUnread,
  searchPattern,
  setWorkspaceTopicName,
  watchRead
} from './channels-view.js';
import {clearPreviews, loadPushSettings} from './push-settings.js';
import {
  cachedTopicHistory,
  clearMemoryHistory,
  clearRecentHistory,
  offlineReadingConsent,
  offlineReadingKey,
  openRecentHistory,
  pruneTopicCache,
  purgeLegacyTopicCache,
  rememberTopicHistory,
  revokeOfflineReading
} from './topic-cache.js';
import {
  newPendingRead,
  openPendingReads,
  pendingReadLimit,
  purgePendingReads,
  removeStoredRead,
  storedReadExists
} from './topic-read-queue.js';

import {isQuotableReplyLine, renderReplyMarkdown} from './reply-markdown.mjs';
import {SendDiagnostics, setupSendDiagnostics} from './send-diagnostics.js';
import {incidentFetch, resetIncidents} from './incident-client.js';
import {fitPhoto} from './photo.js';
import {startVoice} from './voice.js';
import {voiceWave} from './voice-wave.js';

purgeLegacyTopicCache();

const $ = selector => document.querySelector(selector);
const app = $('#app'),
  draft = $('#draft'),
  send = $('#send'),
  stop = $('#stop'),
  resume = $('#resume');
const sendIcon = send.querySelector('path');
const sendGlyphs = {
  'send-arrow': sendIcon.getAttribute('d'),
  'queue-icon': 'M4 6h16M4 12h9m-9 6h9m4-3v6m-3-3h6',
  'steer-arrow': 'M5 19v-4a5 5 0 0 1 5-5h9m-5-5 5 5-5 5',
  'send-spinner': 'M12 5a7 7 0 1 1-7 7'
};
let sendGlyph = 'send-arrow';
const queueOptions = $('#queue-options');
let queueAllowed = false,
  queueIntent,
  draftRevision = 0;
const picker = $('#image-picker'),
  photoPicker = $('#photo-picker'),
  attachmentOptions = $('#attachment-options'),
  typedEntry = $('#typed-entry'),
  addImage = $('#add-image'),
  draftImages = $('#draft-images');
const replyDraft = $('#reply-draft'),
  replyExcerpt = $('#reply-excerpt'),
  removeReply = $('#remove-reply');
const voiceStart = $('#voice-start'),
  voiceChoices = $('#voice-choice'),
  hermesVoice = $('#hermes-voice'),
  gptLive = $('#gpt-live'),
  voiceControls = $('#voice-controls'),
  voiceMute = $('#voice-mute'),
  voiceLevel = $('#voice-level'),
  voiceStatus = $('#voice-status'),
  voiceScreen = $('#voice-screen'),
  voiceExpand = $('#voice-expand'),
  voiceAction = $('#voice-action'),
  voiceCC = $('#voice-cc'),
  voiceCaptions = $('#voice-captions'),
  voiceScreenMute = $('#voice-screen-mute');
const search = $('#search'),
  files = $('#files'),
  menu = $('#topic-actions'),
  overflow = $('#topic-overflow');
const title = $('#title'),
  topicsBack = $('#topics-back'),
  topicRows = $('#topic-rows');
const pinnedHeading = $('#pinned-topics'),
  recentHeading = $('#inbox-recent'),
  inboxToggle = $('#show-topic-previews');
const topicRowsState = $('#topics-rows-state');
const dockLight = $('.background-work .dock-light');
const replyComet = $('#reply-comet');
const topicsPane = $('#topics'),
  feed = $('#feed'),
  workspace = $('#workspace');
const topicsToggle = $('#topics-toggle');
const topicFilterToggle = $('#topic-filter-toggle'),
  topicFilter = $('#topic-filter'),
  topicFilterName = $('#topic-filter-name'),
  topicFilterStatus = $('#topic-filter-status');
const recentMessages = $('#recent-messages'),
  recentResults = $('#recent-results');
const topicsStatus = $('#topics-status'),
  topicsRetry = $('#topics-retry'),
  chatRetry = $('#chat-retry'),
  topicsSkeleton = $('#topics-skeleton');
const skeletonRow = topicsSkeleton.firstElementChild;
topicRows.addEventListener('animationstart', ({animationName, target}) => {
  if (animationName !== 'reply-comet') return;
  const animation = target
    .getAnimations()
    .find(item => item.animationName === animationName);
  const start = animation?.startTime;
  if (start == null) return;
  const peer = topicRows
    .getAnimations({subtree: true})
    .find(
      item =>
        item.animationName === animationName &&
        item.startTime !== null &&
        item.startTime < start
    );
  if (!peer) return;
  // Enter from the left now, then join the shared loop at the boundary
  // nearest one full pass away without changing any other row's clock.
  const timing = animation.effect.getTiming();
  const {duration} = timing;
  const delay = start - peer.startTime;
  const firstPass = duration * (1 + Math.round(delay / duration)) - delay;
  animation.effect.updateTiming({
    delay,
    duration: firstPass,
    iterations: 1,
    fill: 'forwards'
  });
  animation.startTime = peer.startTime;
  animation.finished.then(
    () => animation.effect.updateTiming(timing),
    () => {} // CSS cancels the sweep if the row goes idle or is hidden.
  );
});
new ResizeObserver(
  ([
    {
      contentRect: {height}
    }
  ]) => {
    if (!height) return;
    // Include the separator after the first row, and clip any partial last row.
    const count = Math.ceil(
      (height + 1) / (skeletonRow.getBoundingClientRect().height + 1)
    );
    while (topicsSkeleton.childElementCount < count)
      topicsSkeleton.append(skeletonRow.cloneNode(true));
    while (topicsSkeleton.childElementCount > count)
      topicsSkeleton.lastElementChild.remove();
  }
).observe(topicsSkeleton);
const taskDialog = $('#topic-task'),
  topicListTools = $('#topic-list-tools'),
  topicForm = $('#topic-form'),
  nameField = $('#topic-name'),
  taskError = $('#topic-error'),
  topicCreationNotice = $('#topic-creation-notice'),
  taskSubmit = $('#topic-submit'),
  newTopic = $('#new-topic'),
  newTopicIcon = newTopic.querySelector('use'),
  settings = $('#options');
new ResizeObserver(([{target}]) => {
  topicsPane.style.setProperty(
    '--topic-tools-height',
    `${target.offsetHeight}px`
  );
}).observe(topicListTools);
let cacheScope;
const sendDiagnostics = new SendDiagnostics();
const diagnosticsSettings = setupSendDiagnostics(
  $('#send-diagnostics'),
  sendDiagnostics
);
const accountEvents = new BroadcastChannel('channels.account');
const topicSettings = $('#topic-settings'),
  openTopicSettings = $('#open-topic-settings'),
  settingsTitle = $('#topic-settings-title');
const pin = $('#topic-pin'),
  review = $('#review-draft'),
  recoverDraft = $('#recover-draft'),
  dismissSteer = $('#dismiss-steer'),
  copyDelivery = $('#copy-delivery');
const effortLabels = {
  none: 'Off',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max'
};
const modelFields = (scope, defaultLabel) => ({
  field: $(`#${scope}-family`),
  effort: $(`#${scope}-effort`),
  status: $(`#${scope}-model-status`),
  defaultLabel
});
const topicModel = {
  ...modelFields('topic', 'App default'),
  kind: 'model',
  property: 'model'
};
const appModel = modelFields('app', 'Hermes default');
const appModelTrigger = appModel.field.previousElementSibling;
for (const {field} of [topicModel, appModel]) {
  const trigger = field.previousElementSibling;
  const scroll = trigger.closest('.settings-scroll');
  function position() {
    if (!field.matches(':popover-open')) return;
    const anchor = trigger.getBoundingClientRect();
    const frame = scroll.getBoundingClientRect();
    const viewport = window.visualViewport;
    const top = Math.max(frame.top, viewport?.offsetTop ?? 0) + 6;
    const bottom =
      Math.min(
        frame.bottom,
        viewport ? viewport.offsetTop + viewport.height : innerHeight
      ) - 6;
    if (anchor.bottom <= top || anchor.top >= bottom) {
      field.hidePopover();
      return;
    }
    const left = (viewport?.offsetLeft ?? 0) + 6;
    const right = viewport
      ? viewport.offsetLeft + viewport.width - 6
      : innerWidth - 6;
    const width = Math.min(anchor.width, right - left);
    field.style.left = `${Math.max(left, Math.min(anchor.left, right - width))}px`;
    field.style.width = `${width}px`;
    const below = bottom - anchor.bottom - 6;
    const above = anchor.top - top - 6;
    const height = field.scrollHeight + field.offsetHeight - field.clientHeight;
    const flip = height > below && above > below;
    field.style.top = `${flip ? anchor.top - 6 : anchor.bottom + 6}px`;
    field.style.translate = flip ? '0 -100%' : '';
    field.style.maxHeight = `${Math.max(0, flip ? above : below)}px`;
  }
  trigger.onclick = event => {
    event.preventDefault();
    if (field === appModel.field && field.disabled) {
      trigger.focus({preventScroll: true});
      return;
    }
    if (field.matches(':popover-open')) {
      field.hidePopover();
      return;
    }
    trigger.focus({preventScroll: true});
    field.showPopover({source: trigger});
    position();
    const option =
      field.querySelector('input:checked:enabled') ??
      field.querySelector('input:enabled');
    option?.focus({preventScroll: true});
    option?.scrollIntoView({block: 'nearest'});
  };
  field.addEventListener('toggle', () =>
    trigger.setAttribute(
      'aria-expanded',
      String(field.matches(':popover-open'))
    )
  );
  scroll.addEventListener('scroll', position);
  window.addEventListener('resize', position);
  window.visualViewport?.addEventListener('resize', position);
  window.visualViewport?.addEventListener('scroll', position);
  field.onclick = event => {
    if (field.getAttribute('aria-disabled') === 'true') event.preventDefault();
    else if (event.detail && event.target.matches('input:enabled'))
      field.hidePopover();
  };
  field.onkeydown = event => {
    // Native radio arrows can trigger a click with detail 0; keep the list open for navigation.
    if (
      field.getAttribute('aria-disabled') === 'true' &&
      event.key.startsWith('Arrow')
    )
      event.preventDefault();
    if (event.key === 'Enter' && event.target.matches('input'))
      field.hidePopover();
  };
}
const emojiEditor = {
  kind: 'emoji',
  property: 'emoji',
  form: $('#topic-emoji-form'),
  field: $('#topic-emoji')
};
const singleEmoji = /^(?:\p{RGI_Emoji}|[\p{Emoji}--\p{Emoji_Component}])$/v;
const topicEditors = [
  {
    kind: 'rename',
    property: 'name',
    form: $('#rename-form'),
    field: $('#rename-name')
  },
  {
    kind: 'instructions',
    property: 'instructions',
    form: $('#instructions-form'),
    field: $('#topic-instruction-text')
  },
  emojiEditor,
  topicModel
];
const freshButton = $('#topic-fresh'),
  freshForm = $('#fresh-form');
const deleteButton = $('#topic-delete'),
  deleteDetails = $('#delete-topic-details'),
  cancelDelete = $('#cancel-delete-topic');
const deleteError = $('#delete-topic-error');
const settingsBack = $('#topic-settings-back');
const compact = matchMedia(
  '(max-width:740px), (orientation:landscape) and (max-height:600px)'
);
const topicsHash = '#/topics',
  chatHash = '#/chat/';
const drafts = new Map(),
  places = new Map(),
  topicButtons = new Map(),
  operations = new Map();
const outbox = new Map();
const tabDraftKey = 'channels.webapp.drafts.v1';
const tabDraftLimit = 12,
  tabDraftTextLimit = 16 * 1024,
  tabDraftStorageLimit = 128 * 1024;
const deviceKey = 'channels.webapp.device-drafts.v1';
const deviceToggle = $('#device-drafts'),
  deviceStatus = $('#device-drafts-status'),
  useOfflineNote = $('#use-offline-note');
const offlineToggle = $('#offline-reading');
const offlineStatus = $('#offline-reading-status');
let changingOffline = false,
  offlineLease;
let deviceGeneration,
  offlineNote,
  changingDevice = false;
const draftVersions = new Map();
// An independently written tab draft must not consume a peer's device copy.
const tabOnlyTopics = new Set();
const pendingDraftWrites = new Map();
const outboxLimit = 12;
const outboxLifetime = 24 * 60 * 60 * 1000;
const submissionPattern = /^[a-f0-9]{32}$/;
const bindingPattern = /^(?:empty-[a-f0-9]{32}|local-[a-f0-9]{64})$/;
const resumeKey = 'channels.webapp.resume.v1';
const resumeTopic = /^(?:topic-[a-f0-9]{32}|local-[a-f0-9]{64})$/;
const resumeLimit = 8192;

function readResumeKey() {
  try {
    return localStorage.getItem(resumeKey);
  } catch {}
}

function savedResume(raw) {
  if (!raw || raw.length > resumeLimit) return;
  try {
    const {scope, id, fence, place} = JSON.parse(raw);
    if (typeof scope !== 'string' || !scope) return;
    if (id === null && fence === null && place === undefined)
      return {scope, id, fence};
    if (
      typeof id !== 'string' ||
      !resumeTopic.test(id) ||
      typeof fence !== 'string' ||
      !bindingPattern.test(fence)
    )
      return;
    if (place === undefined) return {scope, id, fence};
    if (
      Number.isSafeInteger(place?.id) &&
      place.id > 0 &&
      Number.isFinite(place.offset) &&
      Math.abs(place.offset) <= 1e7
    )
      return {scope, id, fence, place: {id: place.id, offset: place.offset}};
  } catch {}
}

const bareStartup = () =>
  !location.hash &&
  !location.search &&
  (location.pathname === '/' || location.pathname === '/index.html');
const resumeAtLaunch = bareStartup() ? readResumeKey() : null;
let resumeExpected, resumeSaveTimer, frozenResume;

// A late scroll, verification or teardown in one tab cannot replace a newer
// route (or an explicit return to Topics) written by another tab.
function replaceResume(expected, next = null) {
  try {
    if (expected === undefined || localStorage.getItem(resumeKey) !== expected)
      return;
    if (next !== expected) {
      if (next === null) localStorage.removeItem(resumeKey);
      else localStorage.setItem(resumeKey, next);
    }
    if (resumeExpected === expected) resumeExpected = next;
  } catch {}
}

function resumeSnapshot(view) {
  const {id, snapshot} = view ?? {};
  if (
    !cacheScope ||
    !snapshot ||
    snapshot.partial ||
    snapshot.fence !== topics.get(id)?.historyTarget
  )
    return;
  const place = readingPlace(true);
  return {scope: cacheScope, id, fence: snapshot.fence, place};
}

function saveResume() {
  clearTimeout(resumeSaveTimer);
  resumeSaveTimer = undefined;
  if (
    suspended ||
    backPending ||
    topicsReturn ||
    current?.notification !== undefined
  )
    return;
  const next = resumeSnapshot(current);
  if (!next) return;
  const previous = savedResume(resumeExpected);
  // Don't let a local Send's temporary anchor replace the reader's place.
  if (
    next.place === undefined &&
    previous?.scope === next.scope &&
    previous.id === next.id &&
    previous.fence === next.fence
  )
    return;
  if (next.place === null) delete next.place;
  replaceResume(resumeExpected, JSON.stringify(next));
}

feed.addEventListener('scroll', () => {
  if (document.hidden || !current?.snapshot) return;
  if (current.foregroundUnread && readingPlace())
    finishForegroundUnread(current);
  resumeSaveTimer ??= setTimeout(saveResume, 150);
});

function chooseTopicsForResume() {
  resumeExpected = readResumeKey();
  if (cacheScope)
    replaceResume(
      resumeExpected,
      JSON.stringify({scope: cacheScope, id: null, fence: null})
    );
}
const omittedDraftParts = [
  '',
  'The reply quote was',
  'Attached files were',
  'The reply quote and attached files were'
];
let loadedDraftScope,
  draftSaveTimer,
  draftAccountEpoch = 0;
const stopRequested = new Map(),
  notices = new Map();
const acknowledgedSteers = new Map();
const historyChecks = [250, 750, 1500];
// Exact persisted event sightings, scoped to this page and stable topic root.
const seenEvents = new Set();
const seenEventLimit = 256;
const pendingReads = new Map();
const refusedReads = new Map();
let readStore;
let topics = new Map(),
  registryKnown = false,
  routeReady = false,
  current,
  connection,
  account = null,
  client;
let phase = 'disconnected',
  topicsNote = '',
  creation,
  topicNameError = '',
  unconfirmedCreation = false,
  suspended = false,
  backPending = false;
let retryTimer,
  retryDelay = 1000,
  failedAttempts = 0,
  failureStatus = '';
const loadingGraceMs = 150;
let topicsSkeletonTimer;
let freshIntent,
  settingsSave,
  settingsChanged,
  settingsBackPending = false;
let deleteIntent;
let appModelView;
let pickerOwner, photoConversion;
let voiceSession, choosingVoice;
let topicPress, topicHoldClick, topicVoiceIntent;

function text(element, value) {
  if (element.textContent !== value) element.textContent = value;
}
function operationKey(id) {
  return JSON.stringify([account, id]);
}

// Stock steering has no submission receipt. Only ordinary sends use the
// optimistic timeline and exact history reconciliation.
const pendingSend = entry => !entry.steer && entry.state !== 'failed';

function marker(id) {
  let queued;
  for (const entry of outbox.values())
    if (entry.id === id && pendingSend(entry) && !entry.savedRow) {
      if (!entry.queue) return entry;
      queued ??= entry;
    }
  return queued;
}

function recoverableDraft(id) {
  for (const entry of outbox.values())
    if (
      entry.id === id &&
      (entry.state === 'failed' || entry.state === 'unconfirmed')
    )
      return entry;
}

function removeDelivery(entry) {
  entry.abortAck?.();
  if (outbox.get(entry.submissionId) !== entry) return;
  outbox.delete(entry.submissionId);
  releaseDraft(entry.composition);
  saveTabDrafts();
}

function restoreSubmittedDraft(entry) {
  const {id, composition, submissionId} = entry;
  outbox.delete(submissionId);
  if (
    composition.value ||
    composition.images.length ||
    composition.reply ||
    composition.omitted
  ) {
    if (current?.id === id) cancelAttachmentWork();
    rememberDraft(id, composition);
    showDraft(id);
  }
}

function failDelivery(entry) {
  if (entry.voice) return removeDelivery(entry);
  if (outbox.get(entry.submissionId) !== entry) return;
  entry.state = 'failed';
  if (
    !drafts.has(entry.id) &&
    !entry.textUnavailable &&
    !(current?.id === entry.id && (pickerOwner || photoConversion))
  )
    restoreSubmittedDraft(entry);
  saveTabDrafts();
}

function draftFlags({omitted, reply, images, sendOnly}) {
  return (
    (omitted ?? 0) |
    Number(Boolean(reply)) |
    (images.length ? 2 : 0) |
    (sendOnly ? 4 : 0)
  );
}

function restoreComposition(value, fence, flags) {
  return {
    value,
    fence,
    omitted: flags & 3,
    sendOnly: Boolean(flags & 4),
    images: []
  };
}

function validDraftFlags(flags) {
  return Number.isInteger(flags) && flags >= 0 && flags <= 7;
}

function releaseDraft(composition) {
  for (const item of composition?.images ?? [])
    if (item.url) URL.revokeObjectURL(item.url);
}

function markDraft(id) {
  const button = topicButtons.get(id);
  if (!button) return;
  const visible = drafts.has(id);
  button.querySelector('.draft-mark').hidden = !visible;
  describeInboxRow(button);
}

function readDevice() {
  const raw = localStorage.getItem(deviceKey);
  if (!raw) return;
  const state = raw.length <= tabDraftStorageLimit && JSON.parse(raw);
  if (
    !state.generation ||
    !Array.isArray(state.rows) ||
    !Array.isArray(state.notes) ||
    state.rows.length > tabDraftLimit ||
    state.notes.length > 4
  )
    throw new Error('Invalid device drafts');
  return state;
}

function forgetDevice() {
  deviceGeneration = offlineNote = undefined;
  draftVersions.clear();
  tabOnlyTopics.clear();
  pendingDraftWrites.clear();
  deviceToggle.setAttribute('aria-checked', 'false');
}

async function eraseDevice() {
  const remove = () => localStorage.removeItem(deviceKey);
  if (navigator.locks) await navigator.locks.request(deviceKey, remove);
  else remove();
}

function deviceUnavailable() {
  text(deviceStatus, 'Could not save on this device. Check browser storage.');
}

// The browser lock serializes read/modify/write across windows, including the
// offline editor. A stale tab may neither replace nor consume a newer draft.
function changeDevice(update) {
  const generation = deviceGeneration;
  return navigator.locks
    .request(deviceKey, () => {
      if (!generation || generation !== deviceGeneration) return false;
      const state = readDevice();
      if (state?.generation !== generation || state.scope !== cacheScope)
        return false;
      const changed = update(state);
      if (!changed) return false;
      if (changed === 'unchanged') return true;
      const evicted = [];
      let raw = JSON.stringify(state);
      while (
        state.rows.length > tabDraftLimit ||
        raw.length > tabDraftStorageLimit
      ) {
        if (state.rows.length <= 1) return false;
        evicted.push(state.rows.shift());
        raw = JSON.stringify(state);
      }
      localStorage.setItem(deviceKey, raw);
      for (const [id, , , , version] of evicted) {
        if (draftVersions.get(id) !== version) continue;
        draftVersions.delete(id);
        const composition = drafts.get(id);
        if (composition) composition.deviceError = true;
      }
      offlineNote = state.notes[0];
      return true;
    })
    .catch(() => {
      deviceUnavailable();
      return false;
    });
}

function saveDeviceDraft(id, deleting = false) {
  markDraft(id);
  if (!deviceGeneration || (!deleting && tabOnlyTopics.has(id))) return;
  const composition = drafts.get(id);
  const keep =
    composition?.value && composition.value.length <= tabDraftTextLimit;
  const row = keep && [
    id,
    composition.fence,
    composition.value,
    draftFlags(composition),
    requestId()
  ];
  const generation = deviceGeneration;
  const write = changeDevice(state => {
    const previous = state.rows.find(entry => entry[0] === id);
    if (!deleting && previous?.[4] !== draftVersions.get(id)) return false;
    if (!previous && !row) return 'unchanged';
    state.rows = state.rows.filter(entry => entry[0] !== id);
    if (row) state.rows.push(row);
    return true;
  }).then(saved => {
    if (generation !== deviceGeneration) return false;
    if (pendingDraftWrites.get(id) === write) pendingDraftWrites.delete(id);
    if (saved) {
      if (row) draftVersions.set(id, row[4]);
      else draftVersions.delete(id);
    }
    if (composition && drafts.get(id) === composition) {
      const error = !saved || Boolean(composition.value && !keep);
      if (Boolean(composition.deviceError) !== error) {
        composition.deviceError = error;
        if (current?.id === id) controls();
      }
    }
    return saved;
  });
  pendingDraftWrites.set(id, write);
  return write;
}

function listedDraftVersions() {
  try {
    const device = readDevice();
    if (device?.scope === cacheScope)
      return new Set(device.rows.map(row => row[4]));
  } catch {
    deviceUnavailable();
  }
}

async function loadDeviceDrafts(beforeList) {
  try {
    const state = readDevice();
    if (!state) return;
    if (state.scope !== cacheScope) {
      await eraseDevice();
      return;
    }
    if (!navigator.locks) throw new Error('No storage lock');
    deviceGeneration = state.generation;
    deviceToggle.setAttribute('aria-checked', 'true');
    offlineNote = state.notes[0];
    for (const [id, fence, value, flags, version] of state.rows) {
      if (!topics.has(id)) {
        // An older listing is not evidence that a peer's new topic was deleted.
        if (beforeList?.has(version)) {
          draftVersions.set(id, version);
          void saveDeviceDraft(id);
        }
        continue;
      }
      if (
        !(bindingPattern.test(fence) || fence === 'offline') ||
        typeof value !== 'string' ||
        !value ||
        value.length > tabDraftTextLimit ||
        !validDraftFlags(flags) ||
        !submissionPattern.test(version)
      )
        continue;
      // Send consumes the exact revision before submitting. Any remaining
      // revision is a separate draft, even when the words are identical.
      draftVersions.set(id, version);
      drafts.set(id, restoreComposition(value, fence, flags));
    }
  } catch {
    deviceUnavailable();
  }
}

deviceToggle.onclick = async () => {
  if (changingDevice || !registryKnown) return;
  const epoch = draftAccountEpoch;
  changingDevice = true;
  text(deviceStatus, '');
  controls();
  try {
    if (deviceGeneration) {
      if (
        !confirm(
          'Delete saved device drafts and offline notes? Open drafts stay in their tabs.'
        )
      )
        return;
      await eraseDevice();
      forgetDevice();
    } else {
      if (!navigator.locks) throw new Error('No storage lock');
      await navigator.serviceWorker.register('/push-worker.js');
      await Promise.race([
        navigator.serviceWorker.ready,
        new Promise((_, reject) => setTimeout(reject, 8000))
      ]);
      await navigator.locks.request(deviceKey, () => {
        if (epoch !== draftAccountEpoch || !registryKnown) return;
        if (readDevice()) throw new Error('Device changed in another tab');
        const generation = requestId();
        localStorage.setItem(
          deviceKey,
          JSON.stringify({
            scope: cacheScope,
            generation,
            rows: [],
            notes: []
          })
        );
        deviceGeneration = generation;
        deviceToggle.setAttribute('aria-checked', 'true');
      });
      if (epoch !== draftAccountEpoch) return;
      for (const id of drafts.keys()) void saveDeviceDraft(id);
    }
    saveTabDrafts();
  } catch {
    deviceUnavailable();
  } finally {
    changingDevice = false;
    controls();
  }
};

window.addEventListener('storage', event => {
  if (!deviceGeneration || (event.key && event.key !== deviceKey)) return;
  try {
    const state = readDevice();
    if (state?.generation !== deviceGeneration) {
      forgetDevice();
      saveTabDrafts();
    } else {
      offlineNote = state.notes[0];
      for (const [id, composition] of drafts) {
        if (tabOnlyTopics.has(id)) continue;
        if (
          state.rows.find(row => row[0] === id)?.[4] !== draftVersions.get(id)
        )
          composition.deviceError = true;
      }
    }
    controls();
  } catch {
    deviceUnavailable();
  }
});

function offlineEnabled() {
  const consent = offlineReadingConsent();
  return Boolean(
    offlineLease &&
    consent?.scope === cacheScope &&
    consent.lease === offlineLease
  );
}

offlineToggle.onclick = async () => {
  if (changingOffline || offlineToggle.disabled) return;
  const owner = connection;
  const scope = cacheScope;
  const verified = () =>
    connection === owner &&
    cacheScope === scope &&
    phase === 'ready' &&
    navigator.onLine;
  changingOffline = true;
  text(offlineStatus, '');
  controls();
  try {
    if (offlineEnabled()) {
      revokeOfflineReading();
      return;
    }
    const expected = localStorage.getItem(offlineReadingKey);
    const identity = await signedInAccount(owner);
    if (identity !== account) {
      invalidateAccount();
      accountEvents.postMessage('identity-changed');
      disconnected();
      return;
    }
    const checked = listingTime();
    const listing = await owner.client.listTopics();
    if (!verified()) return;
    const workers = navigator.serviceWorker;
    const registration = await workers.register('/push-worker.js');
    const ready = await Promise.race([
      workers.ready,
      new Promise(resolve => setTimeout(resolve, 8000))
    ]);
    if (
      ready?.scope !== registration.scope ||
      ready?.active?.scriptURL !==
        new URL('/push-worker.js', location.origin).href ||
      !(await updateOfflineTopics(owner, listing, checked, {
        expected,
        verified
      }))
    )
      throw new Error('Offline reading unavailable');
  } catch (error) {
    if (error.reason === 'profile_mismatch') {
      invalidateAccount();
      disconnected();
    } else if (cacheScope === scope) {
      text(
        offlineStatus,
        'Could not change offline reading. Check your connection and browser storage.'
      );
    }
  } finally {
    changingOffline = false;
    controls();
  }
};

window.addEventListener('storage', event => {
  if (!event.key || event.key === offlineReadingKey) controls();
});

useOfflineNote.onclick = async () => {
  if (useOfflineNote.hidden || !offlineNote) return;
  const topic = current;
  const {id, snapshot} = topic;
  const [noteId, value] = offlineNote;
  const version = requestId();
  const moved = await changeDevice(state => {
    if (
      topic !== current ||
      !topic.fresh ||
      !navigator.onLine ||
      topic.snapshot.fence !== snapshot.fence ||
      useOfflineNote.hidden ||
      drafts.has(id) ||
      state.rows.some(row => row[0] === id) ||
      state.notes[0]?.[0] !== noteId ||
      state.notes[0][1] !== value ||
      typeof value !== 'string' ||
      !value ||
      value.length > tabDraftTextLimit
    )
      return false;
    state.notes.shift();
    state.rows.push([id, 'offline', value, 0, version]);
    return true;
  });
  if (moved) {
    if (current?.id === id) cancelAttachmentWork();
    tabOnlyTopics.delete(id);
    draftVersions.set(id, version);
    drafts.set(id, {value, fence: 'offline', images: []});
    markDraft(id);
    showDraft(id);
  } else if (topic === current) {
    notices.set(
      operationKey(id),
      'Couldn’t move this note. Reopen Wings and try an empty topic.'
    );
  }
  controls();
};

function saveTabDrafts(leaving = false) {
  clearTimeout(draftSaveTimer);
  draftSaveTimer = undefined;
  if (!cacheScope || loadedDraftScope !== cacheScope) return;
  const scope = JSON.stringify(cacheScope);
  const entries = [];
  let remaining = tabDraftStorageLimit - scope.length - 8;
  const records = [];
  const now = Date.now();
  for (const entry of outbox.values()) {
    const {id, fence, submissionId, state, admission, composition, time} =
      entry;
    if (entry.voice && (state === 'prepared' || state === 'failed')) continue;
    if (now - time >= outboxLifetime) {
      entry.expired = entry.localOnly = true;
      continue;
    }
    const fields = [
      id,
      fence,
      submissionId,
      entry.queue
        ? `queue:${state}`
        : entry.steer && state !== 'failed'
          ? 'steer'
          : state,
      admission,
      time,
      draftFlags(composition)
    ];
    const prefix = JSON.stringify(fields).slice(0, -1);
    const suffix = entry.origin ? `,"${entry.origin}"]` : ']';
    records.push({entry, prefix, suffix});
    remaining -= prefix.length + suffix.length + 6; // comma, null, separator
  }
  const deliveries = records.map(({entry, prefix, suffix}) => {
    const value = entry.textUnavailable ? null : entry.composition.value;
    const body = JSON.stringify(value);
    entry.localOnly = Boolean(
      value && (value.length > tabDraftTextLimit || body.length - 4 > remaining)
    );
    if (entry.localOnly) return `${prefix},null${suffix}`;
    remaining -= body.length - 4;
    return `${prefix},${body}${suffix}`;
  });
  // ponytail: keep the newest bounded drafts; oversized text stays in memory.
  const active = [...drafts];
  if (leaving)
    for (const id of pendingDraftWrites.keys())
      if (!drafts.has(id)) active.push([id]);
  for (const [id, composition] of active.reverse()) {
    const {value = '', fence} = composition ?? {};
    if ((composition && !fence) || value.length > tabDraftTextLimit) continue;
    // Only journal an interrupted device edit or clear on teardown. Never
    // leave a second editable copy of a successfully saved device draft.
    const pending = leaving && pendingDraftWrites.has(id);
    if (deviceGeneration && value && !pending && !tabOnlyTopics.has(id))
      continue;
    const fields = [
      id,
      fence,
      value,
      composition ? draftFlags(composition) : 0
    ];
    if (pending) fields.push(deviceGeneration, draftVersions.get(id) ?? null);
    const entry = JSON.stringify(fields);
    const size = entry.length + Number(entries.length > 0);
    if (size > remaining) continue;
    entries.push(entry);
    remaining -= size;
    if (entries.length === tabDraftLimit) break;
  }
  try {
    if (entries.length || deliveries.length)
      sessionStorage.setItem(
        tabDraftKey,
        `[${scope},[${entries.reverse().join(',')}],[${deliveries.join(',')}]]`
      );
    else sessionStorage.removeItem(tabDraftKey);
  } catch {
    // A failed overwrite must not leave an older, possibly submitted draft.
    discardTabDrafts();
    for (const entry of outbox.values()) entry.localOnly = true;
  }
}

function discardTabDrafts() {
  try {
    sessionStorage.removeItem(tabDraftKey);
  } catch {} // Memory drafts still work if storage is blocked.
  try {
    // Never read the old unscoped markers.
    for (const key of Object.keys(sessionStorage))
      if (key.startsWith('channels.webapp.delivery:'))
        sessionStorage.removeItem(key);
  } catch {}
}

function loadTabDrafts() {
  if (loadedDraftScope === cacheScope) return;
  loadedDraftScope = cacheScope;
  try {
    const saved = sessionStorage.getItem(tabDraftKey);
    if (!saved) return;
    const state = saved.length <= tabDraftStorageLimit && JSON.parse(saved);
    if (
      state?.[0] !== cacheScope ||
      !Array.isArray(state[1]) ||
      state[1].length > tabDraftLimit ||
      (state[2] !== undefined &&
        (!Array.isArray(state[2]) || state[2].length > outboxLimit))
    ) {
      discardTabDrafts();
      return;
    }
    for (const entry of state[1]) {
      if (!Array.isArray(entry)) continue;
      const [id, fence, value, flags, generation, version] = entry;
      if (!topics.has(id)) continue;
      if (generation !== undefined) {
        if (
          generation !== deviceGeneration ||
          version !== (draftVersions.get(id) ?? null)
        )
          continue;
        if (fence === null && value === '' && flags === 0) {
          drafts.delete(id);
          void saveDeviceDraft(id);
          continue;
        }
      }
      if (
        typeof fence === 'string' &&
        fence &&
        typeof value === 'string' &&
        value.length <= tabDraftTextLimit &&
        validDraftFlags(flags) &&
        (value || flags & 3)
      ) {
        if (generation === undefined && drafts.has(id)) tabOnlyTopics.add(id);
        rememberDraft(id, restoreComposition(value, fence, flags));
      }
    }
    for (const entry of state[2] ?? []) {
      if (!Array.isArray(entry)) continue;
      const [
        id,
        fence,
        submissionId,
        kind,
        admission,
        time,
        flags,
        value,
        origin
      ] = entry;
      const queue = typeof kind === 'string' && kind.startsWith('queue:');
      const status = queue ? kind.slice(6) : kind;
      const steer = !queue && status === 'steer';
      if (
        !topics.has(id) ||
        (topics.get(id).historyTarget !== fence &&
          status !== 'failed' &&
          !steer) ||
        !bindingPattern.test(fence) ||
        !submissionPattern.test(submissionId) ||
        (!steer &&
          !['prepared', 'attempted', 'accepted', 'failed'].includes(status)) ||
        (admission !== null && !submissionPattern.test(admission)) ||
        !Number.isSafeInteger(time) ||
        time > Date.now() ||
        Date.now() - time >= outboxLifetime ||
        !validDraftFlags(flags) ||
        (value !== null &&
          (typeof value !== 'string' || value.length > tabDraftTextLimit))
      )
        continue;
      const composition = restoreComposition(value ?? '', fence, flags);
      const delivery = {
        id,
        fence,
        submissionId,
        admission,
        origin: submissionPattern.test(origin ?? '') ? origin : undefined,
        time,
        composition,
        steer,
        queue,
        // An opener can copy sessionStorage while the original tab is still
        // sending. Only a completed pagehide or explicit refusal proves unsent.
        state: steer
          ? 'unconfirmed'
          : status === 'prepared'
            ? 'attempted'
            : status,
        checks: 0,
        textUnavailable: value === null
      };
      outbox.set(submissionId, delivery);
      if (
        delivery.state === 'failed' &&
        !delivery.textUnavailable &&
        !drafts.has(id)
      ) {
        restoreSubmittedDraft(delivery);
        notices.set(operationKey(id), 'Not sent.');
      }
    }
    saveTabDrafts();
  } catch {
    discardTabDrafts();
  }
}

function rememberDraft(id, composition) {
  if (id === current?.id) draftRevision++;
  const existed = drafts.delete(id);
  if (
    composition.value ||
    composition.images.length ||
    composition.reply ||
    composition.omitted
  ) {
    drafts.set(id, composition);
    clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(saveTabDrafts, 200);
  } else if (existed) saveTabDrafts();
  void saveDeviceDraft(id);
}

function rememberDraftView() {
  if (
    document.activeElement !== draft ||
    !current ||
    current.restoreDraftView ||
    location.hash !== chatHash + encodeURIComponent(current.id)
  )
    return;
  const composition = drafts.get(current?.id);
  if (!composition) return;
  composition.selection = [
    draft.selectionStart,
    draft.selectionEnd,
    draft.selectionDirection
  ];
  composition.scrollTop = draft.scrollTop;
}

function showDraft(id) {
  if (current?.id === id) {
    const composition = drafts.get(id);
    draft.value = composition?.value ?? '';
    current.restoreDraftView = Boolean(
      composition?.selection || composition?.scrollTop
    );
    draft.scrollTop = 0;
    renderDraftImages();
  }
}

function clearDraft(id, deleting = false) {
  if (current?.id === id) cancelAttachmentWork();
  releaseDraft(drafts.get(id));
  drafts.delete(id);
  void saveDeviceDraft(id, deleting);
  showDraft(id);
  saveTabDrafts();
}

function discardTopicDrafts(id, confirmed = true) {
  clearDraft(id, confirmed);
  discardTopicDeliveries(id, {deleting: true});
}

function discardTopicDeliveries(id, {except, keepPreparing, deleting} = {}) {
  for (const entry of outbox.values())
    if (
      entry.id === id &&
      (deleting || !entry.steer) &&
      entry.fence !== except &&
      !(keepPreparing && (entry.state === 'prepared' || entry.submitting))
    )
      removeDelivery(entry);
}

function renderDraftImages() {
  const owner = current;
  const composition = owner && drafts.get(owner.id);
  draftImages.replaceChildren();
  for (const item of composition?.images ?? []) {
    const chip = document.createElement('div');
    chip.className = 'draft-image';
    if (IMAGE_TYPES.includes(item.file.type)) {
      const url = (item.url ??= URL.createObjectURL(item.file));
      const thumb = document.createElement('img');
      thumb.alt = '';
      thumb.src = url;
      thumb.onerror = () => {
        if (item.url !== url) return;
        item.invalid = true;
        if (current === owner && drafts.get(owner.id) === composition) {
          notices.set(
            operationKey(owner.id),
            'This image can’t be previewed. Remove it to send the draft.'
          );
          controls();
        }
      };
      chip.append(thumb);
    }
    const name = document.createElement('span');
    name.textContent = item.file.name;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.innerHTML =
      '<svg class="icon" aria-hidden="true"><use href="#i-close"/></svg>';
    remove.setAttribute('aria-label', `Remove ${item.file.name}`);
    remove.onclick = () => {
      if (current !== owner || draft.readOnly) return;
      composition.images.splice(composition.images.indexOf(item), 1);
      if (item.url) URL.revokeObjectURL(item.url);
      rememberDraft(owner.id, composition);
      notices.delete(operationKey(owner.id));
      renderDraftImages();
      controls();
      (draftImages.querySelector('button') ?? addImage).focus();
    };
    chip.append(name, remove);
    draftImages.append(chip);
  }
  draftImages.hidden = !draftImages.childElementCount;
}

function composerFence(view) {
  return (
    view?.initialized ?? view?.snapshot?.fence ?? view?.cachedHistory?.target
  );
}

function editingFence(view) {
  return (
    composerFence(view) ??
    (phase !== 'ready' && registryKnown ? view?.topic.historyTarget : undefined)
  );
}

function execution(view) {
  return (
    phase === 'ready' &&
    view &&
    connection.client.execution(view.id, composerFence(view) ?? view.bound)
  );
}

function voiceRoute(view) {
  return (
    view &&
    view === current &&
    phase === 'ready' &&
    navigator.onLine &&
    !document.hidden &&
    !app.inert &&
    !settings.open &&
    !taskDialog.open &&
    workspace.hidden &&
    !backPending &&
    !topicsReturn &&
    !view.readFailed &&
    view.notification === undefined &&
    location.hash === chatHash + encodeURIComponent(view.id)
  );
}

function ownsVoice(session) {
  if (
    voiceSession !== session ||
    connection !== session.owner ||
    !voiceRoute(session.view)
  )
    return false;
  const {view, fence, turn, initializedFrom, subscription} = session;
  if (subscription && execution(view)?.subscription !== subscription)
    return false;
  const listed = topics.get(view.id)?.historyTarget;
  if (listed === fence) delete session.initializedFrom;
  return (
    (composerFence(view) === fence &&
      (listed === fence || (initializedFrom && listed === initializedFrom))) ||
    // The listing notification can arrive before our initialize response.
    (turn?.state === 'prepared' &&
      fence.startsWith('empty-') &&
      listed?.startsWith('local-'))
  );
}

function voiceBlocked(id) {
  const key = operationKey(id);
  return (
    operations.has(key) ||
    stopRequested.has(key) ||
    marker(id) ||
    outbox.size >= outboxLimit
  );
}

function voiceIdle(view) {
  return (
    voiceRoute(view) &&
    view.snapshot &&
    !view.snapshot?.partial &&
    !voiceBlocked(view.id) &&
    (execution(view)?.busy ?? view.snapshot?.busy) === false
  );
}

function expandVoice() {
  const session = voiceSession;
  if (!session || session.timer !== undefined || topicVoiceIntent) return;
  text($('#voice-title'), title.textContent);
  text($('#voice-engine'), $('#voice-dock-engine').textContent);
  setVoiceScreenStatus(voiceStatus.textContent);
  const clock = $('#voice-time');
  function tick() {
    const elapsed = Math.floor((performance.now() - session.started) / 1000);
    const minutes = String(Math.floor(elapsed / 60)).padStart(2, '0');
    text(clock, `${minutes}:${String(elapsed % 60).padStart(2, '0')}`);
  }
  tick();
  if (!voiceScreen.open && !voiceScreen.hasAttribute('data-holding'))
    voiceScreen.showModal();
  session.timer = setInterval(tick, 1000);
  session.wave ??= voiceWave($('#voice-wave'));
  session.wave.update(voiceStatus.textContent, session.level);
}

function setVoiceScreenStatus(status) {
  text($('#voice-state'), status);
  voiceAction.toggleAttribute('data-interrupt', status === 'Speaking');
}

function setTopicVoicePending(pending) {
  voiceScreen.toggleAttribute('data-pending', pending);
  voiceCC.disabled = voiceScreenMute.disabled = pending;
}

function minimizeVoice(ending = false) {
  if (topicVoiceIntent) return cancelTopicVoice();
  if (!voiceScreen.open && !voiceScreen.hasAttribute('data-holding')) return;
  clearInterval(voiceSession.timer);
  delete voiceSession.timer;
  voiceSession.wave?.stop();
  voiceSession.wave = null;
  voiceScreen.removeAttribute('data-holding');
  voiceScreen.close();
  if (!ending) voiceExpand.focus({preventScroll: true});
}

function setVoiceMuted(muted) {
  voiceMute.setAttribute('aria-pressed', String(muted));
  voiceScreenMute.setAttribute('aria-pressed', String(muted));
  voiceScreen.toggleAttribute('data-muted', muted);
}

function stopVoice(keepTopicVoice = false) {
  if (!keepTopicVoice) cancelTopicVoice();
  const view = voiceSession?.view ?? (choosingVoice && current);
  if (view && view === current && drafts.has(view.id))
    view.restoreDraftView = true;
  choosingVoice = false;
  const session = voiceSession;
  if (!session) return;
  if (!keepTopicVoice) {
    minimizeVoice(true);
    text($('#voice-title'), '');
  }
  text($('#voice-current'), '');
  text($('#voice-next'), '');
  voiceSession = undefined;
  session.cancel?.();
  session.call?.end();
}

function finishVoice(message) {
  const focused =
    voiceScreen.open ||
    voiceControls.contains(document.activeElement) ||
    voiceChoices.contains(document.activeElement);
  if (message && voiceSession?.view === current)
    notices.set(operationKey(current.id), message);
  stopVoice();
  controls();
  if (focused && voiceRoute(current))
    (voiceStart.disabled ? feed : voiceStart).focus({preventScroll: true});
}

function startVoiceCall(engine, intent) {
  if (
    voiceStart.disabled ||
    voiceSession ||
    topicVoiceIntent !== intent ||
    (engine === 'gpt-live' && connection?.gptLive !== true)
  )
    return;
  if (intent) {
    clearTimeout(intent.timer);
    topicVoiceIntent = undefined;
    setTopicVoicePending(false);
  }
  rememberDraftView();
  choosingVoice = false;
  const session = (voiceSession = {
    view: current,
    owner: connection,
    fence: composerFence(current),
    started: performance.now(),
    level: 0,
    wave: intent?.wave,
    plain: document.createElement('template'),
    subscription: execution(current)?.subscription
  });
  notices.delete(operationKey(current.id));
  setVoiceMuted(false);
  text($('#voice-dock-engine'), engine === 'hermes' ? 'Wings Voice' : 'GPT-Live');
  voiceLevel.style.removeProperty('--voice-level');
  text(voiceStatus, 'Starting voice…');
  try {
    session.call = startVoice({
      engine,
      onTurn(transcript, params) {
        if (voiceSession !== session) return;
        const value = typeof transcript === 'string' ? transcript.trim() : '';
        const valid =
          engine === 'hermes'
            ? params?.voice_turn === true
            : params?.surface === 'voice-live' &&
              typeof params.voice_context === 'string' &&
              params.voice_context.length > 0;
        if (
          !valid ||
          !value ||
          session.turn ||
          !ownsVoice(session) ||
          !voiceIdle(session.view)
        ) {
          finishVoice('Voice message not sent. Start voice again to continue.');
          return;
        }
        void chatAction('send', {session, value, params});
      },
      onStatus(status) {
        if (voiceSession !== session) return;
        text(voiceStatus, status);
        if (!topicVoiceIntent) setVoiceScreenStatus(status);
        session.wave?.update(status, session.level);
      },
      onCaption(current, upcoming = '') {
        if (voiceSession !== session) return;
        text($('#voice-current'), current);
        text($('#voice-next'), upcoming ? ` ${upcoming}` : '');
        voiceCaptions.scrollTop = 0;
      },
      onLevel(level) {
        if (voiceSession !== session || !Number.isFinite(level)) return;
        session.level = Math.max(0, Math.min(1, level));
        if (session.wave)
          session.wave.update(voiceStatus.textContent, session.level);
        else
          voiceLevel.style.setProperty(
            '--voice-level',
            0.45 + 0.55 * session.level
          );
      },
      onEnd(message) {
        if (voiceSession !== session) return;
        session.call = undefined;
        finishVoice(message);
      }
    });
  } catch {
    finishVoice('Could not start voice. Try again.');
    return;
  }
  controls();
  expandVoice();
}

function speakVoiceReply(view, fence, turn, messages, since) {
  const session = voiceSession;
  const delivery = session?.turn;
  if (
    !delivery ||
    view !== session.view ||
    fence !== delivery.fence ||
    !ownsVoice(session)
  )
    return;
  const exact = turn?.submissionId === delivery.submissionId;
  if (exact && turn.failed) {
    finishVoice('Hermes didn’t finish the voice reply.');
    return;
  }
  const idle =
    !operations.has(operationKey(view.id)) &&
    (execution(view)?.busy ?? view.snapshot?.busy) === false;
  const final =
    idle && !view.snapshot?.partial && view.snapshot?.fence === fence
      ? messages.find(
          (row, i) =>
            i >= since &&
            row.role === 'assistant' &&
            !row.truncated &&
            (row.replyFor === delivery.submissionId ||
              (exact && row.id === turn.final))
        )
      : undefined;
  const complete = Boolean(final || (exact && turn.closed));
  const held = idle && marker(view.id);
  const settled = idle && complete && !held;
  if (idle && view.fresh && (!complete || (held && delivery.receiptChecked))) {
    finishVoice(
      'Could not verify the voice reply. Start voice again to continue.'
    );
    return;
  }
  const parts = exact ? turn.parts : [];
  const preview = parts.filter(Boolean).join('\n\n');
  let raw;
  if (settled) {
    const tail = final?.text ?? turn?.completedText;
    if (tail === undefined) raw = preview;
    else if (tail.startsWith(preview)) raw = tail;
    else {
      const last = parts.at(-1);
      // Stock's final is the last segment, not the already-spoken commentary.
      const keepLast =
        turn.sealedParts === parts.length &&
        !(tail && (tail.startsWith(last) || last.startsWith(tail)));
      raw = [...parts.slice(0, keepLast ? parts.length : -1), tail]
        .filter(Boolean)
        .join('\n\n');
    }
  } else if (exact && !turn.closed) raw = preview;
  if (raw === undefined || (!settled && raw === session.spokenRaw)) return;
  session.plain.innerHTML = renderReplyMarkdown(
    raw.split('\n').filter(isQuotableReplyLine).join('\n')
  );
  const spoken = session.plain.content.textContent.trim();
  if (settled) {
    if (session.replyQueued) return;
    session.replyQueued = true;
    // GPT-Live can dispatch its next queued utterance synchronously on done.
    queueMicrotask(() => {
      if (!ownsVoice(session) || session.turn !== delivery) return;
      delete session.turn;
      delete session.spokenRaw;
      delete session.replyQueued;
      session.call.reply(spoken, true);
    });
  } else {
    session.spokenRaw = raw;
    session.call.reply(spoken, false);
  }
}

function cachedMessages(view) {
  return (view.cachedHistory?.preview ?? []).map(row => ({
    ...row,
    files: [],
    cached: true
  }));
}

function showCachedHistory(view, entry) {
  view.cachedHistory = entry;
  renderTopicMessages(view, false);
}

let displayedQuestion;
function showQuestion(view, fence, prompt) {
  if (displayedQuestion === prompt) return;
  displayedQuestion = prompt;
  const region = $('#clarification');
  region.replaceChildren();
  if (!prompt) return;

  const form = document.createElement('form');
  const fields = document.createElement('fieldset');
  const legend = document.createElement('legend');
  legend.textContent = prompt.question;
  fields.append(legend);
  for (const choice of prompt.choices) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = prompt.multi_select ? 'checkbox' : 'radio';
    input.name = 'choice';
    input.value = choice;
    label.append(input, choice);
    fields.append(label);
  }
  const row = document.createElement('div');
  row.className = 'answer';
  const text = document.createElement('input');
  text.type = 'text';
  text.maxLength = 16384;
  text.placeholder = prompt.choices.length ? 'Other answer' : 'Your answer';
  text.setAttribute('aria-label', text.placeholder);
  const submit = document.createElement('button');
  submit.className = 'primary';
  submit.textContent = 'Answer';
  submit.disabled = true;
  const error = document.createElement('div');
  error.setAttribute('role', 'alert');
  row.append(text, submit);
  fields.append(row, error);
  form.append(fields);
  region.append(form);
  region.scrollTop = 0;

  function answer() {
    const values = new FormData(form).getAll('choice');
    if (text.value.trim()) values.push(text.value.trim());
    if (!values.length) return '';
    return prompt.multi_select ? JSON.stringify(values) : values[0];
  }
  form.oninput = event => {
    if (!prompt.multi_select) {
      if (event.target !== text) text.value = '';
      else if (text.value.trim()) {
        const selected = form.querySelector(':checked');
        if (selected) selected.checked = false;
      }
    }
    const value = answer();
    error.textContent = value.length > 16384 ? 'Shorten your answer.' : '';
    submit.disabled = !value || value.length > 16384;
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (
      fields.disabled ||
      submit.disabled ||
      displayedQuestion !== prompt ||
      current?.id !== view.id ||
      composerFence(current) !== fence ||
      execution(current)?.clarification !== prompt
    )
      return;
    const value = answer();
    fields.disabled = true;
    submit.textContent = 'Answering…';
    try {
      await connection.client.answer(view.id, fence, prompt, value);
    } catch {
      fields.disabled = false;
      submit.textContent = 'Answer';
      error.textContent =
        'Couldn’t confirm your answer. Check the question and try again.';
    }
    controls();
  };
}

function controls() {
  const ready = phase === 'ready';
  const topic = current;
  const key = topic && operationKey(topic.id);
  const op = key && operations.get(key);
  const confirmed =
    ready && topic?.fresh && Boolean(topic.snapshot?.fence) && !op;
  const active = execution(topic);
  const busy = active?.busy ?? topic?.snapshot?.busy;
  const running = active?.running;
  if (active && stopRequested.get(key) !== active.runningGeneration)
    stopRequested.delete(key);
  const delivery = topic && marker(topic.id);
  const admitted = delivery?.state === 'accepted';
  const awaitingHistory =
    admitted &&
    !delivery.receiptChecked &&
    delivery.checks < historyChecks.length;
  const deliveryHere =
    ready &&
    !op &&
    delivery &&
    delivery.state !== 'prepared' &&
    delivery.fence === topic.topic.historyTarget;
  const checkingDelivery =
    deliveryHere &&
    !busy &&
    (topic.deliveryCheck ||
      (!topic.readFailed &&
        (!delivery.receiptChecked || delivery.reviewing === topic)));
  const starting = phase === 'connecting';
  const pendingStop = stopRequested.has(key);
  const unresolved = deliveryHere && !busy && !checkingDelivery;
  const composition = topic && drafts.get(topic.id);
  const cannotSteer =
    composition?.reply || composition?.sendOnly || composition?.images.length;
  const fence = composerFence(topic);
  showQuestion(
    topic,
    fence,
    !pendingStop && op !== 'stop' && fence === topic?.topic.historyTarget
      ? active?.clarification
      : undefined
  );
  const staleDraft = composition && fence && composition.fence !== fence;
  const omitted = composition?.omitted;
  const action =
    active?.busy && !composition?.sendOnly && cannotSteer
      ? 'queue'
      : !cannotSteer && Number.isSafeInteger(active?.runningGeneration)
        ? 'steer'
        : 'send';
  const queueing = action === 'queue';
  let pendingQueue = false,
    unconfirmedQueue = false,
    queued = 0;
  for (const entry of outbox.values()) {
    if (!entry.queue || entry.id !== topic?.id || entry.fence !== fence)
      continue;
    if (entry.submitting && pendingSend(entry)) pendingQueue = true;
    else if (entry.state === 'attempted') unconfirmedQueue = true;
    else if (
      entry.state === 'accepted' &&
      active?.pending?.some(
        pending =>
          pending.admission_id === entry.admission &&
          pending.status === 'queued'
      )
    )
      queued++;
  }
  const canSend =
    navigator.onLine &&
    !op &&
    fence &&
    (confirmed ||
      (active && !busy && topic.terminalGap && !topic.readFailed) ||
      (!backPending &&
        !topic.readFailed &&
        !topic.topic.running &&
        !pendingStop &&
        topics.get(topic.id)?.historyTarget === fence));
  if (voiceSession && !ownsVoice(voiceSession)) stopVoice();
  if (choosingVoice && !voiceRoute(topic)) stopVoice();
  const inVoice = Boolean(voiceSession || choosingVoice);
  voiceStart.disabled =
    !fence ||
    topics.get(topic?.id)?.historyTarget !== fence ||
    !voiceIdle(topic);
  hermesVoice.disabled = gptLive.disabled = voiceStart.disabled;
  if (topicVoiceIntent?.view && !canOpenTopicVoice(topicVoiceIntent))
    cancelTopicVoice();
  gptLive.hidden = connection?.gptLive !== true;
  typedEntry.hidden = inVoice;
  voiceChoices.hidden = !choosingVoice;
  voiceControls.hidden = !voiceSession;
  draft.disabled = !editingFence(topic);
  draft.readOnly = inVoice;
  addImage.disabled = !attachmentFence();
  if (addImage.disabled) attachmentOptions.hidePopover();
  if (pickerOwner && !ownsAttachmentContext(pickerOwner))
    pickerOwner = undefined;
  if (photoConversion && !ownsAttachmentContext(photoConversion))
    photoConversion = undefined;
  if (photoConversion) addImage.setAttribute('aria-disabled', 'true');
  else addImage.removeAttribute('aria-disabled');
  for (const button of draftImages.querySelectorAll('button'))
    button.disabled = draft.readOnly;
  const reply = composition?.reply;
  replyDraft.hidden = inVoice || !reply;
  text(replyExcerpt, reply ?? '');
  removeReply.disabled = draft.readOnly;
  const images = composition?.images ?? [];
  draftImages.hidden = inVoice || !images.length;
  const hasText = Boolean(draft.value.trim());
  const blocked =
    inVoice ||
    Boolean(photoConversion) ||
    !composition ||
    staleDraft ||
    Boolean(omitted) ||
    pendingQueue ||
    outbox.size >= outboxLimit;
  const hasMessage =
    (hasText || (!reply && images.length)) &&
    !images.some(item => item.invalid);
  queueAllowed = Boolean(
    active?.busy &&
    !blocked &&
    !composition.sendOnly &&
    hasMessage &&
    navigator.onLine &&
    fence &&
    topics.get(topic.id)?.historyTarget === fence &&
    !op &&
    !topic.readFailed &&
    !pendingStop
  );
  const sending =
    op === 'send' ||
    (ready && awaitingHistory && !delivery.queue && !busy && !topic.readFailed);
  send.dataset.action = action;
  send.toggleAttribute('data-sending', sending);
  const glyph = sending
    ? 'send-spinner'
    : queueing
      ? 'queue-icon'
      : action === 'steer'
        ? 'steer-arrow'
        : 'send-arrow';
  if (glyph !== sendGlyph) {
    sendIcon.setAttribute('d', sendGlyphs[glyph]);
    sendIcon.setAttribute('class', glyph);
    sendGlyph = glyph;
  }
  const sendLabel = sending
    ? 'Sending message'
    : queueing
      ? 'Queue'
      : action === 'steer'
        ? 'Steer'
        : 'Send';
  send.setAttribute('aria-label', sendLabel);
  send.title =
    !sending && action === 'steer'
      ? 'Steer this reply (text only); hold or right-click to queue'
      : !sending && queueing
        ? 'Queue for a separate reply'
        : (reply || composition?.sendOnly) && busy
          ? 'Send when Hermes is idle'
          : sendLabel;
  const canOpenQueue = !sending && action === 'steer' && queueAllowed;
  if (!sending && action === 'steer')
    send.setAttribute('aria-describedby', 'steer-hint');
  else send.removeAttribute('aria-describedby');
  if (queueIntent && (!canOpenQueue || !ownsSubmitIntent(queueIntent)))
    queueOptions.hidePopover();
  if (canOpenQueue) {
    send.setAttribute('aria-controls', queueOptions.id);
    send.setAttribute('aria-expanded', String(Boolean(queueIntent)));
    send.setAttribute('aria-keyshortcuts', 'Shift+F10 ContextMenu');
  } else {
    send.removeAttribute('aria-controls');
    send.removeAttribute('aria-expanded');
    send.removeAttribute('aria-keyshortcuts');
  }
  send.disabled = queueing
    ? !queueAllowed
    : blocked ||
      (action === 'steer'
        ? Boolean(op) ||
          topic.readFailed ||
          pendingStop ||
          (delivery && !admitted) ||
          !hasText
        : !canSend || busy || Boolean(delivery) || !hasMessage);
  review.hidden = inVoice || !confirmed || !(staleDraft || omitted);
  text(review, omitted ? 'Use draft as shown' : 'Use draft in this context');
  deviceToggle.disabled = !registryKnown || changingDevice;
  const trustedOffline = offlineEnabled();
  offlineToggle.setAttribute('aria-checked', String(trustedOffline));
  offlineToggle.disabled =
    changingOffline || !(trustedOffline || (ready && navigator.onLine));
  useOfflineNote.hidden =
    inVoice ||
    Boolean(photoConversion) ||
    !confirmed ||
    !offlineNote ||
    Boolean(composition || delivery || recoverableDraft(topic.id));
  stop.hidden = !running;
  search.disabled = files.disabled =
    !topic?.snapshot || topic.snapshot.partial || topic.notification !== undefined;
  newTopic.disabled =
    (compact.matches || topicForm.hidden) &&
    (!ready || backPending || Boolean(creation));
  syncChatBack();
  const staleFresh =
    freshIntent &&
    (topic !== freshIntent.view ||
      connection !== freshIntent.owner ||
      topic.snapshot?.fence !== freshIntent.fence ||
      topic.topic.name !== freshIntent.name ||
      Boolean(topic.topic.pinned) !== freshIntent.pinned);
  openTopicSettings.disabled = !topic;
  pin.disabled = !confirmed;
  text(
    pin.querySelector('span'),
    topic?.topic.pinned ? 'Unpin topic' : 'Pin topic'
  );
  stop.disabled = !running || Boolean(op) || topic.readFailed || pendingStop;
  const blockedFresh = busy || Boolean(delivery);
  const actionNote =
    !ready || topic?.readFailed
      ? 'Reconnect before changing this topic.'
      : op
        ? 'Updating topic…'
        : !confirmed
          ? 'Checking current history…'
          : '';
  text($('#action-note'), actionNote);
  if (!topicSettings.hidden) {
    text(
      $('#topic-settings-status'),
      staleFresh
        ? 'This topic changed. Cancel and try again.'
        : !ready || topic?.readFailed
          ? 'Reconnect before changing this topic.'
          : ''
    );
    text($('#topic-emoji-error'), emojiEditor.edit?.error || '');
    freshButton.disabled = !confirmed || blockedFresh || settingsBackPending;
    const deleting = op === 'delete';
    const staleDelete =
      deleteIntent &&
      (topic !== deleteIntent.view ||
        topic.snapshot?.fence !== deleteIntent.fence ||
        topic.topic.name !== deleteIntent.name);
    deleteButton.disabled =
      !confirmed || settingsBackPending || Boolean(staleDelete);
    cancelDelete.disabled = settingsBack.disabled = deleting;
    if (staleDelete)
      text(deleteError, 'This topic changed. Cancel and try again.');
    freshForm.querySelector('[type=submit]').disabled =
      freshButton.disabled ||
      Boolean(staleFresh) ||
      topicEditors.some(editor => editor.edit);
    for (const editor of topicEditors) {
      const locked =
        !ready ||
        !topic?.snapshot ||
        topic.readFailed ||
        settingsBackPending ||
        Boolean(deleteIntent);
      const saving = Boolean(editor.edit?.saving);
      if (editor === topicModel) controlModel(editor, locked, saving);
      else editor.field.readOnly = locked || saving;
    }
  }
  if (settings.open)
    controlModel(appModel, !ready, Boolean(appModelView?.saving));
  nameField.readOnly = Boolean(creation);
  taskSubmit.disabled = !ready || nameField.readOnly || !nameField.value.trim();
  if (!topicForm.hidden)
    text(
      taskError,
      creation
        ? 'Creating topic…'
        : !ready
          ? 'Reconnect to create this topic.'
          : topicNameError
    );
  const showCreationNotice = ready && unconfirmedCreation;
  topicCreationNotice.classList.toggle('sr', !showCreationNotice);
  text(
    topicCreationNotice,
    showCreationNotice
      ? 'Topic creation wasn’t confirmed. Check Topics before trying again.'
      : ''
  );
  $('#topics-empty').hidden = !registryKnown || topics.size > 0;
  const recovery = ready
    ? ''
    : !navigator.onLine
      ? 'Offline'
      : failureStatus;
  const retry = Boolean(recovery) && !suspended;
  if (registryKnown || suspended) {
    clearTimeout(topicsSkeletonTimer);
    topicsSkeletonTimer = undefined;
    topicsSkeleton.hidden = true;
  } else if (topicsSkeleton.hidden && topicsSkeletonTimer === undefined) {
    topicsSkeletonTimer = setTimeout(() => {
      topicsSkeletonTimer = undefined;
      topicsSkeleton.hidden = false;
    }, loadingGraceMs);
  }
  topicRowsState.setAttribute('aria-busy', String(!ready));
  topicRows.toggleAttribute(
    'data-jobs-unverified',
    !connection?.topicJobsVerified
  );
  $('#topics-resume').hidden = !ready || !topicsNote;
  resume.hidden = !ready || !topic?.readFailed;
  topicsRetry.hidden = !retry || !!current;
  chatRetry.hidden = !retry || !current;
  topicsRetry.ariaDisabled = chatRetry.ariaDisabled = String(starting);
  topicsStatus.classList.toggle('sr', !ready && !recovery);
  text(
    topicsStatus,
    ready
      ? topicsNote
      : current
        ? ''
        : recovery || (registryKnown || suspended ? '' : 'Connecting to Hermes…')
  );
  const label = !ready
    ? recovery
    : topic?.readFailed
      ? 'History unavailable'
      : op === 'send'
        ? 'Sending…'
        : op === 'stop'
          ? 'Stopping…'
          : op === 'steer'
            ? 'Requesting steering…'
            : op
              ? 'Updating topic…'
              : pendingStop
                ? 'Stopping…'
                : busy
                  ? running
                    ? topic.toolLabel || 'Receiving reply'
                    : 'Waiting for Hermes…'
                  : !topic?.fresh
                    ? fence
                      ? 'Checking history…'
                      : 'Loading thread…'
                    : awaitingHistory
                      ? 'Waiting for history…'
                      : checkingDelivery
                        ? 'Checking delivery…'
                        : 'Ready';
  text(
    $('#chat-status'),
    ready && photoConversion ? 'Preparing photos…' : label
  );
  $('#chat-status').classList.toggle('sr', !recovery);
  $('#chat-status').hidden = Boolean(voiceSession);
  text(
    $('#queue-status'),
    inVoice
      ? ''
      : [
          queued && `${queued} queued`,
          pendingQueue && 'Queueing…',
          unconfirmedQueue && busy && 'Waiting to check queue delivery…'
        ]
          .filter(Boolean)
          .join(' · ')
  );
  text(
    $('#background-status'),
    ready && !busy && !topicsNote && topics.get(topic?.id)?.backgroundRunning
      ? 'Background work running'
      : ''
  );
  replyComet.hidden =
    !running || topic.readFailed || op === 'stop' || pendingStop;
  $('#feed').setAttribute(
    'aria-busy',
    String(
      Boolean(
        topic &&
        ready &&
        !topic.snapshot &&
        !topic.cachedHistory &&
        !topic.readFailed
      )
    )
  );
  const deliveryNotice = unresolved
    ? admitted
      ? 'Hermes accepted the message, but it isn’t in history yet.'
      : 'Delivery wasn’t confirmed.'
    : '';
  const deliveryCopy = unresolved ? delivery : undefined;
  const earlierDraft = topic && recoverableDraft(topic.id);
  const uncertainSteer =
    earlierDraft?.steer && earlierDraft.state === 'unconfirmed';
  text(
    $('#notice'),
    [
      ready &&
        (topic?.readFailed
          ? 'Could not load this conversation. Try again.'
          : key && notices.get(key)),
      topic?.messageUnavailable && 'That message is no longer available.',
      deliveryNotice,
      unresolved &&
        !topic.readFailed &&
        delivery.checkFailed &&
        'Could not check delivery. Try again.',
      unresolved && delivery.copyNotice,
      unresolved &&
        (delivery.reviewed
          ? 'Dismissing removes this local copy, including any attachments. Nothing will be resent.'
          : 'Check delivery before dismissing. Nothing will be resent.'),
      deliveryCopy?.textUnavailable &&
        'Message text wasn’t saved on this device.',
      deliveryCopy?.localOnly &&
        'This send can only be recovered in this open tab.',
      deliveryCopy?.composition.omitted &&
        `${omittedDraftParts[deliveryCopy.composition.omitted]} not restored.`,
      uncertainSteer &&
        (composition && !earlierDraft.textUnavailable
          ? 'Steering wasn’t confirmed. Send or clear this draft to recover guidance.'
          : 'Steering wasn’t confirmed.'),
      earlierDraft?.textUnavailable &&
        (uncertainSteer
          ? 'Guidance text wasn’t saved.'
          : 'An earlier message was not sent. Its text wasn’t saved on this device.'),
      !uncertainSteer &&
        earlierDraft?.composition.omitted &&
        `${omittedDraftParts[earlierDraft.composition.omitted]} not restored.`,
      earlierDraft?.localOnly &&
        'This text can only be recovered in this open tab.',
      earlierDraft &&
      !uncertainSteer &&
      !earlierDraft.textUnavailable &&
      composition
        ? 'Send or clear the current draft to recover the earlier text.'
        : '',
      outbox.size >= outboxLimit &&
        'Wait for an earlier message or check delivery before sending more.',
      reply && busy && !op && !queueing
        ? 'Send your reply when Hermes is idle.'
        : '',
      deviceGeneration &&
        composition?.deviceError &&
        'Couldn’t update this device draft. Another tab may have changed it. Copy your text before closing.',
      composition?.fence === 'offline' &&
        'Review this offline note before using it in this topic.',
      ready && topicsNote,
      omitted
        ? `${omittedDraftParts[omitted]} not restored. Review the draft before sending.`
        : '',
      staleDraft && composition.fence !== 'offline'
        ? 'This draft was written in an earlier context. Review the conversation before using it here.'
        : ''
    ]
      .filter(Boolean)
      .join(' ')
  );
  dismissSteer.hidden = inVoice || !uncertainSteer;
  recoverDraft.hidden =
    inVoice || !earlierDraft || (uncertainSteer && earlierDraft.textUnavailable);
  recoverDraft.disabled =
    !fence ||
    (!earlierDraft?.textUnavailable &&
      Boolean(composition || pickerOwner || photoConversion)) ||
    draft.readOnly;
  text(
    recoverDraft,
    uncertainSteer
      ? 'Recover'
      : earlierDraft?.textUnavailable
        ? 'Dismiss unsent message'
        : 'Recover unsent draft'
  );
  recoverDraft.ariaLabel = uncertainSteer ? 'Recover unconfirmed guidance' : null;
  $('#resume-sending').hidden = !unresolved;
  $('#dismiss-delivery').hidden = !unresolved || !delivery.reviewed;
  if (copyDelivery)
    copyDelivery.hidden =
      inVoice || $('#dismiss-delivery').hidden || !delivery?.composition.value;
  if (topic?.restoreDraftView === true && !draft.disabled && !inVoice) {
    // Let the browser settle the new route and composer layout before restoring.
    const frame = requestAnimationFrame(() => {
      if (current !== topic || topic.restoreDraftView !== frame) return;
      if (draft.disabled || voiceSession || choosingVoice) {
        topic.restoreDraftView = true;
        return;
      }
      delete topic.restoreDraftView;
      const saved = drafts.get(topic.id);
      draft.scrollTop = saved?.scrollTop ?? 0;
      if (saved?.selection) draft.setSelectionRange(...saved.selection);
    });
    topic.restoreDraftView = frame;
  }
}

function updateCurrentRow() {
  const count = visibleUnreadCount(current?.topic);
  text($('#latest-unread'), count ? `${count} unread` : '');
  for (const [id, button] of topicButtons) {
    if (current?.id === id) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
  }
}
function renderTopicEmoji(element, emoji, fallback) {
  text(element, emoji || fallback);
  element.classList.toggle('topic-emoji', Boolean(emoji));
}

const inboxPreference = 'channels.inbox-previews';
let inboxEnabled = true;
try {
  inboxEnabled = localStorage.getItem(inboxPreference) !== 'off';
} catch {}

const visibleInboxRows = new Set();
const inboxObserver = new IntersectionObserver(
  entries => {
    for (const entry of entries) {
      if (entry.intersectionRatio > 0) visibleInboxRows.add(entry.target);
      else visibleInboxRows.delete(entry.target);
    }
    scheduleInbox();
  },
  {root: topicsPane}
);

function describeInboxRow(button) {
  const draft = !button.querySelector('.draft-mark').hidden;
  const preview = button.querySelector('.topic-preview').textContent;
  const description = [draft ? 'Draft' : '', preview]
    .filter(Boolean)
    .join('. ');
  if (description) {
    if (button.getAttribute('aria-description') !== description)
      button.setAttribute('aria-description', description);
  } else button.removeAttribute('aria-description');
}

function paintInboxPreview(button, value = '') {
  if (button.querySelector('.topic-preview').textContent === value) return;
  text(button.querySelector('.topic-preview'), value);
  describeInboxRow(button);
}

function clearInboxPending(read) {
  clearTimeout(read?.reveal);
  if (!read || read.reveal !== undefined) return;
  for (const id of read.entries.keys())
    topicButtons.get(id)?.removeAttribute('data-preview-pending');
}

function clearInbox(owner) {
  clearInboxPending(owner?.inboxReading);
  owner?.inbox?.clear();
  for (const button of topicButtons.values()) paintInboxPreview(button);
}

function stopInbox(owner) {
  const read = owner?.inboxReading;
  if (!read || read.stopped) return;
  read.stopped = true;
  clearInboxPending(read);
  for (const [id, entry] of read.entries)
    if (owner.inbox.get(id) === entry) owner.inbox.delete(id);
  void owner.client.inboxPreviews([], owner.auth.signal).catch(() => {});
}

function paintInboxPreference() {
  inboxToggle.ariaChecked = String(inboxEnabled);
  topicRows.toggleAttribute('data-previews-off', !inboxEnabled);
  const owner = connection;
  if (!inboxEnabled) stopInbox(owner);
  for (const [id, button] of topicButtons)
    paintInboxPreview(button, inboxValue(owner, id, topics.get(id)));
  scheduleInbox();
}

inboxToggle.onclick = () => {
  inboxEnabled = !inboxEnabled;
  try {
    if (inboxEnabled) localStorage.removeItem(inboxPreference);
    else localStorage.setItem(inboxPreference, 'off');
  } catch {}
  paintInboxPreference();
};
window.addEventListener('storage', event => {
  if (event.key !== inboxPreference && event.key !== null) return;
  inboxEnabled = event.newValue !== 'off';
  paintInboxPreference();
});

function inboxAllowed(owner) {
  return (
    owner &&
    owner === connection &&
    phase === 'ready' &&
    !topicsNote &&
    navigator.onLine &&
    inboxEnabled
  );
}

function sameInboxActivity(previous, current) {
  return (
    current &&
    !current.running &&
    previous.historyTarget === current.historyTarget &&
    previous.activityAt === current.activityAt &&
    previous.activityEvent === current.activityEvent
  );
}

function inboxValue(owner, id, topic) {
  if (!inboxAllowed(owner)) return;
  const entry = owner.inbox?.get(id);
  if (entry && sameInboxActivity(entry.topic, topic)) return entry.value;
}

function invalidateInboxTopic(owner, id) {
  owner?.inbox?.delete(id);
  const button = topicButtons.get(id);
  if (!button) return;
  button.removeAttribute('data-preview-pending');
  paintInboxPreview(button);
}

function scheduleInbox(delay) {
  const owner = connection;
  if (
    !inboxAllowed(owner) ||
    owner.inboxTimer ||
    owner.inboxReading ||
    owner.listing ||
    document.hidden ||
    !topicFilter.hidden ||
    !visibleInboxRows.size
  )
    return;
  // The first observer delivery already batches the initial viewport.
  // Keep the debounce for later scroll and listing changes.
  delay ??= owner.inbox ? 100 : 0;
  owner.inboxTimer = setTimeout(() => {
    owner.inboxTimer = undefined;
    void readVisibleInbox(owner);
  }, delay);
}

async function readVisibleInbox(owner) {
  if (
    !inboxAllowed(owner) ||
    owner.listing ||
    document.hidden ||
    !topicFilter.hidden
  )
    return;
  const bounds = topicsPane.getBoundingClientRect();
  const top = Math.max(
    bounds.top,
    topicListTools.getBoundingClientRect().bottom
  );
  const inbox = (owner.inbox ??= new Map());
  const entries = new Map();
  const targets = [];
  for (const button of visibleInboxRows) {
    const id = button.dataset.topicId;
    const topic = topics.get(id);
    if (
      !topic?.historyTarget?.startsWith('local-') ||
      topic.running ||
      inbox.has(id)
    )
      continue;
    const row = button.getBoundingClientRect();
    if (
      !row.width ||
      !row.height ||
      row.bottom <= top ||
      row.top >= bounds.bottom
    )
      continue;
    const entry = {topic};
    inbox.set(id, entry);
    entries.set(id, entry);
    targets.push([id, topic.historyTarget]);
    if (targets.length === 32) break;
  }
  if (!targets.length) return;
  const read = (owner.inboxReading = {entries});
  read.reveal = setTimeout(() => {
    read.reveal = undefined;
    if (
      read.stopped ||
      !inboxAllowed(owner) ||
      document.hidden ||
      !topicFilter.hidden
    )
      return;
    // A verified empty latest context needs no loading cue.
    for (const [id, entry] of entries) {
      if (
        inbox.get(id) === entry &&
        sameInboxActivity(entry.topic, topics.get(id)) &&
        searchableHistory(id)?.parts.at(-1)?.size !== 0
      )
        topicButtons.get(id)?.setAttribute('data-preview-pending', '');
    }
  }, loadingGraceMs);
  try {
    const values = await owner.client.inboxPreviews(targets, owner.auth.signal);
    if (read.stopped || !inboxAllowed(owner)) return;
    for (const [id, entry] of entries) {
      if (
        inbox.get(id) === entry &&
        sameInboxActivity(entry.topic, topics.get(id))
      ) {
        entry.value = values.get(id);
        if (!owner.listing) paintInboxPreview(topicButtons.get(id), entry.value);
      }
    }
  } catch {
    // A terminal refusal stays blank until the listing invalidates its entry.
  } finally {
    clearInboxPending(read);
    owner.inboxReading = undefined;
    scheduleInbox(0);
  }
}

const inboxWeekday = new Intl.DateTimeFormat(undefined, {weekday: 'short'});
const inboxDate = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric'
});
const inboxAbsolute = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short'
});
function paintInboxTime(element, seconds, now) {
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 8.64e12) {
    element.hidden = true;
    return;
  }
  const time = seconds * 1000;
  const minutes = Math.floor((now - time) / 60000);
  const date = new Date(time);
  let label;
  if (minutes === 0) label = 'Now';
  else if (minutes > 0 && minutes < 60) label = `${minutes}m`;
  else if (minutes >= 60 && minutes < 1440) label = `${Math.floor(minutes / 60)}h`;
  else if (minutes >= 1440 && minutes < 10080) label = inboxWeekday.format(date);
  else label = inboxDate.format(date);
  text(element, label);
  const stamp = date.toISOString();
  if (element.dateTime !== stamp) {
    element.dateTime = stamp;
    element.title = inboxAbsolute.format(date);
  }
  element.hidden = false;
}
paintInboxPreference();

const recentLimit = 10;
text($('#recent-limit'), `Up to ${recentLimit} from loaded topics`);

function searchableHistory(id) {
  if (phase !== 'ready' || !navigator.onLine || topicsNote) return;
  const entry = cachedTopicHistory(cacheScope, id);
  if (
    connection.searchable.has(entry) &&
    topics.get(id)?.historyTarget === entry.target
  )
    return entry;
}

function openRecentMessage(id, entry, row) {
  if (backPending || searchableHistory(id) !== entry) {
    renderTopicFilter();
    topicFilterStatus.classList.remove('sr');
    text(topicFilterStatus, 'That message is no longer available.');
    return;
  }
  const alreadyOpen = current?.id === id;
  stopVoice();
  visit(id, false, false);
  delete current.openRead;
  current.recentJump = {target: entry.target, row};
  current.messageUnavailable = false;
  if (alreadyOpen) refreshCurrent();
}

function revealRecentMessage(view) {
  const {target, row} = view.recentJump;
  delete view.recentJump;
  const {fence, messages} = view.snapshot;
  if (target === fence && target === topics.get(view.id)?.historyTarget) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.role === 'separator') break;
      if (message.id !== row.id) continue;
      if (message.role === row.role && message.text === row.text)
        return jump(String(row.id));
      break;
    }
  }
  view.messageUnavailable = true;
}

// Only display projections verified on this connection, never disk previews,
// raw cursor rows, or an archive carried over by background warming.
function recentMatches(query) {
  const found = [];
  if (!query) return found;
  const pattern = searchPattern(query);
  for (const [id, topic] of topics) {
    const entry = searchableHistory(id);
    if (!entry) continue;
    for (let i = entry.preview.length - 1; i >= 0; i--) {
      const row = entry.preview[i];
      if (row.role === 'separator') break;
      if (!row.text || row.truncated) continue;
      const hit = pattern.exec(row.text);
      if (!hit) continue;
      const result = messageResult(
        row,
        hit,
        () => openRecentMessage(id, entry, row),
        topic.name
      );
      result.dataset.message = `${id}:${row.id}`;
      found.push(result);
      if (found.length === recentLimit) return found;
    }
  }
  return found;
}

function updateRecentMessages() {
  if (topicFilterName.value.trim()) renderTopicFilter();
}

let unfilteredScroll = 0;
function renderTopicVisibility(query = '') {
  let hasPins = false;
  let firstRecent;
  let matches = 0;
  for (const [id, topic] of topics) {
    hasPins ||= topic.pinned;
    const match = !query || topic.name.toLowerCase().includes(query);
    const row = topicButtons.get(id).parentElement;
    row.hidden = !match;
    if (!topic.pinned) firstRecent ??= row;
    if (match) matches++;
  }
  pinnedHeading.hidden = !hasPins || Boolean(query);
  recentHeading.hidden = pinnedHeading.hidden || !firstRecent;
  if (!recentHeading.hidden && recentHeading.nextElementSibling !== firstRecent)
    topicRows.insertBefore(recentHeading, firstRecent);
  scheduleInbox();
  return matches;
}

function renderTopicFilter() {
  const query = topicFilterName.value.trim().toLowerCase();
  const matches = renderTopicVisibility(query);
  const found = recentMatches(query);
  const focused = document.activeElement?.dataset.message;
  recentResults.replaceChildren(...found);
  recentMessages.hidden = !found.length;
  if (focused) {
    const next = found.find(item => item.dataset.message === focused);
    (next ?? topicFilterName).focus({preventScroll: true});
  }
  const noMatch = Boolean(query && topics.size && !matches && !found.length);
  topicFilterStatus.classList.toggle('sr', !noMatch);
  const counts = [];
  if (query && matches)
    counts.push(`${matches} ${matches === 1 ? 'topic' : 'topics'}`);
  if (found.length)
    counts.push(
      `${found.length} recent ${found.length === 1 ? 'message' : 'messages'}`
    );
  text(
    topicFilterStatus,
    noMatch
      ? 'No matching topics.'
      : counts.length
        ? `${counts.join(' and ')} found.`
        : ''
  );
}
function setTopicFilter(open, restoreFocus = true) {
  if (open === !topicFilter.hidden) return;
  if (open) unfilteredScroll = topicsPane.scrollTop;
  topicFilter.hidden = !open;
  topicFilterToggle.ariaExpanded = String(open);
  topicFilterToggle.title = open ? 'Close topic search' : 'Search topics';
  topicFilterToggle.ariaLabel = topicFilterToggle.title;
  if (open) {
    stopInbox(connection);
    topicsPane.scrollTop = 0;
    topicFilterName.focus({preventScroll: true});
  } else {
    topicFilterName.value = '';
    renderTopicFilter();
    topicsPane.scrollTop = unfilteredScroll;
    if (restoreFocus) topicFilterToggle.focus({preventScroll: true});
    scheduleInbox();
  }
}
function applyTopicFilter() {
  renderTopicFilter();
  topicsPane.scrollTop = topicFilterName.value.trim() ? 0 : unfilteredScroll;
}
topicFilterToggle.onclick = () => setTopicFilter(topicFilter.hidden);
topicFilterName.oninput = applyTopicFilter;
$('#topic-filter-clear').onclick = () => {
  topicFilterName.value = '';
  applyTopicFilter();
  topicFilterName.focus({preventScroll: true});
};

const topicContacts = new Set();
const topicVoiceVerificationMs = 2000;

function cancelTopicVoice() {
  const press = topicPress;
  topicPress = undefined;
  clearTimeout((topicVoiceIntent ?? press)?.timer);
  if (topicVoiceIntent) {
    topicVoiceIntent.wave?.stop();
    topicVoiceIntent = undefined;
    setTopicVoicePending(false);
    voiceScreen.removeAttribute('data-holding');
    voiceScreen.close();
  } else if (press?.expanded && press.expanded === voiceSession) {
    minimizeVoice(true);
  }
}

function canHoldTopic() {
  return (
    phase === 'ready' &&
    navigator.onLine &&
    !document.hidden &&
    !app.inert &&
    !settings.open &&
    !taskDialog.open &&
    topicSettings.hidden &&
    workspace.hidden &&
    !menu.matches(':popover-open') &&
    !backPending &&
    !topicsReturn
  );
}

function overTopic(press, {clientX: x, clientY: y}) {
  const slop = press.touch ? 18 : 10;
  return (
    Math.hypot(press.x - x, press.y - y) <= slop &&
    press.button.contains(document.elementFromPoint(x, y))
  );
}

function ownsTopicPress(press) {
  return (
    canHoldTopic() &&
    current === press.from &&
    location.hash === press.hash &&
    connection === press.owner &&
    topics.get(press.id)?.historyTarget === press.fence &&
    topicButtons.get(press.id) === press.button
  );
}

function canOpenTopicVoice({id, view, owner, fence}) {
  const listed = topics.get(id);
  return (
    view?.id === id &&
    connection === owner &&
    voiceRoute(view) &&
    canHoldTopic() &&
    listed?.historyTarget === fence &&
    !listed.running &&
    !view.snapshot?.busy &&
    !owner.client.execution(view.id, fence)?.busy &&
    !voiceBlocked(view.id) &&
    !voiceSession &&
    !choosingVoice
  );
}

function openHeldTopicVoice(intent) {
  const {view, fence} = intent;
  if (topicVoiceIntent !== intent) return;
  if (
    !canOpenTopicVoice(intent) ||
    performance.now() >= intent.until ||
    view.dirty ||
    !view.fresh ||
    view.snapshot?.fence !== fence ||
    composerFence(view) !== fence ||
    voiceStart.disabled ||
    !voiceIdle(view) ||
    (fence.startsWith('local-') &&
      (!view.snapshot.subscription ||
        execution(view)?.subscription !== view.snapshot.subscription))
  )
    return cancelTopicVoice();
  startVoiceCall('hermes', intent);
}

function previewTopicVoice(press) {
  if (
    topicPress !== press ||
    !ownsTopicPress(press) ||
    !overTopic(press, {clientX: press.x, clientY: press.y})
  )
    return;
  if (voiceSession?.view?.id === press.id && ownsVoice(voiceSession)) {
    press.expanded = voiceSession;
  } else if (!press.fence || voiceScreen.open) return;

  // Suppress the release click even if the gesture cancels after opening.
  topicHoldClick = {button: press.button, pointer: press.pointer};
  // A modal makes the pressed row inert. Keep the native touch (and scroll)
  // on the row until release, then promote the same screen to a modal.
  voiceScreen.setAttribute('data-holding', '');
  if (press.expanded) {
    expandVoice();
    return;
  }
  topicVoiceIntent = press;
  // A different topic's minimized call must not capture behind this preview.
  if (voiceSession || choosingVoice) {
    stopVoice(true);
    controls();
  }
  setVoiceMuted(false);
  setTopicVoicePending(true);
  text($('#voice-title'), topics.get(press.id).name);
  text($('#voice-engine'), 'Wings Voice');
  text($('#voice-time'), '00:00');
  setVoiceScreenStatus('Release to start');
  press.wave = voiceWave($('#voice-wave'));
}

document.addEventListener('pointerdown', event => {
  cancelTopicVoice();
  if (topicHoldClick?.pointer === event.pointerId) topicHoldClick = undefined;
  const overlapping = topicContacts.size > 0;
  if (event.pointerType !== 'mouse') topicContacts.add(event.pointerId);
  if (
    overlapping ||
    !event.isTrusted ||
    !event.isPrimary ||
    event.buttons !== 1 ||
    !['touch', 'pen', 'mouse'].includes(event.pointerType) ||
    !canHoldTopic()
  )
    return;
  const button = event.target.closest?.('button[data-topic-id]');
  if (!topicRows.contains(button)) return;
  const id = button.dataset.topicId;
  rememberDraftView();
  const press = (topicPress = {
    button,
    id,
    pointer: event.pointerId,
    touch: event.pointerType !== 'mouse',
    x: event.clientX,
    y: event.clientY,
    from: current,
    owner: connection,
    hash: location.hash,
    fence: topics.get(id)?.historyTarget
  });
  press.timer = setTimeout(() => previewTopicVoice(press), 350);
}, true);
document.addEventListener('pointermove', event => {
  if (
    topicPress?.pointer === event.pointerId &&
    (event.buttons !== 1 || !overTopic(topicPress, event))
  )
    cancelTopicVoice();
}, true);
document.addEventListener('pointerleave', event => {
  if (
    topicPress?.pointer === event.pointerId &&
    (event.target === document.documentElement ||
      event.target === topicPress.button)
  )
    cancelTopicVoice();
}, true);
for (const type of ['pointercancel', 'lostpointercapture']) {
  document.addEventListener(type, event => {
    if (type === 'pointercancel') topicContacts.delete(event.pointerId);
    if (topicPress?.pointer === event.pointerId) cancelTopicVoice();
  }, true);
}
document.addEventListener('pointerup', event => {
  topicContacts.delete(event.pointerId);
  if (topicHoldClick?.pointer === event.pointerId)
    Object.assign(topicHoldClick, {
      x: event.clientX,
      y: event.clientY,
      time: event.timeStamp
    });
  const press = topicPress;
  if (press?.pointer !== event.pointerId) return;
  clearTimeout(press.timer);
  const pending = topicVoiceIntent === press;
  if (!pending && !press.expanded) {
    topicPress = undefined;
    return;
  }
  if (
    !event.isTrusted ||
    event.button !== 0 ||
    !overTopic(press, event) ||
    !ownsTopicPress(press)
  )
    return cancelTopicVoice();
  topicPress = undefined;
  voiceScreen.showModal();
  voiceScreen.removeAttribute('data-holding');
  if (!pending) return;

  // The matching trusted release, not pointerdown's transient activation,
  // gives this exact verification read its two seconds.
  press.until = performance.now() + topicVoiceVerificationMs;
  press.timer = setTimeout(() => {
    if (topicVoiceIntent === press) cancelTopicVoice();
  }, topicVoiceVerificationMs);
  setVoiceScreenStatus('Starting');
  pointerNavigation = true;
  visit(press.id, true);
  if (topicVoiceIntent !== press) return;
  press.view = current;
  if (!canOpenTopicVoice(press)) return cancelTopicVoice();
  if (press.view.fresh) return openHeldTopicVoice(press);
  // Only this read can spend the gesture. A refresh or retry cannot inherit it.
  const read = press.owner.reading;
  if (!read || read.signal.aborted) return cancelTopicVoice();
  press.read = read;
}, true);
document.addEventListener('click', event => {
  const held = topicHoldClick;
  if (held?.time !== undefined && event.timeStamp - held.time >= 500)
    topicHoldClick = undefined;
  if (
    topicHoldClick &&
    event.detail > 0 &&
    (event.pointerId === held.pointer ||
      (event.pointerId === undefined &&
        (held.button.contains(event.target) ||
          Math.hypot(event.clientX - held.x, event.clientY - held.y) <= 10)))
  ) {
    topicHoldClick = undefined;
    event.preventDefault();
    event.stopPropagation();
  } else cancelTopicVoice();
}, true);
document.addEventListener('contextmenu', event => {
  if (
    topicPress &&
    event.pointerId === topicPress.pointer &&
    (event.pointerType === 'touch' || event.pointerType === 'pen')
  )
    event.preventDefault();
  else cancelTopicVoice();
}, true);
document.addEventListener('keydown', event => {
  if (
    (topicVoiceIntent || topicPress?.expanded) &&
    isPlainEscape(event)
  )
    event.preventDefault();
  cancelTopicVoice();
}, true);
for (const type of ['input', 'wheel', 'dragstart'])
  document.addEventListener(type, cancelTopicVoice, {
    capture: true,
    passive: true
  });
topicsPane.addEventListener('scroll', () => {
  if (topicPress) cancelTopicVoice();
}, {passive: true});
window.addEventListener('blur', () => {
  topicContacts.clear();
  cancelTopicVoice();
  finishForegroundUnread(current);
});

function markTopicJob(mark, running) {
  if (mark.hidden === !running) return;
  mark.hidden = !running;
  if (!running) return;
  if (!mark.firstElementChild.matches('svg'))
    mark.prepend(dockLight.cloneNode(true));
  // Start once on confirmation, not when a hidden row later becomes visible.
  requestAnimationFrame(() => {
    if (!mark.isConnected || mark.hidden || mark.hasAttribute('data-glint'))
      return;
    mark.toggleAttribute('data-glint', true);
    const glints = mark.getAnimations({subtree: true});
    const settle = () => mark.removeAttribute('data-glint');
    if (glints.length)
      void Promise.allSettled(glints.map(glint => glint.finished)).then(settle);
    else settle();
  });
}

function renderTopics() {
  const template = $('#topic-row');
  const focus = topicRows.contains(document.activeElement)
    ? document.activeElement
    : null;
  for (const [id, button] of topicButtons) {
    if (!topics.has(id)) {
      inboxObserver.unobserve(button);
      visibleInboxRows.delete(button);
      connection?.inbox?.delete(id);
      button.parentElement.remove();
      topicButtons.delete(id);
    }
  }
  let cursor = topicRows.firstElementChild;
  const now = Date.now();
  for (const [id, topic] of topics) {
    let button = topicButtons.get(id);
    if (!button) {
      const row = template.content.firstElementChild.cloneNode(true);
      button = row.querySelector('button');
      button.dataset.topicId = id;
      button.onclick = () => visit(id);
      topicButtons.set(id, button);
      inboxObserver.observe(button);
    }
    text(button.querySelector('.topic-name'), topic.name);
    markDraft(id);
    renderTopicEmoji(button.querySelector('.topic-glyph'), topic.emoji, '#');
    paintInboxTime(button.querySelector('.topic-time'), topic.activityAt, now);
    const entry = connection?.inbox?.get(id);
    if (entry && !sameInboxActivity(entry.topic, topic)) {
      connection.inbox.delete(id);
      button.removeAttribute('data-preview-pending');
    }
    paintInboxPreview(button, inboxValue(connection, id, topic));
    const source = button.querySelector('.name-source');
    const label =
      topic.nameSource === 'fallback'
        ? 'Suggested name'
        : topic.nameSource === 'directory'
          ? 'Directory name'
          : '';
    text(source, label);
    source.hidden = !label;
    button.querySelector('.running-mark').hidden =
      !topic.running || Boolean(topicsNote);
    markTopicJob(
      button.querySelector('.topic-job'),
      topic.backgroundRunning === true
    );
    button.querySelector('.pinned-status').hidden = !topic.pinned;
    const badge = button.querySelector('.unread-mark');
    const count = visibleUnreadCount(topic);
    const unread = count || (!topic.unreadCount && topic.unread);
    badge.hidden = !unread;
    if (unread)
      text(badge.querySelector('.sr'), count ? `${count} unread` : 'Unread');
    const row = button.parentElement;
    if (cursor === recentHeading) cursor = cursor.nextElementSibling;
    if (row === cursor) cursor = cursor.nextElementSibling;
    else topicRows.insertBefore(row, cursor);
  }
  topicFilterToggle.disabled = !registryKnown;
  if (!registryKnown) setTopicFilter(false, false);
  if (topicFilter.hidden) renderTopicVisibility();
  else renderTopicFilter();
  if (focus) {
    if (focus.isConnected && !focus.parentElement.hidden) {
      if (focus !== document.activeElement) focus.focus({preventScroll: true});
    } else if (!topicFilter.hidden) {
      topicFilterName.focus({preventScroll: true});
    }
  }
  updateCurrentRow();
  if (!topicSettings.hidden) syncTopicFields();
  controls();
  scheduleInbox();
}
let switchingTopic = false;
function setTopicSwitch(active) {
  if (switchingTopic === active) return;
  switchingTopic = active;
  topicRows.toggleAttribute('data-keyboard-switch', active);
  renderTopicsSidebar();
}
function isUnmodifiedKey(event) {
  return (
    !event.defaultPrevented &&
    !event.isComposing &&
    event.keyCode !== 229 &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey
  );
}
function isPlainEscape(event) {
  return event.key === 'Escape' && !event.repeat && isUnmodifiedKey(event);
}
app.addEventListener('keydown', event => {
  if (
    !topicForm.hidden &&
    isPlainEscape(event) &&
    !document.querySelector('dialog[open], :popover-open')
  ) {
    event.preventDefault();
    closeTopicEntry(true);
    return;
  }
  if (
    topicFilter.hidden ||
    !isPlainEscape(event) ||
    !(topicsPane.contains(event.target) || event.target === topicFilterToggle)
  )
    return;
  event.preventDefault();
  setTopicFilter(false);
});
app.addEventListener('focusin', event => {
  if (!topicRows.contains(event.target)) setTopicSwitch(false);
});

function visibleTopicRow(row, direction) {
  while (row && (row.hidden || row === recentHeading)) row = row[direction];
  return row;
}

function pageTopicRow(row, nextSibling) {
  const start = row.getBoundingClientRect().top;
  const height = topicsPane.clientHeight - topicListTools.offsetHeight;
  // Use actual row positions: topic names and badges can make rows taller.
  let destination = visibleTopicRow(row[nextSibling], nextSibling);
  for (
    let next = visibleTopicRow(destination?.[nextSibling], nextSibling);
    next && Math.abs(next.getBoundingClientRect().top - start) <= height;
    next = visibleTopicRow(next[nextSibling], nextSibling)
  ) {
    destination = next;
  }
  return destination;
}

topicRowsState.addEventListener('keydown', event => {
  if (compact.matches || !isUnmodifiedKey(event)) return;
  if (!event.target.matches('button[data-topic-id]')) return;
  if (switchingTopic && isPlainEscape(event)) {
    event.preventDefault();
    setTopicSwitch(false);
    (draft.disabled ? $('#feed') : draft).focus({preventScroll: true});
    return;
  }
  const row = event.target.parentElement;
  let destination;
  switch (event.key) {
    case 'ArrowUp':
      destination = visibleTopicRow(
        row.previousElementSibling,
        'previousElementSibling'
      );
      break;
    case 'ArrowDown':
      destination = visibleTopicRow(
        row.nextElementSibling,
        'nextElementSibling'
      );
      break;
    case 'Home':
      destination = visibleTopicRow(
        topicRows.firstElementChild,
        'nextElementSibling'
      );
      break;
    case 'End':
      destination = visibleTopicRow(
        topicRows.lastElementChild,
        'previousElementSibling'
      );
      break;
    case 'PageUp':
    case 'PageDown':
      if (app.inert || document.querySelector(':popover-open, dialog[open]'))
        return;
      destination = pageTopicRow(
        row,
        event.key === 'PageUp' ? 'previousElementSibling' : 'nextElementSibling'
      );
      break;
    default:
      return;
  }
  event.preventDefault();
  destination?.querySelector('button').focus();
});

function setTitle({name = '', emoji = ''} = {}) {
  text(title, name);
  if (voiceSession && !topicVoiceIntent) text($('#voice-title'), name);
  const compactEmoji = $('#compact-topic-emoji');
  renderTopicEmoji(compactEmoji, emoji, '');
  compactEmoji.hidden = !emoji;
  renderTopicEmoji($('#heading-emoji'), emoji, '#');
  setWorkspaceTopicName(name);
  document.title = name ? `${name} · Wings` : 'Wings';
}

// Browser Back has no input event. Remember navigation input, not draft typing.
let pointerNavigation = false;
app.addEventListener(
  'click',
  event => {
    // Keyboard and assistive activations can click without a pointer.
    pointerNavigation = event.detail > 0;
  },
  true
);
app.addEventListener(
  'keydown',
  event => {
    if (event.key === 'Tab') pointerNavigation = false;
  },
  true
);

const topicsMotion = matchMedia('(prefers-reduced-motion: no-preference)');
let topicsReturn;

function cancelTopicsReturn() {
  topicsReturn?.skipTransition();
  topicsReturn = null;
}

function canSlideToTopics() {
  return (
    compact.matches &&
    topicsMotion.matches &&
    document.startViewTransition &&
    CSS.supports('selector(:active-view-transition-type(chat-return))')
  );
}

function slideToTopics(update) {
  connection?.reading?.abort();
  if (!canSlideToTopics()) {
    update();
    return;
  }
  const transition = document.startViewTransition({
    types: ['chat-return'],
    update() {
      // A newer navigation can supersede the return before capture completes.
      if (topicsReturn === transition) update();
    }
  });
  topicsReturn = transition;
  void transition.finished.finally(() => {
    if (topicsReturn === transition) topicsReturn = null;
  });
}

function showRoute(
  id,
  focus = false,
  notification,
  saved,
  heldVoice = false,
  {unreadLanding, openRead} = {}
) {
  const topic = topics.get(id);
  if ((current?.id ?? null) === id) {
    if (current) {
      const listedTarget = current.topic.historyTarget;
      current.topic = topic;
      if (
        listedTarget !== topic.historyTarget &&
        composerFence(current) !== topic.historyTarget
      ) {
        connection?.reading?.abort();
        invalidateTopicHistory(current, topic.historyTarget);
        refreshCurrent();
      }
      setTitle(topic);
      if (notification !== undefined) {
        stopVoice();
        current.notification = notification;
        delete current.unreadLanding;
        delete current.openRead;
        refreshCurrent();
      }
    }
    return;
  }
  stopVoice(heldVoice);
  cancelAttachmentWork();
  if (topic) cancelTopicsReturn();
  closeTopicEntry();
  menu.hidePopover();
  closeTopicSettings(false);
  const previous = current?.id;
  const snapshot = current?.snapshot;
  if (
    snapshot &&
    !snapshot.partial &&
    snapshot.fence === topics.get(previous)?.historyTarget
  ) {
    const place = readingPlace();
    if (place) places.set(previous, {...place, target: snapshot.fence});
  }
  connection?.reading?.abort();
  current?.finishSendCheck?.();
  clearTimeout(current?.historyCheck);
  current?.deliveryCheck?.abort();
  const previousDelivery = current && marker(previous);
  if (current && previousDelivery?.reviewing === current)
    delete previousDelivery.reviewing;
  current?.cancelSend?.();
  finishForegroundUnread(current);
  current = topic
    ? {
        id,
        topic,
        notification,
        resumePlace: saved?.place,
        resumeFence: saved?.fence,
        unreadLanding,
        openRead,
        snapshot: null,
        fresh: false,
        dirty: false,
        readFailed: false,
        turns: new Map()
      }
    : null;
  for (const entry of outbox.values())
    if (entry.id === previous && entry.savedRow) removeDelivery(entry);
  clearView();
  setTopicSwitch(false);
  app.dataset.page = current ? 'chat' : 'topics';
  setTitle(topic);
  if (current) {
    const entry = cachedTopicHistory(cacheScope, id);
    if (
      account &&
      !saved &&
      notification === undefined &&
      !unreadLanding &&
      entry?.preview.length &&
      entry.target === topic.historyTarget
    ) {
      showCachedHistory(current, entry);
      if (connection?.searchable.has(entry))
        commitOpenRead(current, entry.target);
    } else if (marker(id)) renderTopicMessages(current, false);
    showDraft(id);
  } else {
    draft.value = '';
    renderDraftImages();
  }
  updateCurrentRow();
  if (focus) {
    const row = topics.has(previous) && topicButtons.get(previous);
    const restoreRow =
      row &&
      !row.parentElement.hidden &&
      !(compact.matches && pointerNavigation);
    const destination = current ? $('#feed') : restoreRow ? row : topicsPane;
    destination.focus({preventScroll: true});
  }
  if (current) refreshCurrent();
  controls();
}
function applyLocation(focus = false, navigated = false) {
  if (!registryKnown) return;
  for (const id of drafts.keys())
    if (!topics.has(id)) discardTopicDrafts(id, false);
  pruneDeliveries();
  let id = null;
  let notification;
  let saved;
  const opening = !routeReady;
  if (opening) resumeExpected = readResumeKey();
  if (location.hash.startsWith(chatHash)) {
    const route = location.hash.slice(chatHash.length);
    const landing =
      /^([^/]+)\/(?:scheduled(?:\/([a-f0-9]{32}))?|reply\/([1-9][0-9]{0,18}))$/.exec(route);
    try {
      id = decodeURIComponent(landing?.[1] ?? route);
    } catch {}
    if (landing && topics.has(id))
      notification = landing[3] ? `reply:${landing[3]}` : (landing[2] ?? '');
  } else if (opening && !location.hash) {
    const bare = bareStartup();
    if (bare) saved = savedResume(resumeExpected);
    if (
      saved?.scope === cacheScope &&
      topics.get(saved.id)?.historyTarget === saved.fence
    )
      id = saved.id;
    else if (
      !compact.matches &&
      (!bare || (resumeExpected === null && resumeAtLaunch === null))
    )
      id = topics.keys().next().value ?? null;
  }
  if (!topics.has(id)) id = null;
  if (
    notification === undefined &&
    id !== null &&
    frozenResume?.scope === cacheScope &&
    frozenResume.id === id &&
    frozenResume.fence === topics.get(id).historyTarget
  ) {
    saved = frozenResume;
  }
  frozenResume = undefined;
  if (opening && location.hash === topicsHash) chooseTopicsForResume();
  else if (navigated && id !== null && current?.id !== id)
    resumeExpected = readResumeKey();
  const hash = id === null ? topicsHash : chatHash + encodeURIComponent(id);
  if (location.hash !== hash) history.replaceState(history.state, '', hash);
  routeReady = true;
  showRoute(id, focus && notification === undefined && !saved, notification, saved);
  if (id !== null && history.state?.channelsTopicSettings === id)
    showTopicSettings();
  else closeTopicSettings(focus);
}
function visit(id, heldVoice = false, topicRow = !heldVoice) {
  if (backPending || !topics.has(id)) return;
  const fromTopicSwitch = switchingTopic;
  setTopicSwitch(false);
  const topic = topics.get(id);
  const openRead =
    topicRow &&
    phase === 'ready' &&
    navigator.onLine &&
    !document.hidden &&
    document.hasFocus() &&
    topic.unreadEvents.size
      ? {
          owner: connection,
          fence: topic.historyTarget,
          events: topic.unreadEvents
        }
      : undefined;
  if (current?.id === id) {
    if (openRead) {
      current.openRead = openRead;
      if (current.readOwner === connection)
        commitOpenRead(current, current.snapshot?.fence);
      else if (current.cachedHistory)
        commitOpenRead(current, current.bound);
    }
    if (fromTopicSwitch)
      (draft.disabled ? $('#feed') : draft).focus({preventScroll: true});
    return;
  }
  checkVisibleRows();
  resumeExpected = readResumeKey();
  const fromTopics = location.hash === topicsHash;
  history[fromTopics ? 'pushState' : 'replaceState'](
    {
      channelsTopicsParent:
        fromTopics || history.state?.channelsTopicsParent === true
    },
    '',
    chatHash + encodeURIComponent(id)
  );
  const unread = topicRow ? unreadLandingEvents(topic) : [];
  showRoute(
    id,
    !heldVoice,
    undefined,
    undefined,
    heldVoice,
    {unreadLanding: unread.length > 1 ? unread : undefined, openRead}
  );
  if (fromTopicSwitch) {
    if (draft.disabled) current.focusDraft = true;
    else draft.focus({preventScroll: true});
  }
}
window.addEventListener('popstate', () => {
  if (location.hash === topicsHash) checkVisibleRows();
  closeTopicEntry();
  stopVoice();
  const interrupted = topicsReturn && (current || location.hash !== topicsHash);
  if (interrupted) cancelTopicsReturn();
  if (!backPending && current && location.hash === topicsHash)
    chooseTopicsForResume();
  backPending = false;
  settingsBackPending = false;
  setTopicSwitch(false);
  if (
    !topicSettings.hidden &&
    topicEditors.some(editor => editor.edit) &&
    location.hash === chatHash + encodeURIComponent(current.id) &&
    history.state?.channelsTopicSettings !== current.id
  ) {
    history.pushState(
      {...history.state, channelsTopicSettings: current.id},
      '',
      location.href
    );
    void backFromTopicSettings();
    return;
  }
  const update = () => {
    applyLocation(true, true);
    if (!current) refreshTopics();
    controls();
  };
  if (
    !interrupted &&
    current &&
    location.hash === topicsHash &&
    topicSettings.hidden
  )
    slideToTopics(update);
  else update();
});
// A restored chat or bookmark has no Topics entry. Android can skip history
// pushed before the first tap, so handle its native close request instead.
let chatBack;
function syncChatBack() {
  if (
    !compact.matches ||
    !current ||
    taskDialog.open ||
    !topicSettings.hidden ||
    history.state?.channelsTopicsParent ||
    !window.CloseWatcher
  ) {
    chatBack?.destroy();
    chatBack = undefined;
  } else if (!chatBack) {
    chatBack = new CloseWatcher();
    chatBack.onclose = () => {
      chatBack = undefined;
      backToTopics();
    };
  }
}
function backToTopics() {
  if (topicsReturn || backPending || !current) return;
  if (dismissWorkspace()) {
    syncChatBack();
    return;
  }
  checkVisibleRows();
  stopVoice();
  chooseTopicsForResume();
  connection?.reading?.abort();
  current.finishSendCheck?.();
  current.cancelSend?.();
  if (history.state?.channelsTopicsParent === true) {
    backPending = true;
    // Let history restore its entry while Topics is still hidden.
    history.back();
    if (!canSlideToTopics()) showRoute(null, true);
    return;
  }
  slideToTopics(() => {
    history.replaceState(null, '', topicsHash);
    showRoute(null, true);
    refreshTopics();
  });
}
topicsBack.onclick = backToTopics;

function setUnreadBadge(count) {
  navigator.setAppBadge?.(count).catch(() => {});
}

function finishForegroundUnread(view) {
  if (!view?.foregroundUnread) return;
  clearTimeout(view.foregroundUnread.timer);
  delete view.foregroundUnread;
  syncUnreadBadge();
  renderTopics();
}

const readKey = (id, event) => `${id}/${event}`;
const pendingRead = (id, event) =>
  pendingReads.get(readKey(id, event))?.expires > Date.now();

function unreadLandingEvents(topic) {
  const events = [...topic.unreadEvents].filter(
    event => !pendingRead(topic.id, event)
  );
  return events.includes(topic.legacyUnread) &&
    topic.unreadCount > topic.unreadEvents.size
    ? []
    : events;
}

function visibleUnreadCount(topic) {
  let count = topic?.unreadCount ?? 0;
  if (count)
    for (const event of topic.unreadEvents)
      if (pendingRead(topic.id, event))
        count -=
          event === topic.legacyUnread
            ? Math.max(1, topic.unreadCount - topic.unreadEvents.size + 1)
            : 1;
      else if (
        current?.id === topic.id &&
        current.foregroundUnread?.events.has(event)
      )
        count--;
  return Math.max(0, count);
}

function syncUnreadBadge() {
  if (!document.hidden && 'setAppBadge' in navigator) {
    let count = 0;
    for (const topic of topics.values())
      count += visibleUnreadCount(topic);
    setUnreadBadge(count);
  }
}

// listTopics is the authority for both labels and pinned/recent order.
// A newer notification invalidates any listing still in flight.
function refreshTopics() {
  if (phase !== 'ready') return;
  const owner = connection;
  owner.listDirty = true;
  return (owner.listing ??= loadTopicList(owner));
}

async function loadTopicList(owner) {
  try {
    while (connection === owner && owner.listDirty) {
      owner.listDirty = false;
      const checked = listingTime();
      const resumeBeforeList = readResumeKey();
      const listing = await owner.client.listTopics();
      if (connection !== owner || owner.listDirty) continue;
      const previousUnread = current?.topic.unreadEvents;
      const previous = topics;
      topics = new Map(listing.map(topic => [String(topic.id), topic]));
      const view = current;
      const next = topics.get(view?.id);
      const arrivals = [];
      if (next?.unreadCount)
        for (const event of next.unreadEvents)
          if (!previousUnread?.has(event)) arrivals.push(event);
      // Stock can publish unread before the foreground transcript mounts the
      // same row. Defer only these new replies until the viewport can decide.
      if (
        arrivals.length &&
        view?.snapshot &&
        !view.snapshot.partial &&
        !view.unreadLanding &&
        view.notification === undefined &&
        !backPending &&
        !topicsReturn &&
        !app.inert &&
        workspace.hidden &&
        topicSettings.hidden &&
        !document.hidden &&
        document.hasFocus() &&
        !document.querySelector('dialog[open], :popover-open') &&
        !readingPlace()
      )
        for (const event of arrivals)
          if (
            event.startsWith('reply:') &&
            event !== next.legacyUnread &&
            !view.snapshot.messages.some(message => message.event === event)
          ) {
            view.foregroundUnread ??= {
              events: new Set(),
              timer: setTimeout(() => finishForegroundUnread(view), 750)
            };
            view.foregroundUnread.events.add(event);
          }
      pruneResume(resumeBeforeList);
      reconcileReadEvents(owner);
      topicsNote = '';
      owner.topicJobsVerified = true;
      updateHistoryQueue(owner, previous);
      void updateOfflineTopics(owner, listing, checked);
      if (!backPending)
        applyLocation(Boolean(current && !topics.has(current.id)));
      if (current?.readOwner === owner && current.topic.unreadCount) {
        if (arrivals.length)
          watchTopicRead(owner, current, new Set(arrivals));
        recheckVisibleReads(owner, current);
      }
      syncUnreadBadge();
      renderTopics();
      if (current === view && arrivals.length) refreshCurrent();
    }
  } catch (error) {
    if (connection === owner) {
      if (error.reason === 'profile_mismatch') {
        invalidateAccount();
        disconnected();
        return;
      }
      topicsNote = 'Could not refresh Topics. The list may be out of date.';
      stopInbox(owner);
      clearInbox(owner);
      owner.topicJobsVerified = false;
      updateRecentMessages();
      for (const button of topicButtons.values())
        button.querySelector('.running-mark').hidden = true;
      controls();
    }
  } finally {
    owner.listing = undefined;
    if (connection === owner) scheduleInbox();
    scheduleHistory(owner);
  }
}

const warmLimit = 3;

const listingTime = () => performance.timeOrigin + performance.now();

async function updateOfflineTopics(owner, listing, checked, enable) {
  if (!enable && !offlineEnabled()) return;
  const cache = await owner.recent;
  if (connection !== owner || (owner.offlineListing?.checked ?? 0) > checked)
    return;
  const listed = new Map(listing.map(topic => [String(topic.id), topic]));
  owner.offlineListing = {topics: listed, checked};
  return cache?.offlineTopics(listed, checked, enable);
}

function updateHistoryQueue(owner, previous) {
  const changed = [];
  let bindingsChanged = !previous || previous.size !== topics.size;
  for (const [id, topic] of topics) {
    const old = previous?.get(id);
    if (old?.historyTarget !== topic.historyTarget) bindingsChanged = true;
    if (
      id !== current?.id &&
      (old?.recent !== topic.recent ||
        (topic.unread && old?.unread !== topic.unread))
    )
      owner.searchable.delete(cachedTopicHistory(cacheScope, id));
    if (!topic.historyTarget?.startsWith('local-') || topic.running) continue;
    if (
      !old ||
      old.historyTarget !== topic.historyTarget ||
      old.recent !== topic.recent ||
      old.running ||
      (topic.unread && old.unread !== topic.unread)
    )
      changed.push(topic);
  }
  if (bindingsChanged)
    pruneHistory((id, entry) => {
      const topic = topics.get(id);
      return topic && entry.target === topic.historyTarget;
    });
  const priority = (a, b) =>
    Number(Boolean(b.unread)) - Number(Boolean(a.unread)) ||
    b.recent - a.recent;
  owner.warmQueue = [
    ...new Set([
      ...changed.sort(priority).map(topic => topic.id),
      ...owner.warmQueue
    ])
  ]
    .filter(id => id !== current?.id && topics.has(id))
    .slice(0, warmLimit);
}

function pruneHistory(keep, invalidate = false) {
  for (const [id, place] of places) if (!keep(id, place)) places.delete(id);
  pruneTopicCache(cacheScope, keep);
  void connection?.recent?.then(cache => cache?.prune(keep, invalidate));
}

function pruneResume(raw, checkScope = false) {
  const saved = savedResume(raw);
  if (
    saved &&
    (saved.scope === cacheScope
      ? saved.id !== null && topics.get(saved.id)?.historyTarget !== saved.fence
      : checkScope)
  )
    replaceResume(raw);
}

function discardResume(id, nextTarget) {
  const raw = readResumeKey();
  const saved = savedResume(raw);
  if (
    saved?.scope === cacheScope &&
    saved.id === id &&
    saved.fence !== nextTarget
  )
    replaceResume(raw);
}

function discardHistory(id, nextTarget) {
  discardResume(id, nextTarget);
  pruneHistory(cachedId => cachedId !== id, true);
}

function canWarm(owner) {
  return (
    connection === owner &&
    phase === 'ready' &&
    !document.hidden &&
    navigator.onLine &&
    !owner.reading
  );
}

function scheduleHistory(owner) {
  if (
    !canWarm(owner) ||
    owner.listing ||
    owner.warming ||
    owner.warmTimer ||
    !owner.warmQueue.length
  )
    return;
  owner.warmTimer = setTimeout(() => {
    owner.warmTimer = undefined;
    if (canWarm(owner) && !owner.listing) void warmHistory(owner);
  }, 250);
}

function rememberHistory(owner, id, history, verified) {
  rememberTopicHistory(cacheScope, id, history);
  const entry = cachedTopicHistory(cacheScope, id);
  if (verified && entry) {
    owner.searchable.add(entry);
    if (entry.parts.at(-1)?.size === 0)
      topicButtons.get(id)?.removeAttribute('data-preview-pending');
  }
  updateRecentMessages();
}

async function warmHistory(owner) {
  const id = owner.warmQueue.shift();
  const topic = topics.get(id);
  const scope = cacheScope;
  const entry = cachedTopicHistory(scope, id);
  const unchanged = () => {
    const latest = topics.get(id);
    return (
      connection === owner &&
      scope === cacheScope &&
      cachedTopicHistory(scope, id) === entry &&
      id !== current?.id &&
      !latest?.running &&
      latest?.historyTarget === topic.historyTarget &&
      latest.recent === topic.recent &&
      (!latest.unread || latest.unread === topic.unread)
    );
  };
  if (!topic || !unchanged()) {
    scheduleHistory(owner);
    return;
  }
  const canRead = () => canWarm(owner) && unchanged();
  owner.warming = true;
  try {
    const disk = await owner.recent?.then(cache => cache?.read(id, !entry));
    const history = canRead()
      ? await owner.client.prefetchTopic(
          id,
          topic.historyTarget,
          entry ?? disk?.entry,
          canRead
        )
      : undefined;
    if (history && canRead()) {
      if (reconcileSavedRows(id, history.target, history.preview)) controls();
      void disk?.save(history, owner.offlineListing);
      rememberHistory(owner, id, history, true);
    } else if (history === null && canRead()) discardHistory(id);
    if (!canWarm(owner) && unchanged() && !owner.warmQueue.includes(id)) {
      owner.warmQueue.unshift(id);
      owner.warmQueue.length = Math.min(owner.warmQueue.length, warmLimit);
    }
  } catch (error) {
    if (
      unchanged() &&
      ['not_found', 'topic_not_listed', 'binding_changed'].includes(
        error.reason
      )
    )
      discardHistory(id);
  } finally {
    if (!cachedTopicHistory(scope, id)) updateRecentMessages();
    owner.warming = false;
    scheduleHistory(owner);
  }
}

function refreshCurrent() {
  if (!current || phase !== 'ready' || backPending || topicsReturn) return;
  if (connection.searchable.delete(cachedTopicHistory(cacheScope, current.id)))
    updateRecentMessages();
  current.fresh = false;
  current.dirty = true;
  current.readFailed = false;
  controls();
  void readCurrent(connection);
}

function invalidateTopicHistory(view, nextTarget, prune = true) {
  view.finishSendCheck?.();
  places.delete(view.id);
  if (prune) discardHistory(view.id, nextTarget);
  else {
    if (nextTarget) discardResume(view.id, nextTarget);
    pruneTopicCache(cacheScope, id => id !== view.id);
  }
  // Only our pending first send may carry voice across an empty binding.
  if (
    nextTarget?.startsWith('local-') &&
    voiceSession?.view === view &&
    ((voiceSession.fence.startsWith('empty-') &&
      voiceSession.turn?.state === 'prepared') ||
      (view.initialized === nextTarget && voiceSession.fence === nextTarget))
  )
    return;
  if (voiceSession?.view === view && nextTarget !== voiceSession.fence)
    stopVoice();
  // Initialization changes the empty fence without replacing rendered history.
  if (
    nextTarget &&
    view.snapshot?.fence.startsWith('empty-') &&
    !view.snapshot.messages.length &&
    marker(view.id)?.state === 'prepared'
  )
    return;
  view.deliveryCheck?.abort();
  delete view.initialized;
  delete view.bound;
  delete view.readOwner;
  delete view.terminalGap;
  view.turns.clear();
  delete view.cachedHistory;
  view.snapshot = null;
  if (prune || nextTarget) {
    delete view.resumePlace;
    delete view.resumeFence;
  }
  view.fresh = view.liveHistory = false;
  clearView();
  controls();
}

function commitOpenRead(view, fence) {
  const intent = view.openRead;
  if (!intent || !fence || view.unreadLanding || view.recentJump) return;
  const {owner, events} = intent;
  const topic = topics.get(view.id);
  if (
    phase !== 'ready' ||
    connection !== owner ||
    current !== view ||
    fence !== intent.fence ||
    fence !== topic?.historyTarget ||
    !navigator.onLine ||
    document.hidden ||
    !document.hasFocus() ||
    backPending ||
    topicsReturn ||
    app.inert ||
    !workspace.hidden ||
    !topicSettings.hidden ||
    document.querySelector('dialog[open], :popover-open')
  )
    return;
  // The topic listing is replaced, never mutated. Only queue its original IDs.
  delete view.openRead;
  let changed = false;
  for (const event of events) {
    if (!topic.unreadEvents.has(event)) continue;
    // A fresh, deliberate activation can repeat a previously refused read.
    refusedReads.delete(readKey(view.id, event));
    if (queueTopicRead(owner, view.id, event, true)) changed = true;
  }
  if (changed) {
    syncUnreadBadge();
    renderTopics();
  }
}

function forgetPendingRead(key, read) {
  pendingReads.delete(key);
  removeStoredRead(read);
}

function queueTopicRead(owner, id, event, retryOffTopic = false) {
  const key = readKey(id, event);
  if (pendingReads.has(key) || refusedReads.has(key) || readStore?.fenced())
    return false;
  const read = newPendingRead(id, event);
  if (!read) return false;
  if (pendingReads.size >= pendingReadLimit) {
    const [oldKey, old] = pendingReads.entries().next().value;
    forgetPendingRead(oldKey, old);
    seenEvents.delete(oldKey);
  }
  read.retryOffTopic = retryOffTopic;
  readStore?.save(read);
  pendingReads.set(key, read);
  void drainTopicReads(owner);
  return true;
}

function recheckVisibleReads(owner, view) {
  const retry = new Set();
  for (const event of view.topic.unreadEvents) {
    const read = refusedReads.get(readKey(view.id, event));
    if (read && !read.rechecked) retry.add(event);
  }
  if (!retry.size) return;
  watchTopicRead(owner, view, retry, true);
  for (const event of retry)
    refusedReads.get(readKey(view.id, event)).rechecked = true;
}

function retryTopicRead(owner, key, read) {
  if (read.rechecked) return;
  read.rechecked = true;
  owner.readRetries.set(key, read);
  void drainTopicReads(owner);
}

// ponytail: one receipt in flight per page; only parallelize if a measured
// backlog needs it.
async function drainTopicReads(owner) {
  if (owner.drainingReads || connection !== owner || phase !== 'ready') return;
  owner.drainingReads = true;
  const active = () =>
    connection === owner && phase === 'ready' && !readStore?.fenced();
  try {
    while (active()) {
      const retry = owner.readRetries.size > 0;
      let next = owner.readRetries.entries().next().value;
      if (!retry)
        for (const entry of pendingReads)
          if (!owner.readDispatched.has(entry[0])) {
            next = entry;
            break;
          }
      if (!next) return;
      const [key, read] = next;
      if (retry) owner.readRetries.delete(key);
      else owner.readDispatched.add(key);
      const {id, event} = read;
      const deliver = async () => {
        if (!active() || !topics.get(id)?.unreadEvents.has(event)) return;
        if (
          !retry &&
          (pendingReads.get(key) !== read || !storedReadExists(read))
        ) {
          owner.readStorageDirty = true;
          void refreshTopics();
          return;
        }
        const deadline = AbortSignal.timeout(10000);
        try {
          await owner.client.readTopic(
            id,
            event,
            AbortSignal.any([
              owner.auth.signal,
              // A stalled receipt must not restart an otherwise healthy socket.
              deadline
            ])
          );
          // Keep another tab from sending the same receipt while the listing
          // that proves it was committed is still in flight.
          if (active()) await refreshTopics();
        } catch (error) {
          // Ask once whether the stalled write committed. If the event is
          // still listed, retry idempotently without restarting the socket.
          if (deadline.aborted) {
            if (active() && !retry && !owner.timedOutReads.has(key)) {
              owner.timedOutReads.set(key, false);
              void refreshTopics();
            }
            return;
          }
          if (error instanceof DOMException || typeof error.code !== 'number')
            return;
          if (!active() || retry || pendingReads.get(key) !== read) return;
          forgetPendingRead(key, read);
          if (refusedReads.size >= pendingReadLimit)
            refusedReads.delete(refusedReads.keys().next().value);
          refusedReads.set(key, {id, event, retryOffTopic: read.retryOffTopic});
          if (current?.id === id)
            current.foregroundUnread?.events.delete(event);
          syncUnreadBadge();
          renderTopics();
        }
      };
      try {
        if (read.key && navigator.locks)
          await navigator.locks.request(
            read.key,
            {signal: owner.auth.signal},
            deliver
          );
        else await deliver();
      } catch {
        if (active()) await deliver();
      }
    }
  } finally {
    owner.drainingReads = false;
  }
}

function reconcileReadEvents(owner) {
  if (owner.readStorageDirty) {
    owner.readStorageDirty = false;
    const stored = readStore?.load();
    if (stored) {
      const keys = new Set();
      for (const read of stored) {
        const key = readKey(read.id, read.event);
        keys.add(key);
        if (!pendingReads.has(key)) {
          // A restored receipt is already authorized by the originating page.
          read.retryOffTopic = true;
          pendingReads.set(key, read);
        }
      }
      for (const [key, read] of pendingReads) {
        if (!read.key || keys.has(key)) continue;
        pendingReads.delete(key);
        // A different tab removed it. Trust this listing, without turning
        // a refused or evicted receipt back into a new late sighting.
        seenEvents.delete(key);
      }
    }
  }
  for (const [key, read] of pendingReads) {
    if (
      read.expires <= Date.now() ||
      !topics.get(read.id)?.unreadEvents.has(read.event)
    ) {
      forgetPendingRead(key, read);
      if (read.expires <= Date.now()) seenEvents.delete(key);
    }
  }
  for (const key of owner.readDispatched)
    if (!pendingReads.has(key)) owner.readDispatched.delete(key);
  for (const [key, retried] of owner.timedOutReads) {
    if (!pendingReads.has(key)) owner.timedOutReads.delete(key);
    else if (!retried) {
      owner.timedOutReads.set(key, true);
      owner.readDispatched.delete(key);
    }
  }
  for (const [key, read] of refusedReads) {
    if (!topics.get(read.id)?.unreadEvents.has(read.event))
      refusedReads.delete(key);
    else if (read.retryOffTopic) retryTopicRead(owner, key, read);
  }
  for (const topic of topics.values())
    if (topic.unreadCount)
      for (const event of topic.unreadEvents)
        if (
          event !== topic.legacyUnread &&
          seenEvents.has(readKey(topic.id, event))
        ) {
          const key = readKey(topic.id, event);
          if (!refusedReads.has(key)) queueTopicRead(owner, topic.id, event, true);
        }
  void drainTopicReads(owner);
}

window.addEventListener('storage', ({key}) => {
  if (!readStore?.matches(key) || !connection) return;
  connection.readStorageDirty = true;
  void refreshTopics();
});

function watchTopicRead(owner, view, only, rechecking = false) {
  const {id, snapshot} = view;
  watchRead(
    {
      active: () =>
        current === view &&
        connection === owner &&
        phase === 'ready' &&
        navigator.onLine &&
        view.snapshot === snapshot &&
        view.readOwner === owner &&
        snapshot?.fence === topics.get(id)?.historyTarget &&
        view.notification === undefined &&
        !view.unreadLanding &&
        !view.recentJump &&
        !backPending &&
        !topicsReturn &&
        !app.inert,
      wants(message) {
        if (
          !message?.event ||
          message.provisional ||
          (!message.text?.trim() && !message.files?.length)
        )
          return false;
        const {event} = message;
        const key = readKey(id, event);
        if (rechecking) return only.has(event);
        if (
          view.topic.unreadEvents.has(event) &&
          !pendingReads.has(key) &&
          !refusedReads.has(key)
        )
          return true;
        return !seenEvents.has(key);
      },
      see({event}) {
        const key = readKey(id, event);
        if (rechecking) {
          const refused = refusedReads.get(key);
          if (refused) retryTopicRead(owner, key, refused);
          return;
        }
        if (!seenEvents.has(key)) {
          // ponytail: FIFO across topics; at capacity forget the oldest sighting.
          seenEvents.add(key);
          if (seenEvents.size > seenEventLimit)
            seenEvents.delete(seenEvents.values().next().value);
        }
        if (
          topics.get(id)?.unreadEvents.has(event) &&
          queueTopicRead(owner, id, event)
        ) {
          syncUnreadBadge();
          renderTopics();
        }
      }
    },
    only
  );
  // watchRead keeps this watcher for later scroll/resize frames; only its
  // synchronous listing recheck may retry a refused event.
  rechecking = false;
}

function landTopicRead(view) {
  const {notification, unreadLanding, snapshot} = view;
  if (notification !== undefined) {
    const row =
      notification && snapshot.messages.find(row => row.event === notification);
    revealNotification(row?.id);
    delete view.notification;
  } else if (unreadLanding) {
    const pending = new Set(unreadLanding);
    // Only the complete projection can order unread across all contexts.
    const unread = snapshot.messages.filter(row => pending.has(row.event));
    if (!view.recentJump && unread.length > 1 && unread.length === pending.size)
      revealUnread(unread[0].id);
    delete view.unreadLanding;
  }
}

function stageReadRows(owner, view, latest, groups, index) {
  const {notification, unreadLanding, snapshot, resumePlace} = view;
  const group = groups[index];
  const first = index === groups.length - 1;
  if (view.recentJump) return;
  if (notification !== undefined) {
    if (index && !group.some(row => row.event === notification)) return;
  } else if (unreadLanding) {
    if (index) return;
  } else if (resumePlace) {
    if (!group.some(row => row.id === resumePlace.id)) return;
  } else if (!first || !group.some(row => Number.isSafeInteger(row.id))) return;

  let prefix = [];
  let hydrated;
  const sameSegments = binding =>
    binding?.segments?.length === latest.segments.length &&
    binding.segments.every((segment, i) => segment === latest.segments[i]);
  const explicit = notification !== undefined || unreadLanding || resumePlace;
  if (!explicit && snapshot && !snapshot.partial) {
    // Keep the rendered archive on refresh, but only for the verified binding.
    if (view.readOwner !== owner || snapshot.fence !== latest.fence) return;
    const boundary = index
      ? snapshot.messages.findIndex(row => row.id === group[0]?.id)
      : 0;
    if (boundary < 0) return;
    const shown = new Map(snapshot.messages.map(row => [row.id, row]));
    if (!group.some(row => row.event && shown.get(row.id)?.event !== row.event))
      return;
    if (snapshot.subscription === latest.subscription && sameSegments(snapshot)) {
      hydrated = shown;
      if (boundary) prefix = snapshot.messages.slice(0, boundary);
    }
  }
  const preview = view.cachedHistory;
  let cachedTools;
  if (!snapshot && preview?.target === latest.fence && sameSegments(preview))
    cachedTools = new Map(
      preview.preview
        .filter(row => row.role === 'activity')
        .map(row => [row.id, row.groups])
    );
  const messages = groups.flatMap(rows =>
    rows.map(row => {
      // A cold preview may have more precise tool labels than the raw rows.
      // Keep only the summary for this exact tool row, with no read or media proof.
      const toolGroups = row.role === 'activity' && cachedTools?.get(row.id);
      if (toolGroups) return {...row, groups: toolGroups};
      const prior = hydrated?.get(row.id);
      // Use the new projection and its proven receipt data only for a
      // matching row already hydrated on this exact binding.
      return prior &&
        !prior.cached &&
        prior.role === row.role &&
        prior.event === row.event &&
        prior.text === row.text &&
        prior.submissionId === row.submissionId &&
        prior.truncated === row.truncated &&
        prior.timestamp === row.timestamp &&
        prior.steer === row.steer
        ? {...row}
        : {...row, files: [], cached: true};
    })
  );
  view.snapshot = {
    ...latest,
    partial: !hydrated,
    messages: prefix.length ? prefix.concat(messages) : messages
  };
  view.readOwner = owner;
  renderTopicMessages(
    view,
    !explicit && view.liveHistory,
    Boolean(snapshot || view.cachedHistory)
  );
  landTopicRead(view);
  commitOpenRead(view, latest.fence);
  watchTopicRead(owner, view);
  controls();
}

async function readCurrent(owner) {
  if (owner.reading && !owner.reading.signal.aborted) return;
  const read = (owner.reading = new AbortController());
  const {signal} = read;
  const target = current;
  const scope = cacheScope;
  const listedTarget = target.topic.historyTarget;
  const ownsRead = () =>
    !signal.aborted &&
    connection === owner &&
    current === target &&
    scope === cacheScope;
  const matchesListing = snapshot =>
    target.topic.historyTarget === listedTarget ||
    target.topic.historyTarget === snapshot.fence;
  target.dirty = false;
  const entry = cachedTopicHistory(scope, target.id);
  let disk = owner.recent?.then(cache => cache?.read(target.id, !entry));
  try {
    const snapshot = await owner.client.openTopic(
      target.id,
      {
        entry,
        async restore() {
          const held = await disk;
          if (ownsRead()) return held?.entry;
        },
        onPreview(saved) {
          if (
            !ownsRead() ||
            target.snapshot ||
            target.notification !== undefined ||
            target.unreadLanding ||
            !saved.preview.length ||
            target.topic.historyTarget !== saved.target
          )
            return;
          showCachedHistory(target, saved);
          controls();
        },
        fence: composerFence(target) ?? target.resumeFence,
        invalidate(nextTarget, segment) {
          if (!ownsRead()) return;
          disk = disk?.then(async held => {
            await held?.invalidate();
            return held;
          });
          if (
            target.snapshot?.partial &&
            segment &&
            segment !== target.snapshot.fence
          )
            pruneTopicCache(scope, id => id !== target.id);
          else if (
            segment &&
            segment === target.bound &&
            segment === composerFence(target) &&
            (target.turns.size ||
              [...outbox.values()].some(
                entry =>
                  entry.id === target.id &&
                  entry.fence === segment &&
                  pendingSend(entry)
              ))
          ) {
            // A cursor reset invalidates cached rows, not the authorized
            // binding or its live/optimistic rows. Keep those DOM nodes mounted.
            pruneTopicCache(scope, id => id !== target.id);
            delete target.cachedHistory;
            target.snapshot = {fence: segment, messages: [], partial: true};
            renderTopicMessages(target, false);
            controls();
          } else invalidateTopicHistory(target, nextTarget, false);
        },
        onBinding(fence) {
          if (ownsRead() && matchesListing({fence})) {
            target.bound = fence;
            if (target.cachedHistory) commitOpenRead(target, fence);
          }
        }
      },
      signal,
      (latest, groups, index) => {
        if (ownsRead() && matchesListing(latest))
          stageReadRows(owner, target, latest, groups, index);
      }
    );
    if (!ownsRead()) return;
    if (!snapshot || !matchesListing(snapshot)) {
      target.dirty = true;
      return;
    }
    const previous = target.snapshot;
    const settlingCache =
      target.cachedHistory ||
      previous?.partial ||
      (previous && !target.liveHistory);
    delete target.cachedHistory;
    const history = snapshot.history;
    delete snapshot.history;
    target.snapshot = snapshot;
    target.readOwner = owner;
    delete target.resumeFence;
    if (target.initialized === snapshot.fence) delete target.initialized;
    // A change during a read requires another check before submitting.
    target.fresh = !target.dirty;
    target.readFailed = false;
    if (target.fresh && !snapshot.busy)
      stopRequested.delete(operationKey(target.id));
    if (target.fresh) {
      reconcileDelivery(owner, target);
      target.finishSendCheck?.(owner);
    }
    // Resolve any still-pending landing against the complete projection.
    if (
      (!target.unreadLanding && target.notification === undefined) ||
      target.fresh
    ) {
      if (history) {
        if (target.fresh)
          void disk?.then(held => {
            if (ownsRead()) return held?.save(history, owner.offlineListing);
          });
        rememberHistory(owner, target.id, history, target.fresh);
      }
      // A new connection or a replay-gap remount catches up history without motion.
      renderTopicMessages(
        target,
        target.notification === undefined &&
          !target.unreadLanding &&
          target.liveHistory &&
          (previous?.fence !== snapshot.fence ||
            previous?.subscription === snapshot.subscription),
        settlingCache
      );
      target.liveHistory = true;
      const place = places.get(target.id);
      if (target.fresh && place) {
        places.delete(target.id);
        if (
          place.target === snapshot.fence &&
          target.notification === undefined &&
          !target.unreadLanding &&
          !target.recentJump
        )
          offerPlace(place);
      }
      landTopicRead(target);
      commitOpenRead(target, snapshot.fence);
      if (target.fresh && target.recentJump) revealRecentMessage(target);
      if (target.fresh) saveResume();
    }
    if (!target.unreadLanding && target.notification === undefined) {
      if (target.foregroundUnread) {
        watchTopicRead(owner, target, target.foregroundUnread.events);
        finishForegroundUnread(target);
      }
      watchTopicRead(owner, target);
    }
  } catch (error) {
    if (!ownsRead()) return;
    delete target.openRead;
    read.abort();
    target.finishSendCheck?.();
    if (error.reason === 'profile_mismatch') {
      invalidateAccount();
      disconnected();
      return;
    }
    if (
      ['not_found', 'topic_not_listed', 'binding_changed'].includes(
        error.reason
      )
    )
      invalidateTopicHistory(target);
    target.fresh = false;
    target.readFailed = !target.dirty;
    if (target.readFailed) {
      finishForegroundUnread(target);
      clearTimeout(target.historyCheck);
      target.historyCheck = undefined;
      const delivery = marker(target.id);
      if (delivery && delivery.state !== 'prepared')
        deliveryCheckFailed(delivery, target);
      delete target.recentJump;
      if (target.snapshot) target.snapshot.running = false;
    }
  } finally {
    if (owner.reading === read) {
      owner.reading = undefined;
      if (
        connection === owner &&
        current === target &&
        !backPending &&
        !topicsReturn
      ) {
        controls();
        if (target.focusDraft && (!draft.disabled || target.readFailed)) {
          delete target.focusDraft;
          if (
            !compact.matches &&
            !draft.disabled &&
            document.activeElement === $('#feed')
          )
            draft.focus({preventScroll: true});
        }
        if (!signal.aborted && topicVoiceIntent?.read === read)
          openHeldTopicVoice(topicVoiceIntent);
        if (target.dirty) void readCurrent(owner);
      }
      scheduleHistory(owner);
    }
    if (topicVoiceIntent?.read === read) cancelTopicVoice();
  }
}

function turnDelivery(id, fence, turn) {
  const delivery = outbox.get(turn.submissionId);
  if (
    delivery?.id === id &&
    delivery.fence === fence &&
    pendingSend(delivery) &&
    (delivery.state === 'attempted' || delivery.state === 'accepted')
  )
    return delivery;
}

function confirmQueued(id, fence, execution) {
  let changed = false;
  for (const pending of execution?.pending ?? []) {
    const entry = outbox.get(pending.input_id);
    if (
      !entry?.queue ||
      entry.id !== id ||
      entry.fence !== fence ||
      (entry.state !== 'attempted' && entry.state !== 'accepted') ||
      (entry.admission && entry.admission !== pending.admission_id)
    )
      continue;
    changed ||= entry.state !== 'accepted';
    entry.state = 'accepted';
    entry.admission = pending.admission_id;
    entry.submitting = false;
  }
  if (changed) saveTabDrafts();
}
function diagnosticView(id) {
  if (
    current?.id === id &&
    app.dataset.page === 'chat' &&
    workspace.hidden &&
    !settings.open &&
    !document.hidden
  )
    return (current.diagnosticView ??= Symbol());
}

function renderTopicMessages(target, live, settlingCache, sent) {
  const {snapshot, id, turns} = target;
  const fence =
    composerFence(target) ?? target.bound ?? target.topic.historyTarget;
  let messages = snapshot?.messages ?? cachedMessages(target);
  let place = target.resumePlace;
  if (place) {
    if (
      !sent &&
      (!snapshot || snapshot.partial) &&
      !messages.some(row => row.id === place.id)
    )
      return;
    delete target.resumePlace;
    if (sent) place = undefined;
  }
  const since = messages.findLastIndex(row => row.role === 'separator') + 1;
  const owner = connection;
  const turn = phase === 'ready' && owner.client.liveTurn(id, fence);
  const active = execution(target);
  confirmQueued(id, fence, active);
  const executingDelivery = turn && turnDelivery(id, fence, turn);
  const stopping =
    (active?.running &&
      stopRequested.get(operationKey(id)) === active.runningGeneration) ||
    operations.get(operationKey(id)) === 'stop';
  if (target.notification === undefined && turn) {
    const delivery = executingDelivery;
    if (
      delivery &&
      turn.closed &&
      turn.user &&
      turn.final &&
      !delivery.savedRow
    ) {
      delivery.savedRow = turn.user;
      delivery.state = 'accepted';
      delivery.admission = turn.admission;
      delivery.abortAck?.();
      saveTabDrafts();
    }
    if (
      delivery ||
      messages.some(
        (row, i) =>
          i >= since &&
          !row.cached &&
          row.role === 'user' &&
          (row.id === turn.user ||
            (turn.submissionId && row.submissionId === turn.submissionId))
      )
    ) {
      const previous = turns.get(turn.id);
      if (!stopping) turns.set(turn.id, turn);
      else if (previous && turn.closed)
        turns.set(turn.id, {...turn, parts: previous.parts});
    }
  }
  speakVoiceReply(target, fence, turn, messages, since);
  let working = false;
  const writable = () => {
    if (!working) messages = [...messages];
    working = true;
    return messages;
  };
  for (const delivery of outbox.values()) {
    if (
      delivery.id !== id ||
      delivery.fence !== fence ||
      !pendingSend(delivery) ||
      // A waiting queue entry is not a timeline row or boundary of a live turn.
      (delivery.queue && delivery !== executingDelivery && !delivery.savedRow)
    )
      continue;
    const saved = messages.findIndex(
      (row, i) =>
        i >= since &&
        row.role === 'user' &&
        row.submissionId === delivery.submissionId
    );
    if (saved >= 0 && !messages[saved].cached) continue;
    const row = {
      ...delivery.message,
      id: `pending:${delivery.submissionId}`,
      submissionId: delivery.submissionId,
      role: 'user',
      text: delivery.message?.text ?? delivery.composition.value,
      files: [],
      optimistic: true,
      settled: Boolean(delivery.savedRow)
    };
    // A read stage is not delivery settlement. Keep the mounted local echo
    // and its images until the normal hydrated snapshot reconciles the send.
    if (saved >= 0) {
      writable()[saved] = row;
      continue;
    }
    const next = delivery.savedRow
      ? messages.findIndex(
          (item, i) =>
            i >= since &&
            typeof item.id === 'number' &&
            item.id > delivery.savedRow
        )
      : -1;
    writable().splice(next < 0 ? messages.length : next, 0, row);
  }
  const group = acknowledgedSteers.get(id);
  if (
    group?.fence === fence &&
    (group.generation === execution(target)?.runningGeneration || !target.fresh)
  ) {
    // Stock can join several steers with newlines. Its persisted row has no request ID.
    // Match in order, once per occurrence, against newer rows in this binding only.
    let remaining = group.entries;
    let assistant = 0;
    for (
      let i = messages.findLastIndex(row => row.role === 'separator') + 1;
      i < messages.length;
      i++
    ) {
      const row = messages[i];
      if (row.role === 'assistant') assistant = Math.max(assistant, row.id);
      if (
        row.role !== 'user' ||
        row.submissionId ||
        row.files.length ||
        row.fileNames?.length
      )
        continue;
      const body = `\n${row.text}\n`;
      let next = 0;
      remaining = remaining.filter(entry => {
        if (row.id <= entry.after || (!row.steer && assistant <= entry.after))
          return true;
        const part = `\n${entry.text}\n`;
        const start = body.indexOf(part, next);
        if (start === -1) return true;
        next = start + part.length - 1;
        return false;
      });
      if (!remaining.length) break;
    }
    if (remaining.length) writable().push(...remaining);
  } else if (group && target.fresh) {
    acknowledgedSteers.delete(id);
  }
  target.toolLabel = '';
  const running = active?.running;
  const toolActivity = (preview, live) => {
    const activity = {
      role: 'activity',
      id: `tools:${preview.id}`,
      live,
      ...(live
        ? {calls: preview.calls}
        : {groups: summarizeTools(preview.calls)})
    };
    if (live) target.toolLabel = liveToolLabel(activity);
    return activity;
  };
  for (const preview of turns.values()) {
    const user = messages.findIndex(
      (row, i) =>
        i >= since &&
        row.role === 'user' &&
        (row.id === preview.user ||
          (preview.submissionId && row.submissionId === preview.submissionId))
    );
    if (user < 0) continue;
    const activityId = `activity:${fence}:${preview.user ?? messages[user].id}`;
    const savedActivity = messages.findIndex(
      (row, i) => i > user && row.id === activityId
    );
    if (savedActivity >= 0)
      writable()[savedActivity] = {
        ...messages[savedActivity],
        streamId: `tools:${preview.id}`
      };
    const final = preview.final
      ? messages.findIndex(
          row => row.id === preview.final && row.role === 'assistant'
        )
      : -1;
    if (final >= 0) {
      writable()[final] = {...messages[final], streamId: preview.id};
      turns.delete(preview.id);
      continue;
    }
    // Only compare saved segments of this turn, in order, not equal text in a later turn.
    let end = user + 1;
    let segment = 0;
    let savedReply;
    for (; end < messages.length; end++) {
      const row = messages[end];
      if (row.role === 'user' && !row.steer && !row.steerPreview) break;
      if (row.role === 'assistant' && !row.provisional) {
        savedReply = end;
        if (row.text === preview.parts[segment]) segment++;
      }
    }
    if (
      !preview.final &&
      target.fresh &&
      (end < messages.length || (!snapshot?.busy && (preview.closed || !turn)))
    ) {
      if (savedReply !== undefined)
        writable()[savedReply] = {
          ...messages[savedReply],
          streamId: preview.id
        };
      turns.delete(preview.id);
      continue;
    }
    const prose = preview.parts.slice(segment).filter(Boolean).join('\n\n');
    const rows = [];
    const toolRunning = running && preview.id === turn?.id;
    if (
      savedActivity < 0 &&
      preview.calls.length &&
      (preview.closed || toolRunning)
    )
      rows.push(toolActivity(preview, !preview.closed && !stopping));
    if (prose)
      rows.push({
        id: preview.id,
        role: 'assistant',
        text: prose,
        files: [],
        provisional: true
      });
    if (rows.length) writable().splice(end, 0, ...rows);
  }
  // A mounted, authenticated reply can run tools before its input reaches history.
  if (
    running &&
    !stopping &&
    target.notification === undefined &&
    !target.unreadLanding &&
    !turn?.closed &&
    turn?.calls.length &&
    !target.toolLabel
  )
    writable().push(toolActivity(turn, true));
  target.terminalGap = Boolean(
    turn?.closed &&
    !target.fresh &&
    (turn.final
      ? !snapshot?.messages.some(row => row.id === turn.final)
      : snapshot?.running)
  );
  const timing = turn?.submissionId && sendDiagnostics.get(turn.submissionId);
  const mounted =
    timing?.renderView &&
    timing.renderView === diagnosticView(id) &&
    messages.find(
      row =>
        row.role === 'assistant' &&
        !row.cached &&
        row.text?.trim() &&
        (row.id === turn.id ||
          row.id === turn.final ||
          row.replyFor === turn.submissionId)
    );
  renderMessages(messages, live, sent, settlingCache, place);
  if (
    mounted &&
    $(
      `#thread article[data-id="${CSS.escape(String(mounted.id))}"] .reply-copy`
    )?.textContent.trim()
  ) {
    timing.mark('rendered');
    timing.renderView = undefined;
  }
}

function paintLive(id) {
  const owner = connection;
  const view = current;
  if (phase !== 'ready' || view?.id !== id || view.replyFrame !== undefined)
    return;
  view.replyFrame = requestAnimationFrame(() => {
    delete view.replyFrame;
    if (
      connection !== owner ||
      current !== view ||
      view.notification !== undefined ||
      view.unreadLanding
    )
      return;
    renderTopicMessages(view, view.liveHistory || Boolean(view.snapshot));
    controls();
  });
}

function pruneDeliveries() {
  for (const entry of outbox.values()) {
    const topic = topics.get(entry.id);
    if (
      !topic ||
      (pendingSend(entry) &&
        entry.fence !== topic.historyTarget &&
        !entry.submitting &&
        !(entry.id === current?.id && entry.fence === current.initialized) &&
        operations.get(operationKey(entry.id)) !== 'send')
    )
      removeDelivery(entry);
  }
}

function reconcileSavedRows(id, fence, rows) {
  const start = rows.findLastIndex(row => row.role === 'separator') + 1;
  let removed = false;
  for (const entry of outbox.values())
    if (
      entry.id === id &&
      entry.fence === fence &&
      pendingSend(entry) &&
      rows.some(
        (row, i) =>
          i >= start &&
          row.role === 'user' &&
          row.submissionId === entry.submissionId
      )
    ) {
      removeDelivery(entry);
      removed = true;
    }
  return removed;
}

function deliveryCheckFailed(delivery, target) {
  delivery.receiptChecked = delivery.checkFailed = true;
  if (delivery.reviewing === target) {
    delete delivery.reviewing;
    delivery.reviewed = true; // The explicit check failed; only local actions are safe.
  }
}

function reconcileDelivery(owner, target) {
  const {id, snapshot} = target;
  reconcileSavedRows(id, snapshot.fence, snapshot.messages);
  const delivery = marker(id);
  if (
    !delivery ||
    delivery.state === 'prepared' ||
    snapshot.busy ||
    delivery.fence !== snapshot.fence
  ) {
    clearTimeout(target.historyCheck);
    target.historyCheck = undefined;
    return;
  }
  if (target.historyCheck !== undefined || target.deliveryCheck) return;
  const scoped = () =>
    connection === owner &&
    current === target &&
    marker(id) === delivery &&
    composerFence(target) === delivery.fence;
  if (
    delivery.reviewing !== target &&
    !delivery.receiptChecked &&
    delivery.checks < historyChecks.length
  ) {
    target.historyCheck = setTimeout(() => {
      target.historyCheck = undefined;
      if (!scoped() || !target.fresh) return;
      delivery.checks++;
      refreshCurrent();
    }, historyChecks[delivery.checks]);
  } else if (delivery.reviewing === target || !delivery.receiptChecked) {
    const check = (target.deliveryCheck = new AbortController());
    void owner.client
      .deliveryReceipt(
        id,
        delivery.fence,
        delivery.submissionId,
        delivery.admission,
        delivery.state === 'attempted' ? delivery.origin : undefined,
        AbortSignal.any([check.signal, AbortSignal.timeout(10_000)])
      )
      .then(receipt => {
        if (check.signal.aborted || !scoped()) return;
        const reviewed = delivery.reviewing === target;
        delivery.receiptChecked = true;
        delete delivery.checkFailed;
        if (reviewed) delete delivery.reviewing;
        if (
          receipt?.notSubmitted &&
          delivery.state === 'attempted' &&
          !delivery.admission
        ) {
          failDelivery(delivery);
          notices.set(operationKey(id), 'Not sent.');
          renderTopicMessages(target, false);
          return;
        }
        if (
          receipt &&
          ['queued', 'started', 'terminal'].includes(receipt.status)
        ) {
          delivery.state = 'accepted';
          delivery.admission = receipt.admission_id;
          const exact = receipt.result?.persisted_turn;
          const user = exact?.user_row_id;
          if (
            receipt.status === 'terminal' &&
            receipt.outcome === 'completed' &&
            Number.isSafeInteger(user) &&
            receipt.result?.session_id === delivery.fence &&
            user > 0 &&
            Array.isArray(exact.row_ids) &&
            exact.row_ids.includes(user) &&
            (!exact.submission_id ||
              exact.submission_id === delivery.submissionId)
          )
            delivery.savedRow = user;
          saveTabDrafts();
        }
        delivery.reviewed = Boolean(
          reviewed &&
          (!receipt || ['terminal', 'unknown'].includes(receipt.status))
        );
        renderTopicMessages(target, false);
      })
      .catch(() => {
        if (!check.signal.aborted && scoped())
          deliveryCheckFailed(delivery, target);
      })
      .finally(() => {
        if (delivery.reviewing === target) delete delivery.reviewing;
        if (target.deliveryCheck === check) delete target.deliveryCheck;
        if (current === target) controls();
      });
  }
}
function closeConnection() {
  stopVoice();
  cancelAttachmentWork();
  const owner = connection;
  connection = null;
  clearTimeout(owner?.inboxTimer);
  clearInbox(owner);
  owner?.reading?.abort();
  if (current) {
    clearTimeout(current.historyCheck);
    current.deliveryCheck?.abort();
    current.historyCheck = undefined;
    current.fresh = false;
    current.liveHistory = false;
    delete current.recentJump;
    finishForegroundUnread(current);
  }
  clearTimeout(owner?.warmTimer);
  owner?.auth.abort();
  owner?.client?.disconnect();
}
function disconnected(error) {
  if (!navigator.onLine) {
    current?.finishSendCheck?.();
    current?.cancelSend?.();
    clearTimeout(retryTimer);
    retryTimer = undefined;
    failedAttempts = 0;
    failureStatus = '';
  } else if (phase === 'connecting' && ++failedAttempts >= 2) {
    failureStatus =
      !connection?.client || error?.reason === 'ticket_failed'
        ? 'Couldn’t verify sign-in. Retrying…'
        : 'Couldn’t connect to chat. Retrying…';
  }
  closeConnection();
  phase = 'disconnected';
  updateRecentMessages();
  controls();
  if (suspended || !navigator.onLine || retryTimer !== undefined) return;
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    void connect();
  }, retryDelay);
  retryDelay = Math.min(30000, retryDelay * 2);
}
function invalidateAccount(clearDisk = true) {
  frozenResume = undefined;
  resumeExpected = undefined;
  const raw = readResumeKey();
  if (clearDisk || savedResume(raw)?.scope === cacheScope) replaceResume(raw);
  if (clearDisk) purgePendingReads();
  const diagnosticsCleared = sendDiagnostics.use(undefined, clearDisk);
  const cleared =
    clearDisk &&
    Promise.all([
      clearRecentHistory(),
      eraseDevice().catch(deviceUnavailable),
      diagnosticsCleared
    ]);
  clearPreviews();
  discardTabDrafts();
  clearAccount();
  return cleared;
}
function clearAccount() {
  sendDiagnostics.use(undefined);
  diagnosticsSettings.reset();
  resetScheduledJobs();
  appModel.options = null;
  resetIncidents();
  stopVoice();
  cancelAttachmentWork();
  draftAccountEpoch++;
  clearTimeout(draftSaveTimer);
  draftSaveTimer = undefined;
  loadedDraftScope = undefined;
  forgetDevice();
  menu.hidePopover();
  closeTopicEntry();
  unconfirmedCreation = false;
  closeTopicSettings(false);
  if (settings.open) settings.close();
  appModelView = null;
  client?.close();
  client = null;
  for (const entry of outbox.values()) releaseDraft(entry.composition);
  outbox.clear();
  operations.clear();
  acknowledgedSteers.clear();
  seenEvents.clear();
  pendingReads.clear();
  refusedReads.clear();
  readStore = undefined;
  places.clear();
  current?.finishSendCheck?.();
  current?.cancelSend?.();
  current = null;
  syncChatBack();
  account = null;
  cacheScope = undefined;
  offlineLease = undefined;
  clearMemoryHistory();
  registryKnown = false;
  topics = new Map();
  topicsNote = '';
  backPending = false;
  for (const id of drafts.keys()) clearDraft(id);
  renderDraftImages();
  notices.clear();
  stopRequested.clear();
  clearView();
  setTopicSwitch(false);
  app.dataset.page = 'topics';
  setTitle();
  draft.value = '';
  $('#account').hidden = true;
  renderTopics();
}

async function signedInAccount(owner, cancel) {
  const response = await incidentFetch('identity', '/api/auth/me', {
    credentials: 'same-origin',
    cache: 'no-store',
    signal: AbortSignal.any([
      owner.auth.signal,
      AbortSignal.timeout(10000),
      ...(cancel ? [cancel] : [])
    ])
  });
  if (connection !== owner) throw new Error('Connection changed.');
  if (response.status === 401 || response.status === 403) {
    const cleared = invalidateAccount();
    accountEvents.postMessage('identity-changed');
    setUnreadBadge(0);
    const next = `${location.pathname}${location.search}${location.hash}`;
    await cleared;
    if (connection !== owner) throw new Error('Connection changed.');
    location.replace(`/login?${new URLSearchParams({next})}`);
    throw Object.assign(new Error('Sign-in expired.'), {reason: 'sign_in'});
  }
  if (!response.ok) throw new Error('Auth unavailable');
  const identity = await response.json();
  if (!identity?.user_id) throw new Error('No verified identity');
  const verified = JSON.stringify([
    identity.provider,
    identity.org_id,
    identity.user_id
  ]);
  try {
    const consent = offlineReadingConsent();
    if (consent && JSON.parse(consent.scope)[1] !== verified)
      revokeOfflineReading();
  } catch {}
  return verified;
}
async function connect(manual = false) {
  if (suspended || phase !== 'disconnected' || (!manual && !navigator.onLine))
    return;
  clearTimeout(retryTimer);
  retryTimer = undefined;
  closeConnection();
  const owner = {
    auth: new AbortController(),
    client: null,
    warmQueue: [],
    searchable: new WeakSet(),
    readDispatched: new Set(),
    timedOutReads: new Map(),
    readRetries: new Map(),
    readStorageDirty: true,
    created: new Map()
  };
  connection = owner;
  phase = 'connecting';
  controls();
  try {
    const verified = await signedInAccount(owner);
    if (connection !== owner) return;
    if (account !== null && account !== verified) {
      invalidateAccount();
      accountEvents.postMessage('identity-changed');
    }
    account = verified;
    $('#account').hidden = false;
    if (!client) {
      const active = new HermesClient({
        onChange(id, readAck = false, target, deleted = false) {
          if (connection?.client !== active) return;
          if (!readAck) invalidateInboxTopic(connection, id);
          if (
            !readAck &&
            connection.searchable.delete(cachedTopicHistory(cacheScope, id))
          )
            updateRecentMessages();
          if (deleted && operations.get(operationKey(id)) !== 'delete') {
            topics.delete(id);
            discardTopicDrafts(id);
            discardHistory(id);
            if (current?.id === id) applyLocation(true);
            renderTopics();
          } else if (
            target &&
            topics.has(id) &&
            topics.get(id).historyTarget !== target
          ) {
            topics.set(id, {...topics.get(id), historyTarget: target});
            pruneHistory(
              (cachedId, entry) => cachedId !== id || entry.target === target,
              true
            );
            discardTopicDeliveries(id, {except: target, keepPreparing: true});
            if (current?.id === id) showRoute(id);
          }
          if (!readAck && current?.id === id) {
            paintLive(id);
            refreshCurrent();
          } else if (!readAck && phase === 'ready' && marker(id)) {
            const fence = topics.get(id)?.historyTarget;
            confirmQueued(id, fence, active.execution(id, fence));
            const turn = active.liveTurn(id, fence);
            if (turn?.closed && turn.user && turn.final) {
              const delivery = turnDelivery(id, fence, turn);
              if (delivery) {
                removeDelivery(delivery);
                controls();
              }
            }
          }
          refreshTopics();
        },
        onReply: paintLive,
        diagnosticView,
        onDisconnect() {
          if (connection?.client === active) disconnected();
        }
      });
      client = active;
    }
    owner.client = client;
    await owner.client.connect();
    if (connection !== owner) return;
    const scope = JSON.stringify([
      location.origin,
      verified,
      owner.client.profile
    ]);
    if (cacheScope !== scope) {
      if (cacheScope) {
        if (settings.open) settings.close();
        diagnosticsSettings.reset();
        resetScheduledJobs();
        appModel.options = null;
      }
      seenEvents.clear();
      pendingReads.clear();
      refusedReads.clear();
      const store = await openPendingReads(scope);
      if (connection !== owner) return;
      readStore = store;
    }
    cacheScope = scope;
    try {
      const consent = offlineReadingConsent();
      if (consent && consent.scope !== cacheScope) revokeOfflineReading();
    } catch {}
    const firstLoad = loadedDraftScope !== cacheScope;
    const beforeList = firstLoad && listedDraftVersions();
    const resumeBeforeList = readResumeKey();
    const checked = listingTime();
    const listing = await owner.client.listTopics();
    if (connection !== owner) return;
    owner.recent = openRecentHistory(cacheScope, owner.auth.signal, () =>
      accountEvents.postMessage('identity-changed')
    );
    topics = new Map(listing.map(topic => [String(topic.id), topic]));
    for (const [id, topic] of owner.created) topics.set(id, topic);
    pruneResume(resumeBeforeList, true);
    owner.created.clear();
    if (firstLoad) {
      await loadDeviceDrafts(beforeList);
      if (connection !== owner) return;
      loadTabDrafts();
    }
    registryKnown = true;
    for (const entry of outbox.values()) {
      entry.checks = 0;
      entry.receiptChecked = entry.reviewed = false;
      delete entry.checkFailed;
      delete entry.copyNotice;
      delete entry.reviewing;
    }
    topicsNote = '';
    owner.topicJobsVerified = true;
    phase = 'ready';
    sendDiagnostics.use(cacheScope);
    void diagnosticsSettings.refresh();
    void incidentFetch('voice-status', '/api/audio/voice-live/status', {
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.any([owner.auth.signal, AbortSignal.timeout(8000)])
    })
      .then(response => response.ok && response.json())
      .then(status => {
        if (connection === owner && status?.available === true) {
          owner.gptLive = true;
          controls();
        }
      })
      .catch(() => {});
    retryDelay = 1000;
    failedAttempts = 0;
    failureStatus = '';
    const previous = current;
    reconcileReadEvents(owner);
    syncUnreadBadge();
    updateHistoryQueue(owner);
    void owner.recent.then(cache => {
      if (connection !== owner) return;
      offlineLease = cache?.lease;
      controls();
      void updateOfflineTopics(owner, listing, checked);
    });
    renderTopics();
    applyLocation();
    if (current && current === previous) refreshCurrent();
    scheduleHistory(owner);
  } catch (error) {
    if (connection !== owner || error.reason === 'sign_in') return;
    current?.finishSendCheck?.();
    if (['profile_changed', 'profile_mismatch'].includes(error.reason))
      invalidateAccount();
    if (error.reason === 'profile_changed')
      accountEvents.postMessage('identity-changed');
    disconnected(error);
  }
}
resume.onclick = refreshCurrent;
$('#topics-resume').onclick = refreshTopics;
topicsRetry.onclick = chatRetry.onclick = () => connect(true);
// Stock streams events for mounted sessions only. Poll metadata to discover
// changes in background topics without mounting them.
// ponytail: one profile-wide snapshot every 5s in the foreground; use a stock
// activity subscription instead if Hermes exposes one.
setInterval(() => {
  if (
    [...outbox.values()].some(
      entry => !entry.expired && Date.now() - entry.time >= outboxLifetime
    )
  ) {
    saveTabDrafts();
    controls();
  }
  if (!document.hidden && topics.size && !connection?.listing) refreshTopics();
}, 5000);
$('#account').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  accountEvents.postMessage('signing-out');
  suspended = true;
  clearTimeout(retryTimer);
  closeConnection();
  const cleared = invalidateAccount();
  setUnreadBadge(0);
  await cleared;
  accountEvents.postMessage('signed-out');
  HTMLFormElement.prototype.submit.call(form);
});
accountEvents.onmessage = ({data}) => {
  // Never probe the still-valid session while the logout POST is in flight.
  if (data === 'signing-out' || data === 'signed-out') {
    // An older Wings tab also broadcasts logout, but cannot purge this queue.
    if (!suspended && !readStore?.fenced()) purgePendingReads();
    suspended = true;
  } else if (data !== 'identity-changed' || !account) return;
  invalidateAccount(false);
  setUnreadBadge(0);
  disconnected();
  if (data === 'signed-out') location.replace('/login');
};
window.addEventListener('focus', () => {
  if (phase === 'disconnected') void connect();
  refreshTopics();
  refreshCurrent();
});
function reconnectIfNeeded() {
  if (phase === 'disconnected') void connect();
}
window.addEventListener('online', reconnectIfNeeded);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    reconnectIfNeeded();
    refreshTopics();
    refreshCurrent();
  } else {
    stopInbox(connection);
    finishForegroundUnread(current);
    stopVoice();
    if (current) delete current.diagnosticView;
    controls();
    saveResume();
  }
});
window.addEventListener('offline', disconnected);
window.addEventListener('pagehide', event => {
  stopVoice();
  saveResume();
  frozenResume = event.persisted ? resumeSnapshot(current) : undefined;
  current?.cancelSend?.();
  // No queued local operation can reach the socket after this point. Keep
  // attempted submissions uncertain, even if teardown later loses the ack.
  for (const entry of outbox.values())
    if (entry.state === 'prepared') entry.state = 'failed';
  if (draftSaveTimer !== undefined || outbox.size || pendingDraftWrites.size)
    saveTabDrafts(true);
  suspended = true;
  clearTimeout(retryTimer);
  retryTimer = undefined;
  retryDelay = 1000;
  failedAttempts = 0;
  failureStatus = '';
  closeConnection();
  phase = 'disconnected';
  clearAccount();
});
window.addEventListener('pageshow', event => {
  if (event.persisted) {
    suspended = false;
    void connect();
  }
});

function captureTopicAction() {
  return {
    view: current,
    owner: connection,
    fence: current.snapshot.fence,
    name: current.topic.name,
    pinned: Boolean(current.topic.pinned)
  };
}

function chosenFamily(field) {
  return field.querySelector(':checked')?.value ?? '';
}

function readModel({field, effort}) {
  return JSON.stringify([chosenFamily(field), effort.value]);
}

function renderEfforts(picker, selected = '') {
  const {field, effort, options, defaultLabel} = picker;
  const family = chosenFamily(field);
  const levels =
    options?.families.find(choice => choice.id === family)?.levels ?? [];
  effort.replaceChildren(
    new Option(family ? 'Hermes default' : defaultLabel, ''),
    ...levels.map(level => new Option(effortLabels[level], level))
  );
  if (selected && !levels.includes(selected)) {
    const option = new Option('Saved level unavailable', selected);
    option.disabled = true;
    effort.append(option);
  }
  effort.value = selected;
}

function familyOption(field, label, id, selected, disabled = false) {
  const card = document.createElement('label');
  const input = document.createElement('input');
  Object.assign(input, {
    type: 'radio',
    name: field.id,
    value: id,
    checked: id === selected,
    disabled
  });
  card.append(input, label);
  return card;
}

function updateFamilySummary({field, options, defaultLabel}) {
  const family = chosenFamily(field);
  const inherited =
    !family && field === topicModel.field && options?.app_default[0];
  const choice = options?.families.find(
    item => item.id === (family || inherited)
  );
  const summary = field.previousElementSibling;
  text(
    summary.querySelector('strong'),
    choice
      ? `${choice.brand} ${choice.label}`
      : options && (family || inherited)
        ? 'Saved family unavailable'
        : defaultLabel
  );
  if (field === topicModel.field) {
    const effort = inherited && effortLabels[options.app_default[1]];
    text(
      summary.querySelector('small'),
      inherited
        ? effort
          ? `App default · ${effort} thinking`
          : 'App default'
        : ''
    );
  }
}

function renderModel(picker, value) {
  const {field, options, defaultLabel} = picker;
  const [family, effort] = JSON.parse(value);
  const families = options?.families ?? [];
  field.replaceChildren(familyOption(field, defaultLabel, '', family));
  for (const {brand, label, id} of families) {
    field.append(familyOption(field, `${brand} ${label}`, id, family));
  }
  if (family && !families.some(choice => choice.id === family)) {
    field.append(
      familyOption(field, 'Saved family unavailable', family, family, true)
    );
  }
  updateFamilySummary(picker);
  renderEfforts(picker, effort);
}

function controlModel(picker, locked, saving) {
  const {field, effort, options} = picker;
  field.disabled = locked || !options;
  field.setAttribute('aria-disabled', String(saving));
  if (picker === appModel) {
    appModelTrigger.setAttribute('aria-disabled', String(field.disabled));
    effort.setAttribute('aria-disabled', String(saving));
  }
  effort.disabled =
    field.disabled ||
    (saving && picker !== appModel) ||
    !chosenFamily(field) ||
    effort.options.length === 1;
}

async function loadTopicModelOptions(view) {
  const picker = topicModel;
  picker.field.hidePopover();
  picker.options = null;
  const request = (picker.request = {});
  const owner = connection;
  renderModel(picker, view.topic.model);
  text(picker.status, 'Checking signed-in providers…');
  controls();
  try {
    const options = await owner?.client.modelOptions();
    if (!options) throw new Error();
    if (picker.request !== request) return;
    if (owner !== connection) throw new Error();
    picker.options = options;
    picker.saved = current.topic.model;
    renderModel(picker, picker.saved);
    text(
      picker.status,
      options.families.length
        ? ''
        : 'No supported families available. Check provider sign-in in Hermes.'
    );
  } catch {
    if (picker.request === request)
      text(
        picker.status,
        'Couldn’t check signed-in providers. Reopen settings to try again.'
      );
  } finally {
    if (picker.request === request) controls();
  }
}

function sizeTopicSettings(event) {
  if (topicSettings.hidden) return;
  const viewport = window.visualViewport;
  if (viewport?.scale === 1) {
    document.body.style.setProperty(
      '--topic-settings-top',
      `${viewport.offsetTop}px`
    );
    topicSettings.style.setProperty('--task-height', `${viewport.height}px`);
  } else {
    document.body.style.removeProperty('--topic-settings-top');
    topicSettings.style.removeProperty('--task-height');
  }
  const field = document.activeElement;
  if (
    event?.type !== 'scroll' &&
    (field === emojiEditor.field || field === $('#topic-instruction-text'))
  ) {
    field.scrollIntoView({block: 'nearest'});
  }
}
function sizeTopicSheet() {
  const viewport = window.visualViewport;
  if (viewport?.scale !== 1) {
    taskDialog.style.removeProperty('--topic-sheet-bottom');
    taskDialog.style.removeProperty('--topic-sheet-height');
    return;
  }
  const bottom =
    document.documentElement.clientHeight -
    viewport.offsetTop -
    viewport.height;
  taskDialog.style.setProperty(
    '--topic-sheet-bottom',
    `${Math.max(0, bottom)}px`
  );
  taskDialog.style.setProperty('--topic-sheet-height', `${viewport.height}px`);
}
// Some browsers resize or pan only the visual viewport when the keyboard opens.
for (const type of ['resize', 'scroll'])
  window.visualViewport?.addEventListener(type, event => {
    if (taskDialog.open) sizeTopicSheet();
    else sizeTopicSettings(event);
  });

function showTopicSettings() {
  if (!topicSettings.hidden) return;
  stopVoice();
  closeTopicEntry();
  if (settings.open) settings.close();
  $('#image-preview').close();
  menu.hidePopover();
  settingsChanged = false;
  dismissSettingsToast($('#settings-toast'));
  topicSettings.hidden = false;
  sizeTopicSettings();
  app.inert = true;
  syncTopicFields();
  void loadTopicModelOptions(current);
  topicSettings.querySelector('.settings-scroll').scrollTop = 0;
  settingsTitle.focus({preventScroll: true});
  controls();
}
function closeTopicSettings(restoreFocus) {
  if (topicSettings.hidden) return;
  for (const editor of topicEditors) editor.edit = null;
  topicModel.request = null;
  topicModel.field.hidePopover();
  closeFreshConfirmation();
  closeDeleteConfirmation();
  topicSettings.hidden = true;
  app.inert = false;
  if (restoreFocus) {
    overflow.focus({preventScroll: true});
    if (current?.topic.unread) refreshCurrent();
    else if (current?.readOwner === connection) watchTopicRead(connection, current);
    if (settingsChanged) showSettingsToast('Changes saved.', true);
  }
}
openTopicSettings.onclick = () => {
  if (!current) return;
  history.pushState(
    {...history.state, channelsTopicSettings: current.id},
    '',
    location.href
  );
  showTopicSettings();
};
async function backFromTopicSettings() {
  if (settingsBackPending || settingsBack.disabled) return;
  const saved = await saveTopicEdits();
  if (topicSettings.hidden) return;
  if (!saved || topicEditors.some(editor => editor.edit)) {
    const error = topicEditors.find(editor => editor.edit?.error)?.edit.error;
    showSettingsToast(
      error || 'Couldn’t save changes. Your edits are still here.'
    );
    return;
  }
  if (settingsBackPending) return;
  settingsBackPending = true;
  controls();
  history.back();
}
settingsBack.onclick = backFromTopicSettings;
topicSettings.onkeydown = event => {
  if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) {
    event.preventDefault();
    if (topicModel.field.matches(':popover-open'))
      topicModel.field.hidePopover();
    else if (deleteIntent) {
      if (!cancelDelete.disabled) closeDeleteConfirmation(true);
    } else if (freshIntent) closeFreshConfirmation(true);
    else void backFromTopicSettings();
  }
};
function syncTopicFields() {
  for (const editor of topicEditors) {
    if (!editor.edit) {
      const value = current.topic[editor.property];
      if (editor === topicModel) {
        if (editor.saved !== value) renderModel(editor, value);
      } else if (editor.field.value !== value) editor.field.value = value;
      editor.saved = value;
    }
  }
}
function staleTopicEdit({edit, property}) {
  return (
    current !== edit.view ||
    current.snapshot?.fence !== edit.fence ||
    current.topic[property] !== edit.previous
  );
}
const toastMotion = matchMedia('(prefers-reduced-motion: no-preference)');
const toastOffset = {opacity: 0, transform: 'translateY(-8px)'};
const toastRest = {opacity: 1, transform: 'translateY(0)'};
let settingsToast;
function clearSettingsToast(view) {
  if (!view || settingsToast !== view) return;
  clearTimeout(view.timer);
  view.animation?.cancel();
  view.element.textContent = '';
  settingsToast = null;
}
function dismissSettingsToast(element) {
  const view = settingsToast;
  if (view?.element !== element || view.exiting) return;
  clearTimeout(view.timer);
  if (!toastMotion.matches) return clearSettingsToast(view);
  const {opacity, transform} = getComputedStyle(element);
  view.animation?.cancel();
  view.exiting = true;
  view.animation = element.animate([{opacity, transform}, toastOffset], {
    duration: 360,
    fill: 'forwards'
  });
  view.animation.onfinish = () => clearSettingsToast(view);
}
toastMotion.addEventListener('change', () => {
  if (toastMotion.matches) return;
  if (settingsToast?.exiting) clearSettingsToast(settingsToast);
  else settingsToast?.animation?.cancel();
});
function showSettingsToast(
  message,
  success = false,
  toast = $('#settings-toast')
) {
  clearSettingsToast(settingsToast);
  toast.dataset.result = success ? 'success' : 'failure';
  toast.textContent = message;
  const view = (settingsToast = {
    element: toast,
    timer: setTimeout(() => {
      if (settingsToast === view) dismissSettingsToast(toast);
    }, 5000)
  });
  if (toastMotion.matches) {
    view.animation = toast.animate([toastOffset, toastRest], {
      duration: 400,
      easing: 'cubic-bezier(.25, .65, .45, 1)'
    });
  }
}
function saveTopicEdit(editor) {
  const {edit, field, kind} = editor;
  if (!edit) return true;
  if (edit.saving) return edit.saving;
  const value =
    editor === topicModel
      ? readModel(editor)
      : editor === emojiEditor
        ? edit.emoji
        : field.value.trim();
  if (value === edit.previous) {
    editor.edit = null;
    syncTopicFields();
    controls();
    return true;
  }
  const pending = settingsSave;
  const save = Promise.resolve(pending)
    .then(async () => {
      if (editor.edit !== edit) return false;
      edit.error = '';
      if (staleTopicEdit(editor)) {
        edit.conflict = true;
        edit.error =
          'This setting changed elsewhere. Edit the field again to retry.';
        return false;
      }
      if (
        phase !== 'ready' ||
        current.readFailed ||
        operations.has(operationKey(current.id))
      ) {
        return false;
      }
      if (kind === 'rename' && !value) {
        edit.error = 'Couldn’t save changes. Enter a topic name.';
        return false;
      }
      if (
        !(await changeTopic(kind, captureTopicAction(), value, edit.previous))
      ) {
        if (editor === topicModel && editor.edit === edit) {
          edit.error =
            'Couldn’t save model settings. Your selection is still here.';
          showSettingsToast(edit.error);
        }
        if (editor === emojiEditor && editor.edit === edit) {
          edit.error =
            'Couldn’t save the topic emoji. Your edit is still here.';
        }
        return false;
      }
      if (editor.edit === edit) {
        editor.edit = null;
        editor.saved = value;
        if (editor === topicModel || editor === emojiEditor)
          edit.view.topic[editor.property] = value;
        if (editor !== topicModel) field.value = value;
        settingsChanged = true;
      }
      return true;
    })
    .finally(() => {
      edit.saving = null;
      if (settingsSave === save) settingsSave = null;
      controls();
    });
  edit.saving = settingsSave = save;
  controls();
  return save;
}
async function saveTopicEdits() {
  const results = await Promise.all(topicEditors.map(saveTopicEdit));
  return results.every(Boolean);
}
for (const editor of topicEditors) {
  const {form, field} = editor;
  const startEdit = () => {
    if (editor === emojiEditor && editor.edit?.error) {
      const toast = $('#settings-toast');
      if (toast.textContent === editor.edit.error) dismissSettingsToast(toast);
    }
    if (!editor.edit || editor.edit.conflict) {
      const previous = editor.edit?.conflict
        ? current.topic[editor.property]
        : editor.saved;
      editor.edit = {view: current, fence: current.snapshot.fence, previous};
    }
    if (editor === emojiEditor) editor.edit.error = '';
    controls();
  };
  if (editor === topicModel) {
    field.onchange = () => {
      renderEfforts(editor);
      updateFamilySummary(editor);
      startEdit();
      void saveTopicEdit(editor);
    };
    editor.effort.onchange = () => {
      startEdit();
      void saveTopicEdit(editor);
    };
    continue;
  }
  if (editor === emojiEditor) {
    const acceptEmoji = () => {
      const previous = editor.edit?.emoji ?? editor.saved;
      if (field.value && !singleEmoji.test(field.value)) {
        field.value = previous;
      } else if (field.value !== previous) {
        startEdit();
        editor.edit.emoji = field.value;
      }
    };
    field.oninput = event => {
      if (!event.isComposing) acceptEmoji();
    };
    field.addEventListener('compositionend', acceptEmoji);
  } else field.oninput = startEdit;
  field.onblur = event => {
    const next = event.relatedTarget;
    if (next !== settingsBack && next !== freshButton) {
      void saveTopicEdit(editor);
    }
  };
  form.onsubmit = event => {
    event.preventDefault();
    void saveTopicEdit(editor);
  };
}
function closeFreshConfirmation(restoreFocus = false) {
  freshIntent = null;
  freshForm.hidden = true;
  freshButton.setAttribute('aria-expanded', 'false');
  if (restoreFocus)
    (freshButton.disabled ? settingsTitle : freshButton).focus({
      preventScroll: true
    });
  controls();
}
const cancelFresh = freshForm.querySelector('[data-cancel-edit]');
freshButton.onclick = async () => {
  if (freshIntent) return closeFreshConfirmation(true);
  if (!(await saveTopicEdits()) || freshButton.disabled || topicSettings.hidden)
    return;
  closeDeleteConfirmation();
  freshIntent = captureTopicAction();
  freshForm.hidden = false;
  freshButton.setAttribute('aria-expanded', 'true');
  cancelFresh.focus();
  controls();
};
cancelFresh.onclick = () => closeFreshConfirmation(true);
freshForm.onsubmit = event => {
  event.preventDefault();
  if (!freshIntent || freshForm.querySelector('[type=submit]').disabled) return;
  const intent = freshIntent;
  closeFreshConfirmation();
  void backFromTopicSettings();
  void changeTopic('fresh', intent);
};
function closeDeleteConfirmation(restoreFocus = false) {
  deleteIntent = null;
  deleteDetails.hidden = cancelDelete.hidden = true;
  deleteButton.setAttribute('aria-expanded', 'false');
  deleteButton.removeAttribute('aria-describedby');
  text(deleteButton, 'Delete topic');
  text(deleteError, '');
  if (restoreFocus)
    (deleteButton.disabled ? settingsTitle : deleteButton).focus({
      preventScroll: true
    });
  controls();
}
deleteButton.onclick = async event => {
  if (!deleteIntent) {
    const view = current;
    if (
      !(await saveTopicEdits()) ||
      current !== view ||
      deleteButton.disabled ||
      topicSettings.hidden ||
      deleteIntent
    )
      return;
    closeFreshConfirmation();
    deleteIntent = captureTopicAction();
    text($('#delete-topic-name'), deleteIntent.name);
    deleteDetails.hidden = cancelDelete.hidden = false;
    deleteButton.setAttribute('aria-expanded', 'true');
    deleteButton.setAttribute(
      'aria-describedby',
      'delete-topic-note delete-topic-error'
    );
    text(deleteButton, 'Confirm');
    cancelDelete.focus({preventScroll: true});
    deleteButton.closest('section').scrollIntoView({block: 'nearest'});
    controls();
    return;
  }
  // A double-click on Delete is not a separate confirmation.
  if (event.detail > 1 || deleteButton.disabled) return;
  const intent = deleteIntent,
    {view, fence} = intent;
  const {id} = view,
    key = operationKey(id),
    actor = account;
  operations.set(key, 'delete');
  text(deleteError, 'Deleting topic…');
  controls();
  try {
    await connection.client.deleteTopic(id, fence);
    if (account !== actor) return;
    discardHistory(id);
    discardTopicDrafts(id);
    notices.delete(key);
    stopRequested.delete(key);
    topics.delete(id);
    topicsNote = '';
    syncUnreadBadge([...topics.values()]);
    renderTopics();
    if (current === view) {
      history.replaceState(null, '', topicsHash);
      showRoute(null, true);
    }
    refreshTopics();
  } catch (error) {
    if (deleteIntent === intent) {
      text(
        deleteError,
        error.reason === 'topic_delete_failed'
          ? 'Couldn’t delete this topic. Try again.'
          : 'Deletion wasn’t confirmed. Check Topics before trying again.'
      );
    }
    refreshTopics();
  } finally {
    operations.delete(key);
    controls();
  }
};
cancelDelete.onclick = () => closeDeleteConfirmation(true);
function placeTopicEntry() {
  const narrow = compact.matches;
  const inline = !narrow && !topicForm.hidden;
  const label = inline ? 'Cancel new topic' : 'New topic';
  newTopic.ariaLabel = newTopic.title = label;
  newTopicIcon.setAttribute('href', inline ? '#i-close' : '#i-plus');
  newTopic.setAttribute('aria-controls', narrow ? 'topic-task' : 'topic-form');
  if (narrow) newTopic.setAttribute('aria-haspopup', 'dialog');
  else newTopic.removeAttribute('aria-haspopup');
  if (topicForm.hidden) return;
  nameField.autofocus = narrow;
  if (narrow) {
    stopVoice();
    taskDialog.append(topicForm);
    sizeTopicSheet();
    taskDialog.showModal();
  } else {
    topicListTools.append(topicForm);
    taskDialog.close();
  }
  nameField.focus({preventScroll: true});
}

function closeTopicEntry(restoreFocus = false) {
  if (topicForm.hidden) return;
  const scroll = topicsPane.scrollTop;
  topicForm.hidden = true;
  nameField.value = '';
  taskDialog.close();
  placeTopicEntry();
  topicsPane.scrollTop = scroll;
  newTopic.disabled = phase !== 'ready' || backPending || Boolean(creation);
  if (restoreFocus) {
    controls();
    const target =
      newTopic.getClientRects().length && !newTopic.disabled
        ? newTopic
        : current && compact.matches
          ? topicsBack
          : topicsPane;
    target.focus({preventScroll: true});
  }
}

newTopic.onclick = () => {
  if (!topicForm.hidden) return closeTopicEntry(true);
  if (newTopic.disabled || creation) return;
  const scroll = topicsPane.scrollTop;
  unconfirmedCreation = false;
  topicNameError = '';
  topicForm.hidden = false;
  placeTopicEntry();
  topicsPane.scrollTop = scroll;
  controls();
};
taskDialog.oncancel = event => {
  event.preventDefault();
  closeTopicEntry(true);
};
taskDialog.onclose = () => {
  if (compact.matches && !taskDialog.open) closeTopicEntry(true);
};
pin.onclick = () => {
  if (pin.disabled) return;
  const intent = captureTopicAction();
  menu.hidePopover();
  void changeTopic('pin', intent);
};
$('#topic-cancel').onclick = () => closeTopicEntry(true);
taskSubmit.onmousedown = event => {
  if (document.activeElement === nameField) event.preventDefault();
};
nameField.oninput = () => {
  topicNameError = '';
  controls();
};
topicForm.onsubmit = async event => {
  event.preventDefault();
  if (taskSubmit.disabled || topicForm.hidden) return;
  const name = nameField.value.trim();
  const start = {owner: connection, account, hash: location.hash, current};
  creation = start;
  controls();
  try {
    const topic = await start.owner.client.createTopic(name);
    if (suspended || account !== start.account) return;
    const id = String(topic.id);
    topics.set(id, topic);
    if (phase === 'connecting') connection.created.set(id, topic);
    topicsNote = '';
    renderTopics();
    if (!topicForm.hidden) {
      const stillHere =
        connection === start.owner &&
        current === start.current &&
        location.hash === start.hash;
      closeTopicEntry(!stillHere);
      if (stillHere) visit(id, false, false);
    }
    refreshTopics();
  } catch (error) {
    if (suspended || account !== start.account) return;
    if (error.reason === 'invalid_params') {
      topicNameError =
        'Use up to 100 characters and remove any control characters.';
      if (!topicForm.hidden && document.activeElement === document.body)
        nameField.focus({preventScroll: true});
      return;
    }
    unconfirmedCreation = true;
    closeTopicEntry(true);
    if (connection === start.owner) disconnected();
  } finally {
    creation = null;
    controls();
  }
};

async function changeTopic(
  kind,
  {view, owner, fence, pinned},
  value,
  previous
) {
  const id = view.id,
    actor = account,
    key = operationKey(id);
  const {client} = owner;
  operations.set(key, kind);
  notices.delete(key);
  controls();
  try {
    if (kind === 'pin') await client.pinTopic(id, !pinned, fence);
    else if (kind === 'rename') await client.renameTopic(id, value, fence);
    else if (kind === 'instructions')
      await client.setInstructions(id, value, previous, fence);
    else if (kind === 'emoji')
      await client.setTopicEmoji(id, value, previous, fence);
    else if (kind === 'model') {
      const [family, effort] = JSON.parse(value);
      await client.setModel(id, family, effort, JSON.parse(previous), fence);
    } else if (kind === 'fresh') await client.freshTopic(id, fence);
    else return false;
    if (account === actor && kind === 'fresh') {
      discardTopicDeliveries(id);
      if (current?.id === id) {
        connection?.reading?.abort();
        invalidateTopicHistory(current);
      } else discardHistory(id);
    }
    if (account === actor && kind === 'pin')
      notices.set(key, pinned ? 'Topic unpinned.' : 'Topic pinned.');
    return true;
  } catch {
    if (account === actor && (kind === 'pin' || kind === 'fresh')) {
      notices.set(
        key,
        'The change wasn’t confirmed. Check Topics and the conversation before trying again.'
      );
    }
    return false;
  } finally {
    operations.delete(key);
    if (account === actor) {
      refreshTopics();
      if (current?.id === id) refreshCurrent();
    }
    controls();
  }
}

async function chatAction(action, voice) {
  if (
    !voice &&
    (action === 'queue'
      ? !canQueueNow()
      : (action === 'stop' ? stop : send).disabled)
  )
    return;
  const started = action === 'send' && !voice ? performance.now() : undefined;
  if (action === 'stop') stopVoice();
  const view = current;
  const {id, snapshot} = view;
  const fence = composerFence(view);
  const active = execution(view);
  const generation = active?.runningGeneration;
  const actor = account,
    key = operationKey(id),
    scope = cacheScope;
  const epoch = draftAccountEpoch;
  const sameDraftAccount = () =>
    account === actor && cacheScope === scope && draftAccountEpoch === epoch;
  let owner = connection;
  const voiceCall = voice?.session;
  const composition = voice
    ? {value: voice.value, fence, images: []}
    : drafts.get(id);
  if (action === 'steer' && composition?.sendOnly) return;
  const queue = action === 'queue';
  const intent = (action === 'send' || queue) && new AbortController();
  const deferred =
    intent &&
    !queue &&
    !view.fresh &&
    !(active && !active.busy && view.terminalGap);
  const submission = (intent || action === 'steer') && {
    id,
    fence,
    submissionId: requestId(),
    composition,
    voice: Boolean(voice),
    steer: action === 'steer',
    queue,
    submitting: queue,
    state: 'prepared',
    admission: null,
    time: Date.now(),
    checks: 0
  };
  const delivery = intent && submission;
  const ownsSubmission = () =>
    sameDraftAccount() && outbox.get(submission.submissionId) === submission;
  const timing =
    started !== undefined &&
    sendDiagnostics.start(delivery.submissionId, started);
  if (voiceCall) {
    voiceCall.turn = delivery;
    voiceCall.cancel = () => {
      intent.abort();
      view.finishSendCheck?.();
    };
  }
  if (!queue) operations.set(key, action);
  notices.delete(key);
  if (action !== 'stop' && document.activeElement === send)
    draft.focus({preventScroll: true});
  if (submission) {
    if (delivery) delete view.unreadLanding;
    rememberDraftView();
    outbox.set(submission.submissionId, submission);
    if (!voice) drafts.delete(id);
    saveTabDrafts();
    if (!voice) showDraft(id);
  }
  const consumed = submission && !voice && saveDeviceDraft(id);
  controls();
  try {
    if (delivery) {
      const {submissionId} = delivery;
      const body = composition.value.trim();
      const reply = composition.reply;
      const message = {
        role: 'user',
        submissionId,
        fence: composition.fence,
        files: [],
        text: reply
          ? `Replying to an earlier assistant message:\n${reply.replace(/^/gm, '> ')}\n\n${body}`
          : body,
        fileNames: [],
        stagedImages: []
      };
      for (const item of composition.images) {
        if (item.url) message.stagedImages.push(item);
        else message.fileNames.push(item.file.name);
      }
      // Optimistic rows are shallow snapshots. Share the receipt even if
      // saved history arrives before a settled optimistic row is rendered.
      if (message.stagedImages.length) message.uploadedImages = [];
      delivery.message = message;
      if (!queue) renderTopicMessages(view, false, false, submissionId);
      if (timing && diagnosticView(id)) timing.mark('optimistic');
      const notSent = () =>
        Object.assign(new Error('Send no longer current.'), {
          notSubmitted: true
        });
      if (deferred) view.cancelSend = () => intent.abort(notSent());
      const canSubmit = (target = fence) => {
        const listed = topics.get(id)?.historyTarget;
        return (
          !intent.signal.aborted &&
          sameDraftAccount() &&
          outbox.get(submissionId) === delivery &&
          connection === owner &&
          phase === 'ready' &&
          navigator.onLine &&
          (!voiceCall || ownsVoice(voiceCall)) &&
          (!deferred ||
            (current === view &&
              !backPending &&
              !topicsReturn &&
              location.hash === chatHash + encodeURIComponent(id) &&
              !view.readFailed &&
              composerFence(view) === target)) &&
          (queue ||
            !(
              owner?.client.execution(id, target)?.busy ?? view.snapshot?.busy
            )) &&
          target === delivery.fence &&
          (listed === target || (listed === fence && target !== fence))
        );
      };
      if (deferred) {
        owner = await new Promise(resolve => {
          const deadline = setTimeout(() => view.finishSendCheck?.(), 30_000);
          view.finishSendCheck = verified => {
            clearTimeout(deadline);
            resolve(verified);
          };
        });
        delete view.finishSendCheck;
        if (!canSubmit()) throw notSent();
        let verified;
        try {
          verified = await signedInAccount(owner, intent.signal);
        } catch {
          throw notSent();
        }
        if (verified !== actor) {
          if (connection === owner) {
            invalidateAccount();
            disconnected();
          }
          throw notSent();
        }
        if (!view.fresh || !canSubmit()) throw notSent();
      }
      if (consumed && !(await consumed)) throw notSent();
      if (!canSubmit()) throw notSent();
      const ack = new AbortController();
      const admission = await owner.client.send(
        id,
        message.text,
        submissionId,
        composition.fence,
        composition.images,
        {
          guard: {canSubmit, signal: intent.signal},
          ack: ack.signal,
          timing,
          voice: voice?.params,
          queue,
          onInitialize(target) {
            if (!ownsSubmission()) return;
            delivery.fence = composition.fence = message.fence = target;
            const next = drafts.get(id);
            if (
              next?.fence === fence &&
              [fence, target].includes(topics.get(id)?.historyTarget)
            ) {
              next.fence = target;
              void saveDeviceDraft(id);
            }
            if (
              current === view &&
              [fence, target].includes(view.topic.historyTarget)
            ) {
              view.initialized = target;
              if (voiceCall?.turn === delivery) {
                voiceCall.initializedFrom = fence;
                voiceCall.fence = target;
                delete voiceCall.subscription;
              }
              renderTopicMessages(view, false);
              controls();
            }
            saveTabDrafts();
          },
          onSubmit(fence, uploadedImages, origin) {
            if (deferred) delete view.cancelSend;
            if (uploadedImages) message.uploadedImages?.push(...uploadedImages);
            delivery.state = 'attempted';
            delivery.origin = origin;
            if (voiceCall)
              voiceCall.subscription = execution(view)?.subscription;
            delivery.abortAck = () => ack.abort();
            saveTabDrafts();
          }
        }
      );
      if (ownsSubmission()) {
        if (admission) {
          delivery.state = 'accepted';
          delivery.admission = admission;
          saveTabDrafts();
        } else {
          failDelivery(delivery);
          if (voice) {
            if (voiceSession === voiceCall)
              finishVoice('Hermes didn’t accept the voice message.');
          } else
            notices.set(
              key,
              reply
                ? 'Hermes didn’t accept the reply.'
                : 'Hermes didn’t accept the message.'
            );
          if (current?.id === id) renderTopicMessages(current, false);
        }
      }
    } else if (action === 'steer') {
      const claimed = !consumed || (await consumed);
      if (!ownsSubmission()) return;
      if (
        !claimed ||
        connection !== owner ||
        phase !== 'ready' ||
        !navigator.onLine
      ) {
        failDelivery(submission);
        return;
      }
      submission.state = 'attempted';
      saveTabDrafts();
      const text = composition.value.trim();
      const accepted = await owner.client.steer(id, fence, generation, text);
      if (ownsSubmission()) {
        if (!accepted) {
          failDelivery(submission);
          notices.set(
            key,
            'Hermes didn’t accept the steering request. Your draft is intact.'
          );
        } else {
          removeDelivery(submission);
          let group = acknowledgedSteers.get(id);
          if (group?.fence !== fence || group.generation !== generation) {
            group = {
              fence,
              generation,
              entries: []
            };
            acknowledgedSteers.set(id, group);
          }
          const after = (snapshot?.messages ?? []).reduce(
            (max, row) =>
              Number.isSafeInteger(row.id) ? Math.max(max, row.id) : max,
            0
          );
          group.entries.push({
            id: `steer:${requestId()}`,
            role: 'user',
            text,
            files: [],
            steerPreview: true,
            after
          });
          if (current?.id === id) renderTopicMessages(current, true);
        }
      }
    } else {
      await owner.client.stop(id, fence, generation);
      if (
        sameDraftAccount() &&
        execution(view)?.runningGeneration === generation
      )
        stopRequested.set(key, generation);
    }
  } catch (error) {
    if (timing && !timing.dispatched) timing.finish('not-sent');
    if (
      delivery &&
      error?.notSubmitted === true &&
      sameDraftAccount() &&
      !delivery.savedRow
    ) {
      failDelivery(delivery);
      if (voice) {
        if (voiceSession === voiceCall)
          finishVoice(
            error.modelNotice ??
              'Voice message not sent. Start voice again to continue.'
          );
      } else
        notices.set(
          key,
          error.modelNotice ??
            error.imageNotice ??
            'Not sent. Your draft is intact. Check the current conversation before trying again.'
        );
      if (current?.id === id) renderTopicMessages(current, false);
    } else if (
      voiceCall &&
      voiceSession === voiceCall &&
      outbox.get(delivery.submissionId) === delivery &&
      !delivery.savedRow
    ) {
      finishVoice(
        'Voice delivery wasn’t confirmed. Check delivery before continuing.'
      );
    } else if (action === 'steer' && ownsSubmission()) {
      const refused = [
        'stale_generation',
        'stale_topic',
        'topic_not_listed',
        'unsupported_control'
      ].includes(error.reason);
      if (refused) {
        failDelivery(submission);
        notices.set(
          key,
          'Hermes couldn’t steer this reply. Your draft is intact.'
        );
      } else {
        submission.state = 'unconfirmed';
        saveTabDrafts();
      }
    } else if (action === 'stop' && account === actor) {
      notices.set(
        key,
        'Stop wasn’t confirmed. Check the current reply before trying again.'
      );
    }
  } finally {
    if (voiceCall) delete voiceCall.cancel;
    if (deferred) delete view.cancelSend;
    if (delivery) delete delivery.abortAck;
    if (queue) submission.submitting = false;
    else if (sameDraftAccount()) operations.delete(key);
    if (account === actor) refreshTopics();
    if (current?.id === id && key === operationKey(id)) refreshCurrent();
    controls();
  }
}
$('#composer').onsubmit = event => {
  event.preventDefault();
  void chatAction(send.dataset.action);
};
voiceStart.onclick = () => {
  if (voiceStart.disabled) return;
  if (connection.gptLive !== true) return startVoiceCall('hermes');
  rememberDraftView();
  choosingVoice = true;
  controls();
  hermesVoice.focus({preventScroll: true});
};
hermesVoice.onclick = () => startVoiceCall('hermes');
gptLive.onclick = () => startVoiceCall('gpt-live');
$('#cancel-voice').onclick = $('#voice-end').onclick = () => finishVoice();
$('#voice-screen-end').onclick = () => finishVoice();
voiceMute.onclick = voiceScreenMute.onclick = () => {
  if (!voiceSession) return;
  const muted = voiceMute.getAttribute('aria-pressed') !== 'true';
  setVoiceMuted(muted);
  voiceSession.call.mute(muted);
};
voiceExpand.onclick = expandVoice;
$('#voice-minimize').onclick = () => minimizeVoice();
voiceScreen.oncancel = event => {
  event.preventDefault();
  minimizeVoice();
};
voiceCC.onclick = () => {
  voiceCaptions.hidden = !voiceCaptions.hidden;
  voiceCC.setAttribute('aria-pressed', String(!voiceCaptions.hidden));
};
voiceAction.onclick = () => {
  if (voiceAction.hasAttribute('data-interrupt')) voiceSession.call.interrupt();
  else minimizeVoice();
};
window.addEventListener('keydown', event => {
  if (
    (voiceSession || choosingVoice) &&
    isPlainEscape(event) &&
    !document.querySelector(':popover-open, dialog[open]')
  ) {
    event.preventDefault();
    finishVoice();
  }
});
function captureSubmitIntent() {
  const active = execution(current);
  return {
    view: current,
    action: send.dataset.action,
    fence: composerFence(current),
    subscription: active?.subscription,
    generation: active?.runningGeneration,
    revision: draftRevision
  };
}

function ownsSubmitIntent(intent) {
  const active = execution(current);
  return (
    current === intent.view &&
    send.dataset.action === intent.action &&
    composerFence(current) === intent.fence &&
    active?.subscription === intent.subscription &&
    active?.runningGeneration === intent.generation &&
    draftRevision === intent.revision
  );
}

function canQueueNow() {
  return (
    queueAllowed &&
    !document.hidden &&
    attachmentFence() &&
    execution(current)?.busy
  );
}

function openQueueOptions(intent) {
  if (
    !canQueueNow() ||
    intent.action !== 'steer' ||
    !ownsSubmitIntent(intent) ||
    queueOptions.matches(':popover-open')
  )
    return;
  queueIntent = intent;
  positionQueueOptions();
  send.setAttribute('aria-expanded', 'true');
  queueOptions.showPopover({source: send});
}
queueOptions.addEventListener('beforetoggle', event => {
  if (event.newState !== 'closed') return;
  queueIntent = undefined;
  if (send.hasAttribute('aria-expanded'))
    send.setAttribute('aria-expanded', 'false');
});
$('#queue-draft').onclick = () => {
  const intent = queueIntent;
  queueOptions.hidePopover();
  if (!intent || !ownsSubmitIntent(intent) || !canQueueNow()) return;
  draft.focus({preventScroll: true});
  void chatAction('queue');
};

let pressedAction;
send.addEventListener('pointerdown', event => {
  if (!event.isPrimary || (event.button !== 0 && event.button !== 2)) return;
  pressedAction = {
    ...captureSubmitIntent(),
    pointer: event.pointerId,
    button: event.button,
    x: event.clientX,
    y: event.clientY,
    time: event.timeStamp
  };
});
document.addEventListener('pointermove', event => {
  const press = pressedAction;
  if (
    press?.pointer === event.pointerId &&
    Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10
  )
    pressedAction.cancelled = true;
});
document.addEventListener('pointercancel', event => {
  if (pressedAction?.pointer === event.pointerId)
    pressedAction.cancelled = true;
});
window.addEventListener('blur', () => {
  if (pressedAction) pressedAction.cancelled = true;
  queueOptions.hidePopover();
});
document.addEventListener('pointerup', event => {
  const press = pressedAction;
  if (
    !press ||
    press.pointer !== event.pointerId ||
    press.button !== event.button ||
    press.cancelled ||
    press.action !== 'steer' ||
    (press.button === 0 && event.timeStamp - press.time < 500)
  )
    return;
  press.cancelled = true;
  if (send.contains(document.elementFromPoint(event.clientX, event.clientY))) {
    // Let the release click pass through its guard before opening a light-dismiss popover.
    requestAnimationFrame(() => openQueueOptions(press));
  }
});
send.addEventListener('contextmenu', event => {
  if (send.dataset.action !== 'steer' && pressedAction?.action !== 'steer')
    return;
  event.preventDefault();
  if (
    !pressedAction &&
    !event.pointerType &&
    !event.sourceCapabilities?.firesTouchEvents
  )
    openQueueOptions(captureSubmitIntent());
});
send.addEventListener('click', event => {
  if (!pressedAction || (!event.detail && !(event.pointerId >= 0))) return;
  const press = pressedAction;
  pressedAction = undefined;
  if (
    press.cancelled ||
    press.view !== current ||
    press.action !== send.dataset.action ||
    (press.action !== 'send' && !ownsSubmitIntent(press))
  )
    event.preventDefault();
});
function physicalSubmit(event) {
  return (
    event.key === 'Enter' &&
    (event.code === 'Enter' || event.code === 'NumpadEnter') &&
    !event.shiftKey &&
    !event.altKey &&
    !event.isComposing &&
    event.keyCode !== 229
  );
}

send.addEventListener('keydown', event => {
  const queueKey = event.ctrlKey || event.metaKey;
  if (physicalSubmit(event) && (queueKey || event.repeat)) {
    event.preventDefault();
    if (queueKey && !event.repeat) void chatAction('queue');
  } else if (
    send.dataset.action === 'steer' &&
    !event.altKey &&
    !queueKey &&
    !event.isComposing &&
    (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))
  ) {
    event.preventDefault();
    if (!event.repeat) openQueueOptions(captureSubmitIntent());
  }
});
// Tapping Send while typing must not take focus from the draft.
send.addEventListener('mousedown', event => {
  if (send.dataset.action !== 'steer' && document.activeElement === draft)
    event.preventDefault();
});
$('#thread').addEventListener('message-reply', event => {
  if (composerFence(current) !== current?.snapshot?.fence) return;
  if (!current?.snapshot || draft.readOnly) return;
  const composition = drafts.get(current.id) ?? {
    value: draft.value,
    fence: current.snapshot.fence,
    images: []
  };
  composition.reply = event.detail;
  rememberDraft(current.id, composition);
  controls();
  draft.focus({preventScroll: true});
});
$('#thread').addEventListener('message-edit', event => {
  const {id, snapshot} = current ?? {};
  const {id: rowId, text: value, editFence} = event.detail;
  if (
    phase !== 'ready' ||
    !navigator.onLine ||
    !snapshot ||
    snapshot.partial ||
    current.notification !== undefined ||
    editFence !== snapshot.fence ||
    editFence !== composerFence(current) ||
    editFence !== topics.get(id)?.historyTarget ||
    location.hash !== chatHash + encodeURIComponent(id) ||
    app.inert ||
    !workspace.hidden ||
    backPending ||
    topicsReturn ||
    draft.disabled ||
    draft.readOnly ||
    !snapshot.messages.some(
      row =>
        row.id === rowId &&
        !row.cached &&
        row.editFence === editFence &&
        row.text === value
    )
  )
    return;
  const key = operationKey(id);
  const notice = photoConversion
    ? 'Wait for the photos to finish preparing before editing a sent message.'
    : drafts.has(id) || draft.value || recoverableDraft(id)
      ? 'Clear or send your draft before editing a sent message.'
      : execution(current)?.busy !== false ||
          operations.has(key) ||
          stopRequested.has(key) ||
          marker(id)
        ? 'Wait for Hermes to finish before editing a sent message.'
        : !current.fresh
          ? 'Wait for the conversation to be verified before editing a sent message.'
          : '';
  if (notice) {
    notices.set(key, notice);
  } else {
    notices.delete(key);
    rememberDraft(id, {value, fence: editFence, sendOnly: true, images: []});
    showDraft(id);
    draft.focus({preventScroll: true});
  }
  controls();
});
removeReply.onclick = () => {
  const composition = drafts.get(current?.id);
  if (!composition?.reply || draft.readOnly) return;
  delete composition.reply;
  rememberDraft(current.id, composition);
  controls();
  draft.focus({preventScroll: true});
};
stop.onclick = () => void chatAction('stop');
function attachmentFence() {
  if (
    current &&
    !draft.readOnly &&
    !app.inert &&
    !settings.open &&
    !taskDialog.open &&
    workspace.hidden &&
    !backPending &&
    location.hash === chatHash + encodeURIComponent(current.id)
  )
    return composerFence(current);
}

function captureAttachmentContext() {
  return {
    view: current,
    fence: attachmentFence(),
    target: topics.get(current.id)?.historyTarget
  };
}

function ownsAttachmentContext({view, fence, target}) {
  return (
    view === current &&
    fence === attachmentFence() &&
    target === topics.get(view.id)?.historyTarget
  );
}

function cancelAttachmentWork() {
  pickerOwner = photoConversion = undefined;
  attachmentOptions.hidePopover();
}

function positionAttachmentOptions() {
  const {left} = addImage.getBoundingClientRect();
  const bottom = typedEntry.getBoundingClientRect().top - 4;
  const {
    offsetLeft = 0,
    offsetTop = 0,
    width = window.innerWidth
  } = window.visualViewport ?? {};
  attachmentOptions.style.setProperty(
    '--attach-left',
    `clamp(${offsetLeft + 8}px, ${left}px, ${offsetLeft + width - 8}px - 11rem)`
  );
  attachmentOptions.style.maxWidth = `${Math.max(0, width - 16)}px`;
  attachmentOptions.style.setProperty('--attach-top', `${bottom}px`);
  attachmentOptions.style.setProperty(
    '--attach-space',
    `${Math.max(0, bottom - offsetTop - 8)}px`
  );
}

function positionQueueOptions() {
  const {right} = send.getBoundingClientRect();
  const bottom = typedEntry.getBoundingClientRect().top - 4;
  const {
    offsetLeft = 0,
    offsetTop = 0,
    width = innerWidth
  } = window.visualViewport ?? {};
  const edge = Math.min(right, offsetLeft + width - 8);
  Object.assign(queueOptions.style, {
    left: `${edge}px`,
    top: `${bottom}px`,
    transform: 'translate(-100%, -100%)',
    maxWidth: `${Math.max(0, edge - offsetLeft - 8)}px`,
    maxHeight: `${Math.max(0, bottom - offsetTop - 8)}px`
  });
}

function repositionComposerOptions() {
  if (attachmentOptions.matches(':popover-open')) positionAttachmentOptions();
  if (queueOptions.matches(':popover-open')) positionQueueOptions();
}

window.addEventListener('resize', repositionComposerOptions);
window.addEventListener('scroll', repositionComposerOptions);
window.visualViewport?.addEventListener('resize', repositionComposerOptions);
window.visualViewport?.addEventListener('scroll', repositionComposerOptions);
new ResizeObserver(repositionComposerOptions).observe(typedEntry);
attachmentOptions.addEventListener('beforetoggle', event => {
  if (event.newState !== 'open') return;
  if (!attachmentFence() || photoConversion) event.preventDefault();
  else positionAttachmentOptions();
});
attachmentOptions.addEventListener('toggle', () => {
  addImage.setAttribute(
    'aria-expanded',
    String(attachmentOptions.matches(':popover-open'))
  );
});
addImage.onclick = () => {
  if (!attachmentOptions.matches(':popover-open'))
    addImage.focus({preventScroll: true});
};
for (const [button, input] of [
  [$('#pick-photos'), photoPicker],
  [$('#pick-files'), picker]
]) {
  button.onclick = () => {
    if (!attachmentFence() || photoConversion) return;
    pickerOwner = {...captureAttachmentContext(), input};
    attachmentOptions.hidePopover();
    addImage.focus({preventScroll: true});
    input.click();
  };
  input.oncancel = () => {
    if (pickerOwner?.input === input) pickerOwner = undefined;
  };
  input.onchange = () => {
    const picked = Array.from(input.files);
    input.value = '';
    const owner = pickerOwner;
    if (owner?.input !== input) return;
    pickerOwner = undefined;
    if (picked.length && !photoConversion && ownsAttachmentContext(owner))
      void stageAttachments(picked, input === photoPicker);
  };
}
draft.onpaste = event => {
  if (
    event.defaultPrevented ||
    !attachmentFence() ||
    photoConversion ||
    document.activeElement !== draft ||
    !event.clipboardData
  )
    return;
  const {files, types} = event.clipboardData;
  const images = Array.from(files).filter(file =>
    file.type.startsWith('image/')
  );
  if (!images.length) return;
  // Keep the browser's text insertion and undo behavior for mixed payloads.
  if (types.every(type => type === 'Files')) event.preventDefault();
  if (images.some(file => !IMAGE_TYPES.includes(file.type))) {
    notices.set(
      operationKey(current.id),
      'Paste a PNG, JPEG, GIF, or WebP image.'
    );
    controls();
    return;
  }
  void stageAttachments(images);
};

const needsPhotoFit = file =>
  file.size > IMAGE_BYTES && IMAGE_TYPES.includes(file.type);

async function stageAttachments(picked, photosOnly = false) {
  const {id} = current;
  const key = operationKey(id);
  const oldNotice = notices.get(key);
  const tooMany = () =>
    (drafts.get(id)?.images.length ?? 0) + picked.length > IMAGE_LIMIT;
  const limitNotice = `Choose up to ${IMAGE_LIMIT} attachments.`;
  let failure =
    photosOnly && picked.some(file => !IMAGE_TYPES.includes(file.type))
      ? 'Choose a PNG, JPEG, GIF, or WebP photo. Export it in one of those formats, or use Files to attach the original as a file.'
      : tooMany()
        ? limitNotice
        : picked.some(
              file =>
                !file.size ||
                (!IMAGE_TYPES.includes(file.type) && file.size > FILE_BYTES)
            )
          ? 'Choose nonempty attachments: up to 5 MiB per image or 16 MiB per file.'
          : '';
  if (!failure && picked.some(needsPhotoFit)) {
    const work = (photoConversion = captureAttachmentContext());
    controls();
    try {
      for (let i = 0; i < picked.length; i++) {
        if (!needsPhotoFit(picked[i])) continue;
        picked[i] = await fitPhoto(picked[i], IMAGE_BYTES);
        if (photoConversion !== work || !ownsAttachmentContext(work)) break;
      }
    } catch (error) {
      failure =
        error?.message || 'Could not fit this photo. Choose a smaller copy.';
    }
    if (photoConversion !== work) return;
    photoConversion = undefined;
    if (!ownsAttachmentContext(work)) {
      controls();
      return;
    }
    if (tooMany()) failure = limitNotice;
  }
  if (failure) notices.set(key, failure);
  else {
    // Use the live draft after fitting, so typing and removals stay intact.
    const composition = drafts.get(id) ?? {
      value: draft.value,
      fence: composerFence(current),
      images: []
    };
    for (const file of picked) composition.images.push({file, url: null});
    rememberDraft(id, composition);
    if (notices.get(key) === oldNotice) notices.delete(key);
    renderDraftImages();
  }
  controls();
}
draft.oninput = () => {
  if (voiceSession || choosingVoice) return;
  if (current) {
    delete current.restoreDraftView;
    const composition = drafts.get(current.id) ?? {
      fence: editingFence(current),
      images: []
    };
    composition.value = draft.value;
    rememberDraft(current.id, composition);
    rememberDraftView();
  }
  controls();
};
// History traversal and disabling the reused field can reset its selection.
draft.addEventListener('select', rememberDraftView);
draft.addEventListener('selectionchange', rememberDraftView);
draft.addEventListener('scroll', () => {
  const composition = drafts.get(current?.id);
  if (
    composition &&
    !voiceSession &&
    !choosingVoice &&
    !current.restoreDraftView &&
    location.hash === chatHash + encodeURIComponent(current.id)
  )
    composition.scrollTop = draft.scrollTop;
});
app.addEventListener(
  'pointerdown',
  event => {
    if (event.target !== draft) rememberDraftView();
    else if (current) delete current.restoreDraftView;
  },
  true
);
// Focused transcript content already pages natively. Handle only the unfocused Chat route.
window.addEventListener('keydown', event => {
  const {key} = event;
  if (
    (key !== 'PageUp' && key !== 'PageDown') ||
    !current ||
    compact.matches ||
    app.inert ||
    event.target !== document.body ||
    !workspace.hidden ||
    !isUnmodifiedKey(event) ||
    document.querySelector(':popover-open, dialog[open]')
  )
    return;
  const height = feed.clientHeight;
  if (!height || feed.scrollHeight <= height) return;
  event.preventDefault();
  feed.scrollTop += key === 'PageUp' ? -height : height;
});

// Let local controls and document-level dismissal handlers process Escape first.
window.addEventListener('keydown', event => {
  if (
    !current ||
    compact.matches ||
    app.inert ||
    !isPlainEscape(event) ||
    document.querySelector(':popover-open, dialog[open]')
  )
    return;
  const row = topicButtons.get(current.id);
  if (!row) return;
  event.preventDefault();
  if (row.parentElement.hidden) setTopicFilter(false, false);
  setTopicSwitch(true);
  row.focus();
});
draft.onkeydown = event => {
  if (event.key === 'Tab' || event.key === 'Escape') rememberDraftView();
  // Onscreen Return can arrive without a physical key code. Leave it native.
  if (!physicalSubmit(event)) return;
  event.preventDefault();
  if (event.repeat) return;
  if (event.ctrlKey || event.metaKey) void chatAction('queue');
  else if (!send.disabled) $('#composer').requestSubmit();
};
review.onclick = () => {
  if (review.hidden) return;
  const composition = drafts.get(current.id);
  composition.fence = current.snapshot.fence;
  delete composition.omitted;
  rememberDraft(current.id, composition);
  notices.delete(operationKey(current.id));
  controls();
  draft.focus();
};
$('#resume-sending').onclick = () => {
  if (!current || $('#resume-sending').hidden) return;
  const delivery = marker(current.id);
  if (!delivery) return;
  delivery.reviewing = current;
  delete delivery.checkFailed;
  delete delivery.copyNotice;
  delivery.reviewed = false;
  refreshCurrent();
};
copyDelivery?.addEventListener('click', async () => {
  if (!current || copyDelivery.hidden) return;
  const view = current;
  const delivery = marker(view.id);
  if (!delivery?.reviewed || !delivery.composition.value) return;
  let notice;
  try {
    await navigator.clipboard.writeText(delivery.composition.value);
    notice = 'Copied. Check the conversation before sending this text again.';
  } catch {
    notice = 'Could not copy the message text.';
  }
  if (current === view && marker(view.id) === delivery) {
    delivery.copyNotice = notice;
    controls();
  }
});
$('#dismiss-delivery').onclick = () => {
  if (!current || $('#dismiss-delivery').hidden) return;
  const delivery = marker(current.id);
  if (!delivery?.reviewed) return;
  removeDelivery(delivery);
  renderTopicMessages(current, false);
  refreshCurrent();
  controls();
  draft.focus({preventScroll: true});
};
dismissSteer.onclick = () => {
  if (dismissSteer.hidden || !current) return;
  const recovery = recoverableDraft(current.id);
  if (!recovery?.steer || recovery.state !== 'unconfirmed') return;
  const moveFocus =
    !compact.matches &&
    !draft.disabled &&
    document.activeElement === dismissSteer;
  removeDelivery(recovery);
  controls();
  if (moveFocus) draft.focus({preventScroll: true});
};
recoverDraft.onclick = () => {
  if (recoverDraft.hidden || recoverDraft.disabled) return;
  const recovery = recoverableDraft(current.id);
  if (recovery.textUnavailable) removeDelivery(recovery);
  else {
    if (recovery.state === 'unconfirmed')
      notices.set(
        operationKey(current.id),
        'Steering wasn’t confirmed. Check the conversation before using the guidance again.'
      );
    restoreSubmittedDraft(recovery);
    saveTabDrafts();
  }
  controls();
  draft.focus({preventScroll: true});
};

const topicsPreference = 'channels.topics-collapsed';
let topicsCollapsed = false;
function renderTopicsSidebar() {
  const collapsed = topicsCollapsed && !switchingTopic;
  topicsToggle.ariaExpanded = String(!collapsed);
  topicsToggle.title = collapsed ? 'Show Topics' : 'Hide Topics';
  topicsToggle.ariaLabel = topicsToggle.title;
}
try {
  topicsCollapsed = localStorage.getItem(topicsPreference) === 'true';
} catch {}
renderTopicsSidebar();
topicsToggle.onclick = () => {
  topicsToggle.focus({preventScroll: true});
  topicsCollapsed = topicsToggle.ariaExpanded === 'true';
  if (topicsCollapsed) {
    closeTopicEntry();
    setTopicFilter(false, false);
  }
  renderTopicsSidebar();
  try {
    localStorage.setItem(topicsPreference, String(topicsCollapsed));
  } catch {}
};

function placeActions() {
  syncChatBack();
  const narrow = compact.matches;
  $('#keyboard-help').hidden = narrow;
  if (narrow) {
    draft.removeAttribute('aria-keyshortcuts');
    if (switchingTopic) {
      setTopicSwitch(false);
      draft.focus({preventScroll: true});
    }
  } else {
    draft.setAttribute('aria-keyshortcuts', 'Escape');
  }
  const focused = document.activeElement,
    wasOpen = menu.matches(':popover-open');
  menu.hidePopover();
  const jumpLatest = $('#jump-latest');
  topicsToggle.hidden = narrow;
  if (narrow) {
    $('#topic-header').append(title, jumpLatest, search, overflow, replyComet);
    $('.topic-action-list').append(files);
    if (focused === files) overflow.focus({preventScroll: true});
    if (
      focused === topicsToggle ||
      (focused?.id === 'dismiss' && files.ariaExpanded === 'true')
    ) {
      topicsBack.focus({preventScroll: true});
    }
  } else {
    $('.chat-head > div').append(title);
    $('.chat-head').append(jumpLatest, search, files, overflow, replyComet);
    if (focused === topicsBack || focused === files) {
      (files.disabled ? $('#feed') : files).focus({preventScroll: true});
    }
  }
  if (wasOpen || focused === overflow) overflow.focus({preventScroll: true});
  if (focused === search) search.focus({preventScroll: true});
  if (focused === jumpLatest) jumpLatest.focus({preventScroll: true});
  placeTopicEntry();
  if (!topicForm.hidden) controls();
}
compact.addEventListener('change', placeActions);
placeActions();
function positionTopicActions() {
  const {bottom, right} = overflow.getBoundingClientRect();
  menu.style.setProperty('--actions-top', `${bottom + 4}px`);
  menu.style.setProperty(
    '--actions-right',
    `${Math.max(8, document.documentElement.clientWidth - right)}px`
  );
}
window.addEventListener('resize', () => {
  if (menu.matches(':popover-open')) positionTopicActions();
});
overflow.onclick = event => {
  event.preventDefault();
  if (!current) return;
  if (menu.matches(':popover-open')) {
    menu.hidePopover();
    return;
  }
  controls();
  positionTopicActions();
  overflow.focus({preventScroll: true});
  menu.showPopover({source: overflow});
  menu
    .querySelector('button:enabled:not([hidden])')
    ?.focus({preventScroll: true});
};
menu.addEventListener('toggle', () => {
  const open = menu.matches(':popover-open');
  overflow.setAttribute('aria-expanded', String(open));
});
search.onclick = () => {
  stopVoice();
  openWorkspace('search', current.topic.name, search);
  controls();
};
files.onclick = () => {
  stopVoice();
  const trigger = menu.matches(':popover-open') ? overflow : files;
  menu.hidePopover();
  openWorkspace('files', current.topic.name, trigger);
  controls();
};
new MutationObserver(controls).observe(workspace, {
  attributes: true,
  attributeFilter: ['hidden']
});
const jobsPanel = $('#scheduled-jobs'),
  jobsList = $('#scheduled-jobs-list'),
  jobsStatus = $('#scheduled-jobs-status');
let jobsLoad, jobsSnapshot;
function resetScheduledJobs() {
  jobsPanel.open = false;
  jobsLoad?.abort();
  jobsSnapshot = undefined;
  jobsList.replaceChildren();
  text(jobsStatus, 'Loading scheduled jobs…');
}
jobsPanel.ontoggle = async () => {
  jobsLoad?.abort();
  if (!jobsPanel.open) return;
  const owner = (jobsLoad = new AbortController());
  try {
    const response = await incidentFetch(
      'scheduled-jobs',
      '/api/scheduled-jobs',
      {
        cache: 'no-store',
        signal: AbortSignal.any([owner.signal, AbortSignal.timeout(12000)])
      }
    );
    if (!response.ok) throw new Error();
    const jobs = await response.json();
    if (owner.signal.aborted || !jobsPanel.open) return;
    const next = job => (job.nextRun ? Date.parse(job.nextRun) : Infinity);
    jobs.sort(
      (a, b) =>
        (b.status === 'Enabled') - (a.status === 'Enabled') ||
        next(a) - next(b) ||
        a.name.localeCompare(b.name)
    );
    const snapshot = JSON.stringify(jobs);
    if (snapshot === jobsSnapshot) return;
    jobsSnapshot = snapshot;
    const rows = document.createDocumentFragment();
    const date = new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short'
    });
    for (const job of jobs) {
      const row = document.createElement('li');
      const name = document.createElement('strong');
      text(name, job.name);
      row.append(name);
      for (const line of [
        `${job.status} · ${job.schedule}`,
        job.nextRun
          ? `Next: ${date.format(new Date(job.nextRun))}`
          : 'No next run scheduled',
        `Delivers to: ${job.destinations.join(', ')}`
      ]) {
        const detail = document.createElement('p');
        text(detail, line);
        row.append(detail);
      }
      rows.append(row);
    }
    jobsList.replaceChildren(rows);
    text(
      jobsStatus,
      jobs.length
        ? `${jobs.length} ${jobs.length === 1 ? 'job' : 'jobs'}`
        : 'No scheduled jobs.'
    );
  } catch {
    if (owner.signal.aborted || !jobsPanel.open) return;
    jobsSnapshot = undefined;
    jobsList.replaceChildren();
    text(
      jobsStatus,
      'Could not load jobs. Close and reopen this list to retry.'
    );
  }
};

const appModelNote = appModel.status.firstElementChild;
function paintAppModelStatus(options) {
  appModelNote.classList.toggle('sr', !options);
  text(
    appModelNote,
    options?.families.length
      ? ''
      : options
        ? 'No supported families available. Check provider sign-in in Hermes.'
        : 'Checking signed-in providers…'
  );
}
function applyAppModelRefresh() {
  const view = appModelView;
  if (!settings.open || !view?.refresh || view.edited) return;
  if (
    appModel.field.matches(':popover-open') ||
    document.activeElement === appModel.effort
  )
    return;
  const options = view.refresh;
  view.refresh = null;
  appModel.options = options;
  view.saved = options.app_default;
  renderModel(appModel, JSON.stringify(view.saved));
  paintAppModelStatus(options);
  controls();
}
async function loadAppModelOptions(view) {
  view.saved = appModel.options?.app_default;
  if (!view.saved) {
    appModel.field.replaceChildren();
    text($('#app-family-current'), '');
    appModel.effort.replaceChildren();
  } else if (readModel(appModel) !== JSON.stringify(view.saved)) {
    renderModel(appModel, JSON.stringify(view.saved));
  }
  paintAppModelStatus(appModel.options);
  const reveal = !view.saved
    ? setTimeout(() => {
        if (view === appModelView && settings.open)
          appModelNote.classList.remove('sr');
      }, loadingGraceMs)
    : undefined;
  const owner = connection;
  try {
    const options = await owner?.client?.modelOptions();
    if (view !== appModelView || !settings.open) return;
    if (!options || owner !== connection) throw new Error();
    if (view.edited) return;
    if (JSON.stringify(options) === JSON.stringify(appModel.options)) {
      paintAppModelStatus(options);
      return;
    }
    view.refresh = options;
    applyAppModelRefresh();
  } catch {
    if (view !== appModelView || !settings.open) return;
    appModelNote.classList.remove('sr');
    text(
      appModelNote,
      'Couldn’t check signed-in providers. Reopen settings to try again.'
    );
  } finally {
    clearTimeout(reveal);
  }
}
appModel.field.addEventListener('toggle', applyAppModelRefresh);
appModel.effort.addEventListener('blur', applyAppModelRefresh);
function saveAppModel(view) {
  if (view.saving) return view.saving;
  const choice = readModel(appModel);
  if (!view.saved || choice === JSON.stringify(view.saved)) return true;
  const [family, effort] = JSON.parse(choice);
  view.edited = true;
  if (phase !== 'ready') {
    showSettingsToast(
      'Reconnect to save the default. Your selection is still here.',
      false,
      $('#app-settings-toast')
    );
    return false;
  }
  const owner = connection;
  view.submittedEffort = effort;
  view.saving = (async () => {
    try {
      view.saved = await owner.client.appModelDefault({
        family,
        effort,
        previous: view.saved
      });
      view.changed = true;
      if (appModelView === view && appModel.options)
        appModel.options.app_default = view.saved;
      if (appModelView === view) dismissSettingsToast($('#app-settings-toast'));
      return true;
    } catch (error) {
      if (appModelView !== view) return false;
      if (error.reason === 'stale_topic' && connection === owner) {
        try {
          view.saved = await owner.client.appModelDefault();
          if (choice === JSON.stringify(view.saved)) return true;
        } catch {}
      }
      showSettingsToast(
        error.reason === 'stale_topic'
          ? 'The default changed elsewhere. Change your selection or go back to retry.'
          : 'Couldn’t save the default. Your selection is still here.',
        false,
        $('#app-settings-toast')
      );
      return false;
    } finally {
      view.saving = null;
      controls();
    }
  })();
  controls();
  return view.saving;
}
appModel.field.onchange = () => {
  renderEfforts(appModel);
  updateFamilySummary(appModel);
  void saveAppModel(appModelView);
};
appModel.effort.onmousedown = event => {
  if (appModelView?.saving) event.preventDefault();
};
appModel.effort.onkeydown = event => {
  if (appModelView?.saving && !['Tab', 'Escape'].includes(event.key))
    event.preventDefault();
};
appModel.effort.onchange = () => {
  if (appModelView?.saving)
    appModel.effort.value = appModelView.submittedEffort;
  else void saveAppModel(appModelView);
};
async function backFromAppSettings() {
  const view = appModelView;
  if (
    view &&
    (await saveAppModel(view)) &&
    appModelView === view &&
    settings.open
  )
    settings.close();
}
settings.addEventListener('cancel', event => {
  event.preventDefault();
  void backFromAppSettings();
});
settings.addEventListener('close', () => {
  if (settings.open) return;
  jobsPanel.open = false;
  diagnosticsSettings.close();
  appModel.field.hidePopover();
  if (appModelView?.changed) showSettingsToast('Changes saved.', true);
  appModelView = null;
  if (current?.topic.unread) refreshCurrent();
  else controls();
});

$('#app-gear').onclick = () => {
  if (settings.open) return;
  closeTopicEntry();
  stopVoice();
  dismissSettingsToast($('#settings-toast'));
  dismissSettingsToast($('#app-settings-toast'));
  const view = (appModelView = {});
  text(appModelNote, '');
  settings.showModal();
  void loadAppModelOptions(view);
  controls();
  void loadPushSettings();
};
$('#app-back').onclick = backFromAppSettings;
if (navigator.onLine) void connect();
else controls();
