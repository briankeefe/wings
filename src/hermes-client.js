import {recentTopicMessages, topicCacheRows} from './topic-cache.js';
import {attempt, incidentFetch, incidentId, reportDrop, reportIncident} from './incident-client.js';

const PROTOCOL = 'hermes-gateway-v1';
const TIMEOUT = 30_000;
const ADMISSION_ID = /^[a-f0-9]{32}$/;
const LOCAL_SESSION = /^local-[a-f0-9]{64}$/;
const NATIVE_TOPIC = /^topic-[a-f0-9]{32}$/;
const EMPTY_TARGET = /^empty-[a-f0-9]{32}$/;
const listedId = id => LOCAL_SESSION.test(id) || NATIVE_TOPIC.test(id);
const byName = new Intl.Collator('en', {numeric: true, sensitivity: 'base'});
const IMAGE = /^([A-Za-z0-9][A-Za-z0-9_.-]{0,160}\.(png|jpe?g|gif|webp))$/;
const VIDEO = /^([A-Za-z0-9][A-Za-z0-9_.-]{0,160}\.(mp4|webm))$/;
const TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  mp4: 'video/mp4',
  webm: 'video/webm'
};
export const IMAGE_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp'
];
export const IMAGE_LIMIT = 3;
export const IMAGE_BYTES = 5 * 1024 * 1024;
export const FILE_BYTES = 16 * 1024 * 1024;
const RELEVANT = new Set([
  'clarify.request',
  'clarify.settled',
  'message.start',
  'message.delta',
  'message.interim',
  'message.complete',
  'session.info',
  'session.title',
  'session.updated',
  'session.replay_gap',
  'tool.start',
  'tool.complete'
]);
function isClarification(prompt, generation) {
  return (
    prompt?.kind === 'clarify' &&
    Number.isSafeInteger(generation) &&
    present(prompt.prompt_id) &&
    prompt.execution_generation === generation &&
    present(prompt.question) &&
    Array.isArray(prompt.choices) &&
    prompt.choices.every(present)
  );
}
const rowId = id => Number.isSafeInteger(id) && id > 0;
const present = value => typeof value === 'string' && value.length > 0;
// Stock can persist expanded inputs. Only reuse ordinary plain text, never a
// command, wrapper, reference, or attachment placeholder.
const plainPrompt = value =>
  present(value) &&
  value.trim() === value &&
  !/^(?:\/|\[|>|Topic instructions:|Replying to an earlier assistant message:)|@|\r|\n--- Attached Context ---/i.test(
    value
  );
// Keep raw tool names only long enough to compare adjacent call identities.
const toolName = value => (present(value) ? value : 'tool');
const toolLabels = {
  web_search: ['Searching the web', 'Web search'],
  web_extract: ['Opening a web page', 'Open web page'],
  read_file: ['Reading a file', 'Read file'],
  search_files: ['Searching files', 'Search files'],
  write_file: ['Writing a file', 'Write file'],
  terminal: ['Running a command', 'Run command'],
  image_generate: ['Generating an image', 'Generate image'],
  video_generate: ['Generating a video', 'Generate video'],
  vision_analyze: ['Analyzing an image', 'Analyze image'],
  video_analyze: ['Analyzing a video', 'Analyze video'],
  browser_navigate: ['Opening a page in the browser', 'Open page in browser'],
  browser_click: ['Clicking in the browser', 'Click in browser'],
  browser_type: ['Typing in the browser', 'Type in browser'],
  patch: ['Editing a file', 'Edit file'],
  execute_code: ['Running code', 'Run code'],
  text_to_speech: ['Generating speech', 'Generate speech'],
  session_search: ['Searching past conversations', 'Search past conversations'],
  skill_view: ['Reading a skill', 'Read skill'],
  skills_list: ['Listing skills', 'List skills'],
  skill_manage: ['Updating a skill', 'Update skill'],
  delegate_task: ['Delegating a task', 'Delegate task'],
  cronjob_manage: ['Managing scheduled tasks', 'Manage scheduled tasks'],
  clarify: ['Asking for clarification', 'Ask for clarification'],
  memory: ['Managing memory', 'Manage memory'],
  todo_list: ['Updating the task list', 'Update task list'],
  tool_call: ['Using a tool', 'Use tool'],
  tool_search: ['Finding tools', 'Find tools'],
  tool_describe: ['Checking tool details', 'Check tool details']
};
export function labelsForTool(name) {
  if (Object.hasOwn(toolLabels, name)) return toolLabels[name];
  const words = /^[\w.-]{1,100}$/.test(name)
    ? name
        .replace(/^mcp[_.-]+/i, '')
        .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/[_.-]+/g, ' ')
        .trim()
        .toLowerCase()
    : '';
  if (words === 'tool' || words.length > 64 || !/[a-z]{2}/.test(words))
    return ['Using a tool', 'Use tool'];
  const title = words[0].toUpperCase() + words.slice(1);
  return [`Using ${title}`, title];
}
export function summarizeTools(calls) {
  const groups = [];
  let previous;
  for (const {name, state} of calls) {
    const unrecorded = state === 'unrecorded';
    if (previous === name && groups.at(-1).unrecorded === unrecorded)
      groups.at(-1).count++;
    else groups.push({label: labelsForTool(name)[1], count: 1, unrecorded});
    previous = name;
  }
  return groups;
}
function toolFailed(result) {
  if (typeof result === 'string') {
    try {
      result = JSON.parse(result);
    } catch {
      return false;
    }
  }
  return Boolean(
    result?.error ||
    result?.success === false ||
    result?.isError === true ||
    (Number.isInteger(result?.exit_code) && result.exit_code !== 0)
  );
}
function receiptTools(result) {
  const calls = new Map();
  if (
    result._messages_are_turn_suffix !== true ||
    !Array.isArray(result.messages)
  )
    return [];
  for (const row of result.messages) {
    if (row?.role === 'assistant' && Array.isArray(row.tool_calls)) {
      for (const call of row.tool_calls)
        if (present(call?.id)) {
          calls.set(call.id, {
            name: toolName(call.function?.name),
            state: 'unrecorded'
          });
        }
    } else if (row?.role === 'tool' && calls.has(row.tool_call_id)) {
      const call = calls.get(row.tool_call_id);
      // Hermes records an executed deferred tool's name here, not on its bridge call.
      if (present(row.name)) call.name = row.name;
      call.state = toolFailed(row.content) ? 'failed' : 'finished';
    }
  }
  return [...calls.values()];
}
function isCronNote(row) {
  const identities = row.display_metadata?.completion_note;
  if (
    row.display_kind !== 'internal_notification' ||
    !Array.isArray(identities)
  )
    return false;
  return identities.some(identity => {
    if (typeof identity !== 'string') return false;
    try {
      const parts = JSON.parse(identity);
      return Array.isArray(parts) && parts[0] === 'cron';
    } catch {
      return false;
    }
  });
}

const possibleCronCarrier = row =>
  row.role === 'user' &&
  !row.display_kind &&
  !row.display_metadata?.submission_id &&
  rowId(row.row_id);

function savedUserInputs(messages) {
  const seen = new Set();
  const recovery = new Set();
  const byUid = new Map();
  const merged = [];
  for (const row of messages) {
    if (
      row?.role !== 'user' ||
      row._db_persisted !== true ||
      !rowId(row.row_id)
    )
      continue;
    if (row.display_kind === 'auto_continue') recovery.add(row.row_id);
    const uid = row.message_uid;
    if (!ADMISSION_ID.test(uid ?? '')) continue;
    seen.add(row.row_id);
    const submission = row.display_metadata?.submission_id;
    const cron =
      isCronNote(row) &&
      ADMISSION_ID.test(row.display_metadata.completion_admission ?? '');
    const typed =
      !row.display_kind &&
      ADMISSION_ID.test(row.message_id ?? '') &&
      ADMISSION_ID.test(submission ?? '');
    if (cron || typed) byUid.set(uid, byUid.has(uid) ? null : row);
    if (
      possibleCronCarrier(row) &&
      !row.message_id &&
      !row.display_metadata?.completion_note &&
      Array.isArray(row._absorbed_message_uids) &&
      row._absorbed_message_uids.length
    ) {
      merged.push(row);
    }
  }
  const carriers = new Map();
  for (const row of merged) {
    // The stored merge witness selects every original, never its words.
    // Require all constituents to survive and account for the whole body;
    // Hermes can merge unstamped content, which has no UID to enumerate.
    const uids = [row.message_uid, ...row._absorbed_message_uids];
    if (new Set(uids).size !== uids.length) continue;
    const originals = uids.map(uid => byUid.get(uid));
    const typed = originals.at(-1);
    const cron = originals.slice(0, -1);
    if (
      !typed ||
      typed.display_kind ||
      typed.row_id === row.row_id ||
      !cron.every(original => original && isCronNote(original)) ||
      !originals.every(original => typeof original.content === 'string') ||
      originals.map(original => original.content).join('\n\n') !== row.content
    )
      continue;
    carriers.set(row.row_id, {
      cron: cron.map(original => original.row_id),
      typed: typed.row_id,
      submission: typed.display_metadata.submission_id
    });
  }
  return {
    seen,
    recovery,
    merged: new Set(merged.map(row => row.row_id)),
    carriers
  };
}

function cronTimestamp({timestamp}) {
  // Stock emits Unix seconds; keep values representable by Date.
  if (Number.isFinite(timestamp) && timestamp > 0 && timestamp <= 8.64e12)
    return timestamp;
}
function isInternalInput(row) {
  return (
    row.display_kind === 'internal_notification' ||
    row.display_kind === 'process_complete' ||
    row.display_kind === 'async_delegation_complete'
  );
}

// Stock represents completion notes as user rows, but they do not start turns.
const startsTurn = row =>
  row.row_kind === 'message' &&
  row.role === 'user' &&
  rowId(row.row_id) &&
  typeof row.text === 'string' &&
  !Array.isArray(row.display_metadata?.completion_note) &&
  !(
    row.display_kind === 'async_delegation_complete' &&
    present(row.display_metadata?.delegation_id)
  );

// Store only the display projection used below, not raw tool output or inputs.
function cacheRow(row) {
  if (row.row_kind !== 'message') return null;
  const {row_kind, role, row_id, display_kind, display_metadata, truncated} =
    row;
  if (
    (role !== 'user' && role !== 'assistant') ||
    !rowId(row_id) ||
    typeof row.text !== 'string'
  )
    return null;
  const {completion_note, completion_admission, delegation_id, submission_id} =
    display_metadata ?? {};
  const scheduled = isCronNote(row);
  return {
    row_kind,
    role,
    row_id,
    display_kind,
    display_metadata: {
      completion_note: scheduled
        ? ['["cron"]']
        : Array.isArray(completion_note)
          ? []
          : undefined,
      completion_admission,
      delegation_id,
      submission_id
    },
    truncated,
    timestamp: scheduled ? cronTimestamp(row) : undefined,
    silent:
      role === 'assistant'
        ? (row.silent ?? row.text.trim() === '[SILENT]')
        : undefined,
    text:
      role === 'assistant'
        ? assistantText(row.text)
        : isInternalInput(row) && !scheduled
          ? ''
          : row.text,
    channel_images: row.channel_images,
    channel_file_names: row.channel_file_names
  };
}

function historyPreview(messages) {
  const preview = [];
  let count = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i];
    const {id, role, groups} = row;
    if (role === 'activity') {
      if (count === recentTopicMessages && preview.at(-1)?.role !== 'assistant')
        break;
      preview.push({id, role, live: false, groups});
      continue;
    }
    if (count === recentTopicMessages) break;
    if (role !== 'separator') count++;
    const {text, content, submissionId, truncated, timestamp} = row;
    preview.push({id, role, text, content, submissionId, truncated, timestamp});
  }
  return preview.reverse();
}

const assistantText = text =>
  text.replace(/^MEDIA:[^\r\n]*(?:\r?\n|$)/gm, '').trimEnd();

const previewDirectives = [
  'MEDIA:',
  '::preview',
  '@file:',
  '@image:',
  '[[as_document]]',
  '[[audio_as_voice]]',
  '[SILENT]'
];
const directive = new RegExp(
  previewDirectives
    .map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|'),
  'i'
);
const directivePrefixes = new Set(
  previewDirectives.flatMap(word =>
    Array.from({length: word.length - 1}, (_, i) =>
      word.slice(0, i + 1).toLowerCase()
    )
  )
);
const maxDirectivePrefix = Math.max(
  ...previewDirectives.map(word => word.length - 1)
);
function previewText(raw, complete = false) {
  // Hold a possible directive prefix at the wire boundary, not the whole line.
  const lines = raw.split('\n');
  const tail = lines.at(-1).toLowerCase();
  for (
    let length = complete ? 0 : Math.min(maxDirectivePrefix, tail.length);
    length > 0;
    length--
  ) {
    if (directivePrefixes.has(tail.slice(-length))) {
      lines[lines.length - 1] = lines.at(-1).slice(0, -length);
      break;
    }
  }
  return lines
    .map(line => line.split(directive, 1)[0])
    .join('\n')
    .trimEnd();
}
// getRandomValues also works on a named HTTP fixture origin. These are
// idempotency keys, not credentials; stock accepts uuid4().hex-shaped IDs.
export const requestId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), byte =>
    byte.toString(16).padStart(2, '0')
  ).join('');

async function uploadAttachments(
  link,
  attachments,
  submissionId,
  hasCaption,
  cancel
) {
  const images = [],
    files = [];
  for (const {file} of attachments) {
    const isImage = IMAGE_TYPES.includes(file.type);
    const response = await incidentFetch(
      isImage ? 'image-upload' : 'file-upload',
      isImage
        ? `/media/uploads/${submissionId}/${hasCaption ? 1 : 0}`
        : `/media/file-uploads/${submissionId}`,
      {
        method: 'POST',
        body: file,
        headers: isImage
          ? {'Content-Type': file.type}
          : {'X-Attachment-Name': encodeURIComponent(file.name)},
        mode: 'same-origin',
        credentials: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.any([
          link.abort.signal,
          ...(cancel ? [cancel] : []),
          AbortSignal.timeout(TIMEOUT)
        ])
      }
    );
    if (!response.ok) {
      const error = new Error(`Attachment upload failed (${response.status}).`);
      error.imageNotice =
        response.status === 401 || response.status === 403
          ? 'Sign in to upload attachments. Your draft is intact.'
          : 'Attachment upload failed. Your draft is intact. Try again or remove the attachment.';
      throw error;
    }
    const {upload} = await response.json();
    if (typeof upload !== 'string' || upload.length > 4161)
      throw new Error('Invalid attachment receipt.');
    (isImage ? images : files).push(upload);
  }
  return {...(images.length && {images}), ...(files.length && {files})};
}

export function generatedFilesFromTurn(result, profile) {
  if (
    result._messages_are_turn_suffix !== true ||
    !Array.isArray(result.messages)
  )
    return [];
  const imageRefs = new Set();
  if (typeof result.final_response === 'string') {
    for (const match of result.final_response.matchAll(
      /^MEDIA:[ \t]*([^\r\n]+)/gm
    )) {
      imageRefs.add(match[1].trimEnd());
    }
  }
  const root = `${profile.replace(/\/$/, '')}/cache/generated/`;
  const calls = new Map();
  const files = new Map();
  for (const message of result.messages) {
    if (message?.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        const name = call?.function?.name;
        if (
          present(call?.id) &&
          (name === 'image_generate' || name === 'video_generate')
        ) {
          calls.set(call.id, name);
        }
      }
    }
    if (
      message?.role !== 'tool' ||
      !calls.has(message.tool_call_id) ||
      calls.get(message.tool_call_id) !== message.name ||
      typeof message.content !== 'string' ||
      message.content.length > 65_536
    )
      continue;
    calls.delete(message.tool_call_id);
    const image = message.name === 'image_generate';
    let output;
    try {
      output = JSON.parse(message.content);
    } catch {
      continue;
    }
    const path = output?.[image ? 'image' : 'video'];
    const kind = image ? 'images' : 'videos';
    const prefix = `${root}${kind}/`;
    if (
      output?.success !== true ||
      typeof path !== 'string' ||
      !path.startsWith(prefix) ||
      (image && !imageRefs.has(path))
    )
      continue;
    const basename = path.slice(prefix.length);
    const match = (image ? IMAGE : VIDEO).exec(basename);
    if (!match || match[0] !== basename) continue;
    const url = `/media/${kind}/${basename}`;
    if (!files.has(url))
      files.set(url, {url, name: basename, type: TYPES[match[2]]});
  }
  return [...files.values()];
}

function delegationRequest(id) {
  if (id === undefined) return true;
  if (typeof id !== 'string' || !id.startsWith('[')) return false;
  try {
    const key = JSON.parse(id);
    return (
      Array.isArray(key) &&
      key.length === 3 &&
      key[0] === 'async_delegation' &&
      present(key[1]) &&
      typeof key[2] === 'string'
    );
  } catch {
    return false;
  }
}

function remember(topic, admissionId, submissionId, user, reply) {
  if (typeof admissionId !== 'string' || !ADMISSION_ID.test(admissionId))
    return;
  let entry = topic.admissions.get(admissionId);
  if (!entry) topic.admissions.set(admissionId, (entry = {}));
  // Stock pending input_id is the request identity, not necessarily a human submission.
  if (typeof submissionId === 'string' && ADMISSION_ID.test(submissionId))
    entry.submissionId ??= submissionId;
  if (rowId(user)) entry.user ??= user;
  if (rowId(reply)) entry.reply ??= reply;
  return entry;
}

export class HermesClient {
  #link;
  #profile;
  #topics = new Map();
  #onChange;
  #onReply;
  #onDisconnect;
  #diagnosticView;

  constructor({onChange, onReply, onDisconnect, diagnosticView}) {
    this.#onChange = onChange;
    this.#onReply = onReply;
    this.#onDisconnect = onDisconnect;
    this.#diagnosticView = diagnosticView;
  }

  get profile() {
    return this.#profile;
  }

  #mounted(id, fence) {
    const topic = this.#topics.get(fence);
    if (
      topic?.root === id &&
      topic.mount &&
      topic.mount.link === this.#link &&
      !topic.mount.events
    )
      return topic;
  }

  execution(id, fence) {
    const topic = this.#mounted(id, fence);
    if (!topic) return;
    const running =
      topic.running &&
      !(topic.reply?.closed && topic.reply.generation === topic.generation);
    return {
      busy: topic.busy,
      running,
      runningGeneration: running ? topic.generation : null,
      clarification: running ? topic.clarification : undefined,
      pending: topic.pending,
      subscription: topic.mount.subscription
    };
  }

  liveTurn(id, fence) {
    const topic = this.#mounted(id, fence);
    const reply = topic?.reply;
    if (
      !reply ||
      reply.authority !== topic.authority ||
      reply.generation !== topic.generation
    )
      return;
    const admission = topic.admissions.get(reply.admission);
    return {
      id: reply.id,
      admission: reply.admission,
      submissionId: admission?.submissionId,
      user: admission?.user,
      final: admission?.reply,
      closed: reply.closed,
      parts: reply.muted ? [] : reply.parts.map(part => previewText(part)),
      sealedParts: reply.sealedParts ?? 0,
      completedText: reply.muted ? '' : reply.completedText,
      failed: reply.failed,
      calls: reply.muted ? [] : [...topic.tools.values()]
    };
  }

  async deliveryReceipt(id, fence, submissionId, admissionId, origin, signal) {
    const link = await this.#connected();
    const {target} = await this.#binding(link, id, signal);
    if (target !== fence) return;
    const topic = this.#mounted(id, fence);
    let key = admissionId;
    if (!key && topic)
      for (const [admission, entry] of topic.admissions)
        if (entry.submissionId === submissionId) {
          key = admission;
          break;
        }
    if (!key) {
      if (!origin || !link.deliveryOrigin || origin === link.deliveryOrigin)
        return;
      const result = await this.#call(
        link,
        'topic.delivery-check',
        {session_id: id, target: fence, submission_id: submissionId, origin},
        signal
      );
      if (result?.not_submitted === true) return {notSubmitted: true};
      return;
    }
    if (!ADMISSION_ID.test(key)) return;
    try {
      const receipt = await this.#call(
        link,
        'prompt.receipt',
        {
          session_id: fence,
          admission_id: key,
          include_result: true
        },
        signal
      );
      if (
        receipt.admission_id === key &&
        receipt.ref?.session_id === fence &&
        receipt.ref?.profile_id === this.#profile
      )
        return receipt;
    } catch (error) {
      if (!['not_found', 'permission_denied'].includes(error.reason))
        throw error;
    }
  }

  async connect() {
    if (this.#link) return this.#link.connected;
    const link = {
      abort: new AbortController(),
      calls: new Map(),
      changes: new Set(),
      trace: incidentId(),
      id: 0
    };
    this.#link = link;
    const finish = attempt('connect');
    link.closed = attempt('socket');
    link.connected = this.#connect(link).then(() => finish('ok'), error => {
      finish(link.deliberate ? 'cancelled' :
        link.timedOut || error.name === 'TimeoutError' ? 'timeout' : 'failed');
      this.#drop(link, error);
      throw error;
    });
    return link.connected;
  }

  async #ticket(signal, trace) {
    const response = await incidentFetch('ticket', '/api/auth/ws-ticket', {
      method: 'POST',
      mode: 'same-origin',
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      signal
    }, trace);
    if (!response.ok)
      throw new Error(`Hermes ticket request failed (${response.status}).`);
    const {ticket} = await response.json();
    if (typeof ticket !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(ticket)) {
      throw new Error('Hermes did not return a WebSocket ticket.');
    }
    return ticket;
  }

  async #connect(link) {
    const signal = AbortSignal.any([
      link.abort.signal,
      AbortSignal.timeout(TIMEOUT)
    ]);
    const ticket = await this.#ticket(signal, link.trace).catch(() => {
      link.timedOut = signal.reason?.name === 'TimeoutError';
      throw Object.assign(new Error('Could not verify sign-in.'), {
        reason: 'ticket_failed'
      });
    });
    signal.throwIfAborted();
    const url = new URL('/api/ws?native_dial=browser', window.location.origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = (link.socket = new WebSocket(url, [
      PROTOCOL,
      `hermes-gateway-ticket.${ticket}`
    ]));
    socket.addEventListener('message', event =>
      this.#receive(link, event.data)
    );
    socket.addEventListener('close', event => {
      const unexpected = ![1000, 1001, 1008, 4401, 4403].includes(event.code);
      this.#drop(link, new Error('Hermes disconnected.'), false, unexpected ? event.code : undefined);
    });
    await new Promise((resolve, reject) => {
      const abort = () => {
        if (signal.reason?.name === 'TimeoutError')
          reportIncident('socket-timeout', 'socket', link.trace);
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, {once: true});
      socket.addEventListener(
        'open',
        () => {
          signal.removeEventListener('abort', abort);
          resolve();
        },
        {once: true}
      );
    });
    if (socket.protocol !== PROTOCOL) {
      reportIncident('socket-disconnected', 'socket', link.trace);
      throw new Error('Hermes did not negotiate the gateway protocol.');
    }
    const {profile_id: profile, wings_delivery_origin: deliveryOrigin} =
      await this.#call(link, 'runtime.describe');
    if (typeof profile !== 'string' || !profile.startsWith('/'))
      throw new Error('Unexpected Hermes profile.');
    if (this.#profile && this.#profile !== profile)
      throw Object.assign(new Error('Hermes profile changed.'), {
        reason: 'profile_changed'
      });
    this.#profile = profile;
    if (typeof deliveryOrigin === 'string' && ADMISSION_ID.test(deliveryOrigin))
      link.deliveryOrigin = deliveryOrigin;
    link.ready = true;
    // The UI reloads previous views on this fresh socket; each view reattaches on demand.
    for (const [id, topic] of this.#topics)
      if (topic.epoch) this.#change(link, id);
  }

  #drop(link, error, deliberate = false, code) {
    if (this.#link !== link) return;
    if (link.ready && code !== undefined) link.closed('disconnected');
    this.#link = undefined;
    link.deliberate = deliberate;
    link.abort.abort(error);
    if (code !== undefined) reportDrop(link.trace, code, link.calls);
    for (const call of link.calls.values()) {
      call.cleanup(deliberate ? 'cancelled' : 'disconnected');
      call.reject(error);
    }
    link.calls.clear();
    for (const {timing} of link.diagnosticSends?.values() ?? [])
      timing.renderView = undefined;
    for (const topic of this.#topics.values())
      if (topic.mount?.link === link) topic.mount = undefined;
    link.socket?.close();
    if (link.ready && !deliberate) this.#onDisconnect?.(error);
  }

  disconnect() {
    if (this.#link)
      this.#drop(this.#link, new Error('Hermes client disconnected.'), true);
  }

  close() {
    this.disconnect();
    this.#topics.clear();
    this.#profile = undefined;
  }

  async #connected() {
    const link = this.#link;
    if (!link) throw new Error('Connect to Hermes first.');
    await link.connected;
    return link;
  }

  #call(link, method, params = {}, signal, diagnostic, onDispatch) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.#link !== link || link.socket?.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Hermes disconnected.'));
    }
    const id = incidentId() ?? String(++link.id);
    return new Promise((resolve, reject) => {
      // An optional Inbox read owns only its read slot. It must not time out
      // the authenticated socket or cause a second read behind the first.
      const finish = attempt('rpc');
      const timeout =
        method === 'topic.previews'
          ? undefined
          : setTimeout(() => {
              reportIncident('rpc-timeout', method, id);
              if (!link.ready) link.timedOut = true;
              cleanup('timeout');
              const error = new Error(`Hermes ${method} timed out.`);
              reject(error);
              this.#drop(link, error);
            }, TIMEOUT);
      const cleanup = outcome => {
        finish(outcome);
        clearTimeout(timeout);
        signal?.removeEventListener('abort', abort);
        link.calls.delete(id);
      };
      const abort = () => {
        if (signal.reason?.name === 'TimeoutError')
          reportIncident('rpc-timeout', method, id);
        cleanup(signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled');
        reject(signal.reason);
      };
      signal?.addEventListener('abort', abort, {once: true});
      link.calls.set(id, {resolve, reject, cleanup, method});
      try {
        link.socket.send(JSON.stringify({jsonrpc: '2.0', id, method, params}));
        onDispatch?.();
        if (diagnostic) {
          diagnostic.timing.mark('dispatch');
          (link.diagnosticTopics ??= new WeakSet()).add(diagnostic.topic);
          link.diagnosticCalls ??= new Map();
          link.diagnosticSends ??= new Map();
          // The UI can stop awaiting an RPC once exact delivery is proved.
          // Observe a late response by its RPC ID without keeping the call alive.
          for (const [map, key] of [
            [link.diagnosticCalls, id],
            [link.diagnosticSends, params.submission_id]
          ]) {
            if (map.size === 100) map.delete(map.keys().next().value);
            map.set(key, diagnostic);
          }
        }
      } catch (error) {
        cleanup('failed');
        reject(error);
      }
    });
  }

  #receive(link, data) {
    if (this.#link !== link || typeof data !== 'string') return;
    let frame;
    try {
      frame = JSON.parse(data);
    } catch {
      return;
    }
    if (frame?.jsonrpc !== '2.0') return;
    if (
      frame.method === 'topic.changed' &&
      listedId(frame.params?.session_id)
    ) {
      const {
        session_id: id,
        read_ack: readAck,
        history_target: target,
        deleted
      } = frame.params;
      const {media_session: session, media_admissions: admissions} =
        frame.params;
      if (session !== undefined) {
        const topic = this.#topics.get(session);
        if (
          topic?.root === id &&
          topic.mount?.link === link &&
          Array.isArray(admissions) &&
          admissions.some(
            admission => topic.admissions.get(admission)?.proof === undefined
          )
        )
          this.#change(link, id);
        return;
      }
      if (
        deleted === true ||
        LOCAL_SESSION.test(target) ||
        EMPTY_TARGET.test(target)
      ) {
        if (deleted === true)
          for (const [sid, topic] of this.#topics)
            if (topic.root === id) this.#topics.delete(sid);
        this.#onChange?.(id, false, target, deleted === true);
      } else if (readAck === true) this.#onChange?.(id, true);
      else this.#change(link, id);
      return;
    }
    if (frame.method === 'event') {
      const event = frame.params;
      if (!RELEVANT.has(event?.type)) return;
      for (const [id, topic] of this.#topics) {
        const mount = topic.mount;
        if (mount?.link !== link || event.session_id !== topic.target) continue;
        if (mount.events) mount.events.push(event);
        else {
          const change = this.#observe(topic, event);
          if (link.diagnosticTopics?.has(topic)) {
            if (topic.mount !== mount) {
              // A replay gap cannot establish when the first text arrived.
              link.diagnosticTopics.delete(topic);
              for (const diagnostic of link.diagnosticSends.values())
                if (diagnostic.topic === topic) {
                  diagnostic.gap = true;
                  diagnostic.timing.renderView = undefined;
                }
            } else this.#diagnoseEvent(link, topic, event, change);
          }
          if (change === 'reply') this.#onReply?.(topic.root);
          else if (change) this.#change(link, id);
        }
      }
      return;
    }
    if (frame.method !== undefined) return;
    const diagnostic = link.diagnosticCalls?.get(frame.id);
    if (diagnostic) {
      link.diagnosticCalls.delete(frame.id);
      const {topic, timing} = diagnostic;
      const receipt = frame.result;
      if (frame.error) {
        timing.mark('response');
        timing.finish('submit-error');
      } else if (
        ADMISSION_ID.test(receipt?.admission_id ?? '') &&
        receipt.ref?.session_id === topic.target &&
        receipt.ref?.profile_id === this.#profile
      ) {
        timing.mark('response');
        if (topic.reply?.admission === receipt.admission_id)
          this.#attributeReply(topic.reply, diagnostic);
      }
    }
    const call = link.calls.get(frame.id);
    if (!call) return;
    call.cleanup(frame.error ? 'failed' : 'ok');
    if (frame.error) {
      if (frame.error.code === -32603)
        reportIncident('rpc-failed', call.method, frame.id);
      const error = new Error(frame.error.message || 'Hermes RPC failed.');
      error.code = frame.error.code;
      error.reason = frame.error.data?.reason;
      error.notSubmitted = [
        'stale_topic',
        'topic_not_listed',
        'proxy_retiring',
        'topic_busy',
        'invalid_images'
      ].includes(error.reason);
      call.reject(error);
    } else call.resolve(frame.result);
  }

  #attributeReply(reply, {timing, gap}) {
    if (gap || !reply.diagnostic) return;
    const {first, view, outcome} = reply.diagnostic;
    if (first !== undefined && !timing.observed) {
      timing.observed = true;
      timing.renderView = view;
      timing.mark('first', first);
    }
    if (outcome) timing.finish(outcome);
  }

  #diagnoseEvent(link, topic, event, change) {
    const reply = topic.reply;
    if (!reply) return;
    const terminal = change === true && event.type === 'message.complete';
    if (change === 'reply' || terminal) {
      const sample = (reply.diagnostic ??= {});
      if (
        sample.first === undefined &&
        !reply.muted &&
        !reply.stopped &&
        (terminal
          ? event.payload?.status === 'complete' && reply.completedText
          : previewText(reply.parts[event.payload.segment]))
      ) {
        sample.first = performance.now();
        sample.view = this.#diagnosticView?.(topic.root);
      }
      if (terminal)
        sample.outcome =
          event.payload?.status === 'interrupted'
            ? 'interrupted'
            : event.payload?.status === 'error'
              ? 'reply-error'
              : sample.first !== undefined
                ? 'replied'
                : 'no-output';
    } else if (event.type !== 'session.info') return;
    const id = topic.admissions.get(reply.admission)?.submissionId;
    const diagnostic = link.diagnosticSends.get(id);
    if (diagnostic?.topic === topic) this.#attributeReply(reply, diagnostic);
  }

  #change(link, id) {
    id = this.#topics.get(id)?.root ?? id;
    if (link.changes.has(id)) return;
    link.changes.add(id);
    queueMicrotask(() => {
      link.changes.delete(id);
      if (this.#link === link) this.#onChange?.(id);
    });
  }

  async listTopics() {
    const {topics} = await this.#call(await this.#connected(), 'topic.list');
    return topics
      .map(row => this.#topicSummary(row))
      .sort(
        (a, b) =>
          b.pinned - a.pinned ||
          b.activityAt - a.activityAt ||
          byName.compare(a.name, b.name) ||
          a.id.localeCompare(b.id)
      );
  }

  #topicSummary({
    session_id: id,
    title,
    pinned,
    name_source: nameSource,
    last_active_at: recent,
    activity_at: activityAt = recent,
    activity_event: activityEvent,
    unread,
    unread_count: unreadCount = 0,
    unread_events: unreadEvents = unread ? [unread] : [],
    unread_legacy: legacyUnread = unreadCount > unreadEvents.length ? unread : null,
    instructions = '',
    model_family: family = '',
    reasoning_effort: effort = '',
    emoji = '',
    history_target: historyTarget,
    running,
    background_running: backgroundRunning
  }) {
    if (!listedId(id)) throw new Error('Invalid topic bookmark.');
    return {
      id,
      name: title,
      pinned,
      nameSource,
      recent,
      activityAt,
      activityEvent,
      unread,
      unreadCount,
      unreadEvents: new Set(unreadEvents),
      legacyUnread,
      instructions,
      emoji,
      historyTarget,
      running: running === true,
      backgroundRunning: backgroundRunning === true,
      model: JSON.stringify([family, effort])
    };
  }

  async inboxPreviews(targets, signal) {
    const {previews} = await this.#call(
      await this.#connected(),
      'topic.previews',
      {targets},
      signal
    );
    const values = new Map();
    if (!Array.isArray(previews)) return values;
    for (const pair of previews) {
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const [id, text] = pair;
      if (text === null) values.set(id, 'Preview unavailable');
      else if (typeof text === 'string' && text.length <= 280)
        values.set(id, text);
    }
    return values;
  }

  async readTopic(id, event, signal) {
    await this.#call(
      await this.#connected(),
      'topic.read',
      {session_id: id, event},
      signal
    );
  }

  async createTopic(name) {
    return this.#topicSummary(
      await this.#call(await this.#connected(), 'topic.create', {
        title: name,
        request_id: requestId()
      })
    );
  }

  async #metadata(id, fence, operation, payload) {
    return this.#call(await this.#connected(), 'topic.metadata', {
      session_id: id,
      expected_target: fence,
      operation,
      payload
    });
  }

  renameTopic(id, name, fence) {
    return this.#metadata(id, fence, 'rename', {title: name});
  }
  pinTopic(id, pinned, fence) {
    return this.#metadata(id, fence, 'sidebar', {pinned});
  }
  setInstructions(id, text, previous, fence) {
    return this.#metadata(id, fence, 'instructions', {text, previous});
  }
  setTopicEmoji(id, emoji, previous, fence) {
    return this.#metadata(id, fence, 'emoji', {emoji, previous});
  }
  setModel(id, family, effort, previous, fence) {
    return this.#metadata(id, fence, 'model', {family, effort, previous});
  }

  async modelOptions() {
    return this.#call(await this.#connected(), 'topic.model-options');
  }

  async appModelDefault(payload) {
    const {app_default: preference} = await this.#call(
      await this.#connected(),
      'app.model-default',
      payload
    );
    return preference;
  }

  async freshTopic(id, fence) {
    return this.#call(await this.#connected(), 'topic.fresh', {
      session_id: id,
      expected_target: fence
    });
  }

  async deleteTopic(id, fence) {
    await this.#call(await this.#connected(), 'topic.delete', {
      session_id: id,
      expected_target: fence
    });
    for (const [sid, topic] of this.#topics)
      if (topic.root === id) this.#topics.delete(sid);
  }

  #mount(link, id, root, signal) {
    signal?.throwIfAborted();
    if (!LOCAL_SESSION.test(id)) throw new Error('Invalid execution binding.');
    let topic = this.#topics.get(id);
    if (!topic)
      this.#topics.set(
        id,
        (topic = {target: id, root, admissions: new Map(), tools: new Map()})
      );
    if (topic.root !== root)
      throw new Error('Unexpected topic for execution binding.');
    if (topic.mount?.link === link) {
      // An explicit operation can adopt an in-flight foreground mount.
      if (!signal) topic.mount.keep?.();
      return topic.mount.done;
    }
    const mount = {link, events: [], subscription: Symbol()};
    topic.mount = mount;
    const discard = () => {
      if (topic.mount === mount) topic.mount = undefined;
    };
    const pending = signal && new AbortController();
    if (pending) {
      const abandon = () => {
        discard();
        pending.abort(signal.reason);
      };
      signal.addEventListener('abort', abandon, {once: true});
      mount.keep = () => {
        signal.removeEventListener('abort', abandon);
        delete mount.keep;
      };
    }
    mount.done = this.#restore(link, id, topic, mount, pending?.signal)
      .catch(error => {
        discard();
        throw error;
      })
      .finally(() => mount.keep?.());
    return mount.done;
  }

  #replay(link, session_id, replay_epoch, last_sequence, signal) {
    return this.#call(
      link,
      'session.events.since',
      {session_id, replay_epoch, last_sequence},
      signal
    );
  }

  async #restore(link, id, topic, mount, signal) {
    const previous = topic.target;
    // The stock reconnect order lets resume catch up frames published after this replay.
    if (topic.epoch) {
      try {
        const replay = await this.#replay(
          link,
          previous,
          topic.epoch,
          topic.sequence,
          signal
        );
        signal?.throwIfAborted();
        if (!replay.snapshot_required) {
          for (const event of replay.events)
            if (event.session_id === previous) this.#observe(topic, event);
        } else {
          topic.tools.clear();
          if (topic.reply) topic.reply.frozen = true;
        }
      } catch (error) {
        if (error.reason !== 'not_found') throw error;
      }
    }
    const snapshot = await this.#call(
      link,
      'session.resume',
      {session_id: previous},
      signal
    );
    signal?.throwIfAborted();
    if (snapshot.session_id !== previous || !present(snapshot.replay_epoch)) {
      throw new Error('Hermes did not resume the requested binding.');
    }
    const cursor = topic.epoch === snapshot.replay_epoch ? topic.sequence : 0;
    this.#state(topic, snapshot);
    // Recover frames between the first replay and the resume watermark, as
    // well as an in-flight turn on the very first visit to this session.
    if (snapshot.running && cursor !== snapshot.last_sequence) {
      const replay = await this.#replay(
        link,
        previous,
        snapshot.replay_epoch,
        cursor,
        signal
      );
      signal?.throwIfAborted();
      if (!replay.snapshot_required) {
        for (const event of replay.events)
          if (
            event.session_id === previous &&
            event.seq <= snapshot.last_sequence
          )
            this.#observe(topic, event);
      } else if (topic.reply) {
        topic.reply.frozen = true;
      }
    }
    topic.epoch = snapshot.replay_epoch;
    topic.sequence = snapshot.last_sequence;
    topic.title = snapshot.info?.title;
    mount.stockSubscription = snapshot.subscription_id;
    mount.inputs = savedUserInputs(snapshot.messages);
    this.#state(topic, snapshot);
    // Replayed questions may have expired while detached. Resume owns the watermark.
    topic.clarification = snapshot.prompts?.find(prompt =>
      isClarification(prompt, topic.generation)
    );
    if (topic.reply?.authority !== snapshot.authority_epoch)
      topic.reply = undefined;
    // Canonical typed admissions persist their admission_id as the raw user message_id.
    // It is only a lookup key: no raw history tool data is used to grant a file.
    for (const row of snapshot.messages) {
      const submission = row?.display_metadata?.submission_id;
      if (
        row?.role === 'user' &&
        row._db_persisted === true &&
        rowId(row.row_id) &&
        present(submission)
      ) {
        const entry = remember(topic, row.message_id, submission, row.row_id);
        if (!row.display_kind && plainPrompt(row.content))
          entry && (entry.editText ??= row.content);
      }
    }
    const events = mount.events;
    mount.events = undefined;
    for (const event of events)
      if (event.session_id === topic.target) this.#observe(topic, event);
    if (topic.mount !== mount)
      this.#change(link, id); // An actual subscription gap arrived during resume.
    else this.#onReply?.(topic.root);
    return topic;
  }

  #state(
    topic,
    {
      running,
      pending,
      execution_generation: generation,
      authority_epoch: authority
    }
  ) {
    if (
      !running ||
      topic.generation !== generation ||
      topic.authority !== authority
    )
      topic.clarification = undefined;
    if (topic.authority !== authority) {
      topic.authority = authority;
      if (topic.reply?.authority !== authority) topic.reply = undefined;
    }
    topic.running = running === true;
    topic.generation = generation;
    topic.busy =
      topic.running || pending.some(entry => entry.status !== 'terminal');
    const previous = topic.pending;
    topic.pending = pending.filter(
      entry =>
        entry.ref?.session_id === topic.target &&
        entry.ref?.profile_id === this.#profile &&
        ADMISSION_ID.test(entry.admission_id ?? '')
    );
    for (const entry of topic.pending)
      if (
        typeof entry.input_id === 'string' &&
        ADMISSION_ID.test(entry.input_id)
      )
        remember(topic, entry.admission_id, entry.input_id);
    return (
      previous?.length !== topic.pending.length ||
      topic.pending.some(
        (entry, i) =>
          entry.admission_id !== previous[i].admission_id ||
          entry.status !== previous[i].status
      )
    );
  }

  #discover(topic, event) {
    if (event.type === 'message.complete') {
      const exact = event.payload?.persisted_turn;
      const submission = topic.admissions.get(event.admission_id)?.submissionId;
      const request = exact?.submission_id;
      const ordinary = typeof request === 'string' && ADMISSION_ID.test(request);
      if (
        exact &&
        event.payload.status === 'complete' &&
        (ordinary ||
          (topic.reply?.asyncDelegation && delegationRequest(request))) &&
        (!submission || submission === request) &&
        rowId(exact.user_row_id) &&
        rowId(exact.final_assistant_row_id) &&
        exact.user_row_id < exact.final_assistant_row_id &&
        Array.isArray(exact.row_ids) &&
        exact.row_ids[0] === exact.user_row_id &&
        exact.row_ids.at(-1) === exact.final_assistant_row_id
      ) {
        remember(
          topic,
          event.admission_id,
          ordinary ? request : undefined,
          exact.user_row_id,
          exact.final_assistant_row_id
        );
      }
    }
  }

  #replyEvent(topic, event) {
    const {
      admission_id: admission,
      execution_generation: generation,
      authority_epoch: authority,
      payload
    } = event;
    if (
      !Number.isSafeInteger(generation) ||
      !ADMISSION_ID.test(admission ?? '') ||
      authority !== topic.authority
    )
      return false;
    const reply = topic.reply;
    if (event.type === 'message.start') {
      if (
        reply?.admission !== admission ||
        reply.authority !== authority ||
        reply.generation !== generation
      ) {
        topic.reply = {
          admission,
          authority,
          generation,
          id: `stream:${topic.target}:${admission}:${generation}`,
          parts: [],
          asyncDelegation:
            payload?.display_kind === 'async_delegation_complete',
          muted: Boolean(
            payload?.display_kind || payload?.notification_category
          )
        };
      }
      return false;
    }
    if (
      !reply ||
      reply.admission !== admission ||
      reply.authority !== authority ||
      reply.generation !== generation ||
      reply.closed
    )
      return false;
    if (event.type === 'message.complete') {
      reply.closed = true;
      reply.failed = ['error', 'interrupted'].includes(payload?.status);
      if (typeof payload?.text === 'string')
        reply.completedText = previewText(payload.text, true);
      return false;
    }
    if (event.type !== 'message.delta' && event.type !== 'message.interim')
      return false;
    if (reply.muted || reply.frozen || reply.stopped || !present(payload?.text))
      return false;
    const {text, turn_id: turn, segment, offset} = payload;
    if (
      !present(turn) ||
      (reply.turn && reply.turn !== turn) ||
      !Number.isSafeInteger(segment) ||
      segment < 0 ||
      segment > reply.parts.length
    )
      return false;
    reply.turn = turn;
    const previous = reply.parts[segment] ?? '';
    if (event.type === 'message.interim') {
      // A seal can carry commentary with no deltas. Never replace visible text
      // with a shorter or different interim rendering.
      if (!text.startsWith(previous)) return false;
      reply.sealedParts = Math.max(reply.sealedParts ?? 0, segment + 1);
      if (text === previous) return false;
      reply.parts[segment] = text;
    } else {
      // Stock offsets and JS string indices both count UTF-16 code units.
      if (offset !== previous.length) return false;
      reply.parts[segment] = previous + text;
    }
    return true;
  }

  #toolEvent(topic, event) {
    const reply = topic.reply;
    if (
      !reply ||
      reply.muted ||
      reply.closed ||
      reply.admission !== event.admission_id ||
      reply.authority !== event.authority_epoch ||
      reply.generation !== event.execution_generation
    )
      return false;
    if (event.type !== 'tool.start' && event.type !== 'tool.complete')
      return false;
    const {tool_id: id, name, result} = event.payload ?? {};
    if (!present(id) || id.length > 256) return false;
    topic.tools.set(id, {
      name: toolName(name),
      state:
        event.type === 'tool.start'
          ? 'running'
          : toolFailed(result)
            ? 'failed'
            : 'finished'
    });
    return true;
  }

  #observe(topic, event) {
    if (event.type === 'session.replay_gap') {
      if (topic.reply) topic.reply.frozen = true;
      topic.historyRevision = (topic.historyRevision ?? 0) + 1;
      topic.mount = undefined;
      return true;
    }
    if (!present(event.replay_epoch) || !Number.isSafeInteger(event.seq))
      return false;
    if (event.replay_epoch === topic.epoch && event.seq <= topic.sequence)
      return false;
    if (
      topic.epoch &&
      event.replay_epoch !== topic.epoch &&
      topic.mount &&
      !topic.mount.events
    ) {
      if (topic.reply) topic.reply.frozen = true;
      topic.historyRevision = (topic.historyRevision ?? 0) + 1;
      topic.mount = undefined;
      return true;
    }
    if (topic.epoch && event.replay_epoch !== topic.epoch && topic.reply)
      topic.reply.frozen = true;
    topic.epoch = event.replay_epoch;
    topic.sequence = event.seq;
    if (event.type === 'message.start' || event.type === 'message.complete') {
      if (
        event.authority_epoch !== topic.authority ||
        !Number.isSafeInteger(event.execution_generation) ||
        event.execution_generation < topic.generation ||
        !ADMISSION_ID.test(event.admission_id ?? '')
      )
        return false;
      if (
        event.type === 'message.complete' &&
        (!topic.reply ||
          topic.reply.admission !== event.admission_id ||
          topic.reply.generation !== event.execution_generation)
      )
        return false;
      this.#discover(topic, event);
    }
    const streamed = this.#replyEvent(topic, event);
    if (event.type === 'message.delta' || event.type === 'message.interim')
      return streamed ? 'reply' : false;
    if (this.#toolEvent(topic, event)) return true;
    switch (event.type) {
      case 'clarify.request':
      case 'clarify.settled': {
        const prompt = event.payload;
        if (
          !topic.running ||
          event.authority_epoch !== topic.authority ||
          event.execution_generation !== topic.generation ||
          prompt?.execution_generation !== topic.generation
        )
          return false;
        if (event.type === 'clarify.settled') {
          if (topic.clarification?.prompt_id !== prompt.prompt_id) return false;
          topic.clarification = undefined;
        } else {
          if (!isClarification(prompt, topic.generation)) return false;
          topic.clarification = prompt;
        }
        return 'reply';
      }
      case 'message.start':
        topic.tools.clear();
        topic.clarification = undefined;
        topic.historyRevision = (topic.historyRevision ?? 0) + 1;
        topic.busy = topic.running = true;
        if (Number.isSafeInteger(event.execution_generation))
          topic.generation = event.execution_generation;
        return true;
      case 'message.complete':
        topic.clarification = undefined;
        topic.historyRevision = (topic.historyRevision ?? 0) + 1;
        return true;
      case 'session.info': {
        const wasBusy = topic.busy;
        const generation = topic.generation;
        const wasRunning = topic.running;
        const payload = event.payload;
        const changed =
          typeof payload?.running === 'boolean' &&
          Array.isArray(payload.pending) &&
          this.#state(topic, payload);
        if (wasRunning !== topic.running || generation !== topic.generation)
          topic.historyRevision = (topic.historyRevision ?? 0) + 1;
        const renamed =
          typeof payload?.title === 'string' && payload.title !== topic.title;
        if (renamed) topic.title = payload.title;
        return (
          changed ||
          wasBusy !== topic.busy ||
          wasRunning !== topic.running ||
          generation !== topic.generation ||
          renamed
        );
      }
      default:
        return true;
    }
  }

  async #binding(link, id, signal) {
    const {segments, target} = await this.#call(
      link,
      'topic.history',
      {session_id: id},
      signal
    );
    signal?.throwIfAborted();
    if (
      !Array.isArray(segments) ||
      !segments.every(s => LOCAL_SESSION.test(s)) ||
      new Set(segments).size !== segments.length
    )
      throw new Error('Invalid topic segments.');
    if (
      segments.length ? target !== segments.at(-1) : !EMPTY_TARGET.test(target)
    )
      throw new Error('Invalid topic target.');
    return {segments, target};
  }

  async prefetchTopic(id, expectedTarget, saved, canRead) {
    const link = await this.#connected();
    if (!canRead()) return;
    const {segments, target} = await this.#binding(link, id);
    if (!canRead()) return;
    if (target !== expectedTarget) return null;
    if (!segments.length) return null;
    const index = segments.length - 1;
    const matches =
      saved?.target === target &&
      segments.length === saved.segments?.length &&
      segments.every((segment, i) => segment === saved.segments[i]);
    const held = matches ? saved.parts?.[index] : undefined;
    let requests = 0;
    // Bound background work even on large histories. A tail preview has no
    // forward cursor and cannot replace a validated prefix on foreground open.
    const history =
      held || !matches || !saved.preview?.length
        ? await this.#pollMessages(
            link,
            target,
            held,
            () => {},
            () => canRead() && requests++ < 4
          )
        : null;
    if (!canRead()) return;
    let pages = history?.pages;
    if (!history?.cursor) {
      const page = await this.#call(link, 'session.transcript', {
        session_id: target,
        order: 'latest',
        limit: recentTopicMessages
      });
      if (!canRead()) return;
      if (page.session_id !== target || !Array.isArray(page.rows)) return null;
      // A partial tail can start inside a hidden automation turn.
      const start = page.next_cursor
        ? page.rows.findIndex(
            row => row.row_kind === 'message' && row.role === 'user'
          )
        : 0;
      pages = [start < 0 ? [] : page.rows.slice(start)];
    }
    const mounted = this.#topics.get(target)?.mount;
    const inputs = mounted?.link === link ? mounted.inputs : undefined;
    const {messages, part, unproven} = await this.#messages(
      link,
      {tools: new Map(), admissions: new Map(), inputs},
      target,
      false,
      pages,
      undefined,
      history
    );
    if (!canRead() || unproven) return;
    const parts = segments.map((_, i) =>
      matches ? (saved.parts?.[i] ?? null) : null
    );
    parts[index] = part;
    if (index) {
      // Warming checks the active segment only. Keep the previously verified
      // archive preview for this exact binding, without fetching older segments.
      const boundary = {
        role: 'separator',
        id: `fresh:${target}`,
        content: 'Fresh context'
      };
      const start = matches
        ? saved.preview.findIndex(row => row.id === boundary.id)
        : -1;
      messages.unshift(
        ...(start >= 0 ? saved.preview.slice(0, start + 1) : [boundary])
      );
    }
    return {target, segments, parts, preview: historyPreview(messages)};
  }

  async openTopic(id, cache, signal, onStage) {
    const link = await this.#connected();
    const {segments, target} = await this.#binding(link, id, signal);
    const saved = cache?.entry ?? (await cache?.restore?.());
    signal?.throwIfAborted();
    const matches =
      saved?.target === target &&
      Array.isArray(saved.segments) &&
      saved.segments.length === segments.length &&
      segments.every((segment, i) => segment === saved.segments[i]);
    if ((saved && !matches) || (cache?.fence && cache.fence !== target))
      cache.invalidate(target);
    else if (matches && saved !== cache.entry) cache.onPreview?.(saved);
    cache?.onBinding?.(target);
    if (!segments.length)
      return {
        messages: [],
        busy: false,
        fence: target,
        history: cache && {target, segments, parts: [], preview: []}
      };
    const parts = Array(segments.length).fill(null);
    const groups = Array(segments.length);
    const reads = Array(segments.length);
    const active = await this.#mount(link, target, id, signal);
    const revision = active.historyRevision;
    let latest, activeHydration;
    // Verify the active context before requesting any older segment. Store
    // results by binding order so older rows can only prepend to that context.
    for (let index = segments.length - 1; index >= 0; index--) {
      const segment = segments[index];
      const current = segment === target;
      const mounted = current
        ? active
        : await this.#mount(link, segment, id, signal);
      signal?.throwIfAborted();
      // Use the live read path while the transcript can still be changing.
      const history =
        cache && !mounted.busy
          ? await this.#pollMessages(
              link,
              segment,
              matches ? saved.parts?.[index] : undefined,
              () => cache.invalidate(undefined, segment),
              undefined,
              signal
            )
          : null;
      const parsed = await this.#messages(
        link,
        mounted,
        segment,
        current,
        history?.pages,
        signal,
        history
      );
      reads[index] = parsed;
      const {messages} = parsed;
      signal?.throwIfAborted();
      if (index)
        messages.unshift({
          role: 'separator',
          id: `fresh:${segment}`,
          content: 'Fresh context'
        });
      groups[index] = messages;
      if (current) {
        if (active.historyRevision !== revision) return null;
        latest = {
          messages,
          busy: active.busy,
          running: active.running,
          fence: target,
          subscription: active.mount?.subscription,
          segments,
          runningGeneration:
            active.running && Number.isSafeInteger(active.generation)
              ? active.generation
              : null
        };
      }
      if (active.historyRevision !== revision) return null;
      // Transcript rows are already proven. Receipts enrich them with media,
      // editing permissions and tool details, not unread identity.
      if (index || reads.some(read => read.hydrate))
        onStage?.(latest, groups, index);
      if (current && parsed.hydrate) {
        // Let the active receipt finish independently of archived transcript
        // reads. Neither one holds up publishing the other's proven rows.
        activeHydration = parsed.hydrate().then(part => {
          if (index && !groups[index - 1] && active.historyRevision === revision)
            onStage?.(latest, groups, index);
          return part;
        });
        void activeHydration.catch(() => {});
      }
    }
    // An event while loading older contexts also invalidates settlement.
    if (active.historyRevision !== revision) return null;
    let remaining = topicCacheRows;
    for (let index = reads.length - 1; index >= 0; index--) {
      const {hydrate, part: plain} = reads[index];
      const part = index === reads.length - 1 && activeHydration
        ? await activeHydration
        : hydrate ? await hydrate() : plain;
      if (active.historyRevision !== revision) return null;
      if (part) {
        if (part.size <= remaining) parts[index] = part;
        remaining = Math.max(0, remaining - part.size);
      }
    }
    const messages = groups.length === 1 ? latest.messages : groups.flat();
    return {
      ...latest,
      messages,
      history: cache &&
        !reads.some(read => read.unproven) && {
          target,
          segments,
          parts,
          preview: historyPreview(messages)
        }
    };
  }

  // Only the stock oldest-order cursor proves the covered prefix was unchanged.
  // ponytail: an over-limit segment keeps a preview, but reads its whole history
  // again; the stock API has no cursor to validate a latest-order tail in place.
  async #pollMessages(link, session_id, held, reset, canRead, signal) {
    let cursor =
      typeof held?.cursor === 'string' && Array.isArray(held.rows)
        ? held.cursor
        : undefined;
    let pages = cursor ? [held.rows] : [];
    let size = cursor ? (held.size ?? held.rows.length) : 0;
    let first = true;
    let toolTail = cursor && held.rows.at(-1)?.row_kind === 'tool-summary';
    for (;;) {
      if (canRead && !canRead()) return null;
      let page;
      try {
        page = await this.#call(
          link,
          'session.transcript',
          {session_id, order: 'oldest', limit: 100, ...(cursor && {cursor})},
          signal
        );
      } catch (error) {
        if (error.reason !== 'invalid_params') throw error;
        reset();
        return null;
      }
      signal?.throwIfAborted();
      if (
        page.session_id !== session_id ||
        !Array.isArray(page.rows) ||
        !present(page.next_cursor) ||
        typeof page.reset !== 'boolean'
      ) {
        reset();
        return null;
      }
      if (cursor && page.reset) {
        reset();
        if (!first) return null;
        pages = [];
        size = 0;
        toolTail = false;
      }
      first = false;
      if (!page.rows.length) {
        const cacheable =
          size <= topicCacheRows &&
          !pages.some(rows =>
            rows.some(row => row.display_kind === 'auto_continue')
          );
        // The stock cursor covers rows, not the later publication of Wings hints.
        let media;
        if (Array.isArray(page.channel_admissions)) {
          media = new Map();
          for (const hint of page.channel_admissions) {
            if (!Array.isArray(hint)) continue;
            const [user, admission_id, final_row_id] = hint;
            if (rowId(user)) media.set(user, {admission_id, final_row_id});
          }
        }
        return {
          pages,
          size,
          media,
          prefix: held?.rows,
          cursor: cacheable ? page.next_cursor : undefined
        };
      }
      if (!page.reset && page.next_cursor === cursor) return null;
      if (toolTail) {
        // Display summaries cannot be joined to more raw results for that turn.
        for (const row of page.rows) {
          if (startsTurn(row)) {
            toolTail = false;
            break;
          }
          if (row.role === 'tool') return null;
        }
      }
      pages.push(page.rows);
      size += page.rows.length;
      cursor = page.next_cursor;
    }
  }

  async #latestMessages(link, session_id, signal) {
    const pages = [];
    let cursor;
    do {
      const page = await this.#call(
        link,
        'session.transcript',
        {session_id, order: 'latest', limit: 100, ...(cursor && {cursor})},
        signal
      );
      signal?.throwIfAborted();
      if (
        page.session_id !== session_id ||
        (cursor && (page.reset || cursor === page.next_cursor))
      ) {
        throw new Error('Hermes transcript changed while it was being read.');
      }
      pages.push(page.rows);
      cursor = page.next_cursor;
    } while (cursor);
    return pages.reverse();
  }

  async #messages(link, topic, session_id, current, pages, signal, history) {
    signal?.throwIfAborted();
    pages ??= await this.#latestMessages(link, session_id, signal);
    const mount = topic.mount;
    let inputs = topic.inputs ?? mount?.inputs;
    const needsProof = row =>
      row.row_kind === 'message' &&
      !inputs?.seen.has(row.row_id) &&
      (row.display_kind === 'auto_continue' ||
        // A whole message without the separator cannot be a carrier.
        // This only gates reads and caching; hiding still requires stock UIDs.
        (possibleCronCarrier(row) &&
          (row.truncated ||
            (typeof row.text === 'string' && row.text.includes('\n\n')))));
    const candidates = pages.filter(page => page !== history?.prefix);
    if (current && mount?.link === link && mount.stockSubscription) {
      const unchecked = [];
      for (const page of candidates)
        for (const row of page)
          if (needsProof(row) && !mount.unavailableInputs?.has(row.row_id))
            unchecked.push(row.row_id);
      if (unchecked.length) {
        // Poll an existing foreground subscription, never attach from warming.
        const snapshot = await this.#call(
          link,
          'session.resume',
          {session_id},
          signal
        );
        signal?.throwIfAborted();
        if (
          snapshot.session_id !== session_id ||
          snapshot.subscription_id !== mount.stockSubscription ||
          topic.mount !== mount
        )
          throw new Error('Hermes changed the transcript subscription.');
        inputs = mount.inputs = savedUserInputs(snapshot.messages);
        // Older archived rows can fall outside the stock resume budget.
        // An attempted lookup is not proof and expires with the mount.
        for (const id of unchecked)
          if (!inputs.seen.has(id))
            (mount.unavailableInputs ??= new Set()).add(id);
      }
    }
    const hidden = new Set();
    if (inputs?.carriers.size) {
      const byRow = new Map();
      for (const page of pages)
        for (const row of page)
          if (row.row_kind === 'message' && row.role === 'user')
            byRow.set(row.row_id, row);
      for (const [id, proof] of inputs.carriers) {
        if (
          byRow.has(id) &&
          possibleCronCarrier(byRow.get(id)) &&
          byRow.get(proof.typed)?.display_metadata?.submission_id ===
            proof.submission &&
          proof.cron.every(id => byRow.has(id) && isCronNote(byRow.get(id)))
        )
          hidden.add(id);
      }
    }
    // Without decisive evidence, leave the transcript as supplied. Do not let
    // an unresolved carrier (or an uninspected row) enter a reusable preview.
    const unproven =
      candidates.some(page => page.some(needsProof)) ||
      pages.some(page =>
        page.some(
          row => inputs?.merged.has(row.row_id) && !hidden.has(row.row_id)
        )
      );
    const rows = new Map();
    const messages = [];
    const traces = new Map();
    const cachedRows = history?.cursor && !unproven ? [] : null;
    let cacheable = Boolean(cachedRows);
    const tools = new Map();
    let savedGroups,
      turn,
      internalTurn = false,
      answer;
    const flushTools = () => {
      if (tools.size || savedGroups) {
        const trace = {
          row_kind: 'tool-summary',
          role: 'activity',
          id: `activity:${session_id}:${turn ?? 'tail'}`,
          groups: savedGroups ?? summarizeTools(tools.values()),
          live: false
        };
        cachedRows?.push(trace);
        traces.set(turn, trace);
        if (answer !== undefined) messages.splice(answer, 0, trace);
        else messages.push(trace);
      }
      tools.clear();
      savedGroups = undefined;
      answer = undefined;
    };
    for (const page of pages) {
      for (const row of page) {
        if (page === history?.prefix && row.row_kind === 'tool-summary') {
          savedGroups = row.groups;
          continue;
        }
        if (row.row_kind !== 'message' || hidden.has(row.row_id)) continue;
        if (row.role === 'tool' && present(row.tool_call_id)) {
          tools.set(row.tool_call_id, {
            name: toolName(row.name),
            state: 'finished'
          });
          continue;
        }
        if (
          (row.role !== 'user' && row.role !== 'assistant') ||
          !rowId(row.row_id) ||
          typeof row.text !== 'string' ||
          rows.has(row.row_id)
        )
          continue;
        if (
          mount &&
          row.role === 'user' &&
          row.display_kind === 'async_delegation_complete' &&
          !row.truncated
        ) {
          const hint = history?.media?.get(row.row_id) ?? row.channel_admission;
          if (rowId(hint?.final_row_id) && row.row_id < hint.final_row_id)
            remember(
              topic,
              hint.admission_id,
              undefined,
              row.row_id,
              hint.final_row_id
            );
        }
        const role = row.role === 'user' && isCronNote(row) ? 'cron' : row.role;
        const text = role === 'assistant' ? assistantText(row.text) : row.text;
        if (row.role === 'user') {
          const boundary = startsTurn(row);
          internalTurn = isInternalInput(row) && boundary;
          if (boundary) {
            flushTools();
            turn = row.row_id;
          }
        }
        if (cachedRows)
          cachedRows.push(page === history.prefix ? row : cacheRow(row));
        if (row.role === 'user') {
          // Stock also infers auto_continue from text in the display RPC.
          // Only the raw kind on the same persisted row proves it was synthetic.
          if (
            (role === 'user' && isInternalInput(row)) ||
            inputs?.recovery.has(row.row_id)
          ) {
            // Keep the row anchor for receipts on substantive replies.
            rows.set(row.row_id, {row});
            continue;
          }
        } else if (role === 'assistant') {
          if (
            internalTurn &&
            !row.truncated &&
            (row.silent ?? row.text.trim() === '[SILENT]')
          )
            continue;
          answer = messages.length;
        }
        const message = {
          id: row.row_id,
          role,
          text,
          files: [],
          truncated: row.truncated
        };
        if (role === 'cron') {
          message.event = row.display_metadata?.completion_admission;
          message.timestamp = cronTimestamp(row);
        }
        if (role === 'assistant') message.event = `reply:${row.row_id}`;
        if (role === 'user') {
          message.submissionId = row.display_metadata?.submission_id;
          if (row.display_kind === 'steer') message.steer = true;
          if (Array.isArray(row.channel_images))
            message.files = row.channel_images;
          if (Array.isArray(row.channel_file_names))
            message.fileNames = row.channel_file_names;
        }
        rows.set(row.row_id, {row, message});
        messages.push(message);
      }
    }
    if (!current || !topic.running) flushTools();
    const part = () =>
      cacheable
        ? {cursor: history.cursor, rows: cachedRows, size: history.size}
        : null;
    if (!topic.admissions.size) return {messages, part: part(), unproven};
    const applyReceipt = (entry, proof) => {
      if (!proof) return;
      const input = rows.get(proof.user);
      const user = input?.row;
      const reply = rows.get(proof.reply)?.message;
      if (
        user?.role !== 'user' ||
        (entry.submissionId
          ? user.display_metadata?.submission_id !== entry.submissionId
          : user.display_kind !== 'async_delegation_complete') ||
        reply?.role !== 'assistant'
      )
        return;
      const message = input.message;
      if (
        current &&
        proof.complete &&
        message &&
        !user.display_kind &&
        !user.truncated &&
        ADMISSION_ID.test(message.submissionId ?? '') &&
        message.submissionId === entry.submissionId &&
        !message.files.length &&
        !message.fileNames?.length &&
        message.text === entry.editText
      )
        message.editFence = session_id;
      if (!reply.truncated) reply.files = proof.files;
      if (current && entry.submissionId && !reply.truncated)
        reply.replyFor = entry.submissionId;
      if (proof.calls.length) {
        const trace = traces.get(proof.user);
        const groups = summarizeTools(proof.calls);
        if (trace) trace.groups = groups;
        else {
          // A receipt-only trace has no representative in the cursor prefix.
          cacheable = false;
          messages.splice(messages.indexOf(reply), 0, {
            role: 'activity',
            id: `activity:${session_id}:${proof.user}`,
            groups,
            live: false
          });
        }
      }
    };
    const missing = [];
    for (const entry of topic.admissions) {
      const [, admission] = entry;
      if (
        (admission.user && !rows.has(admission.user)) ||
        (admission.reply && !rows.has(admission.reply))
      )
        continue;
      // A verified receipt is bound to this session and exact persisted rows.
      // Reapply it to the current projection, not to rows from a prior paint.
      if (admission.proof === undefined) missing.push(entry);
      else applyReceipt(admission, admission.proof);
    }
    if (!missing.length) return {messages, part: part(), unproven};
    const hydrate = async () => {
      const receipts = [];
      const settle = async ([entry, pending]) => {
        const proof = await pending;
        signal?.throwIfAborted();
        applyReceipt(entry, proof);
      };
      // Read ahead, but apply in admission order even if a later receipt arrives first.
      for (const [admissionId, entry] of missing) {
        if (receipts.length === 4) await settle(receipts.shift());
        const pending = this.#proof(link, session_id, admissionId, entry, signal);
        void pending.catch(() => {});
        receipts.push([entry, pending]);
      }
      for (const receipt of receipts) await settle(receipt);
      return part();
    };
    return {messages, hydrate, unproven};
  }

  async #proof(link, session_id, admission_id, entry, signal) {
    if (entry.proof !== undefined) return entry.proof;
    let receipt;
    try {
      receipt = await this.#call(
        link,
        'prompt.receipt',
        {session_id, admission_id, include_result: true},
        signal
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (error.reason === 'not_found' || error.reason === 'permission_denied')
        return (entry.proof = null);
      throw error;
    }
    signal?.throwIfAborted();
    if (
      receipt.admission_id !== admission_id ||
      receipt.ref?.session_id !== session_id ||
      receipt.ref?.profile_id !== this.#profile
    )
      throw new Error('Hermes receipt destination mismatch.');
    if (receipt.status !== 'terminal') return null;
    const result = receipt.result;
    const exact = result?.persisted_turn;
    const user = exact?.user_row_id;
    const reply = exact?.final_assistant_row_id;
    let proof = null;
    if (
      receipt.outcome === 'completed' &&
      result?.session_id === session_id &&
      rowId(user) &&
      rowId(reply) &&
      user < reply &&
      Array.isArray(exact.row_ids) &&
      exact.row_ids[0] === user &&
      exact.row_ids.at(-1) === reply &&
      (exact.submission_id === undefined ||
        exact.submission_id === entry.submissionId) &&
      (!entry.user || entry.user === user) &&
      (!entry.reply || entry.reply === reply)
    ) {
      // Signed reply files need exact row anchors, not proof of the entire turn.
      const complete = exact.complete === true;
      const files =
        complete && entry.submissionId
          ? generatedFilesFromTurn(result, receipt.ref.profile_id)
          : [];
      if (Array.isArray(result.channel_files))
        files.push(...result.channel_files);
      const calls = complete ? receiptTools(result) : [];
      proof = {user, reply, files, calls, complete};
    }
    return (entry.proof = proof);
  }

  async send(
    id,
    text,
    submissionId,
    fence,
    attachments,
    {guard, ack, voice, timing, queue = false, onInitialize, onSubmit}
  ) {
    let link, topic, uploads;
    try {
      link = await this.#connected();
      if (guard && !guard.canSubmit())
        throw new Error('Send no longer current.');
      if (attachments.length) {
        try {
          uploads = await uploadAttachments(
            link,
            attachments,
            submissionId,
            Boolean(text),
            guard?.signal
          );
        } catch (error) {
          error.imageNotice ??=
            'Attachment upload failed. Your draft is intact. Try again or remove the attachment.';
          throw error;
        }
      }
      if (guard && !guard.canSubmit())
        throw new Error('Send no longer current.');
      // An empty fence identifies a reviewed context, not an execution session.
      if (EMPTY_TARGET.test(fence)) {
        if (queue) throw new Error('Queue requires an existing session.');
        const initialized = await this.#call(link, 'topic.initialize', {
          session_id: id,
          expected_target: fence
        });
        fence = initialized.target;
        if (!LOCAL_SESSION.test(fence))
          throw new Error('Invalid initialized binding.');
        onInitialize(fence);
      }
      topic = await this.#mount(link, fence, id);
      if ((!queue && topic.busy) || !guard.canSubmit(fence))
        throw new Error('Send no longer current.');
      link.abort.signal.throwIfAborted();
    } catch (error) {
      error.notSubmitted = true;
      throw error;
    }
    const session_id = topic.target;
    let receipt,
      dispatched = false;
    try {
      receipt = await this.#call(
        link,
        'prompt.submit',
        {
          session_id,
          topic_id: id,
          expected_target: fence,
          require_idle: !queue,
          text,
          submission_id: submissionId,
          ...(voice?.voice_turn === true
            ? {voice_turn: true}
            : voice?.surface === 'voice-live' &&
                typeof voice.voice_context === 'string'
              ? {surface: 'voice-live', voice_context: voice.voice_context}
              : {}),
          ...uploads
        },
        ack,
        timing && {topic, timing},
        () => {
          dispatched = true;
          // Journal an attempt only after the browser accepted the frame.
          onSubmit(
            fence,
            uploads?.images?.map(upload => upload.split('/')[1]),
            link.deliveryOrigin
          );
        }
      );
    } catch (error) {
      if (!dispatched) error.notSubmitted = true;
      if (
        error.reason === 'topic_model_unavailable' ||
        error.reason === 'model_options_unavailable'
      ) {
        error.notSubmitted = true;
        error.modelNotice =
          'Not sent. Check the model in Topic settings or App settings. Your draft is intact.';
      }
      if (
        uploads &&
        ['invalid_params', 'invalid_images', 'invalid_files'].includes(
          error.reason
        )
      ) {
        error.notSubmitted = true;
        error.imageNotice =
          'Hermes didn’t accept the attachments. Your draft is intact.';
      }
      throw error;
    }
    if (receipt?.voice_stopped === true) return false;
    if (
      typeof receipt?.admission_id !== 'string' ||
      !ADMISSION_ID.test(receipt.admission_id) ||
      receipt.ref?.session_id !== session_id ||
      receipt.ref?.profile_id !== this.#profile
    ) {
      throw new Error('Hermes receipt destination mismatch.');
    }
    const entry = remember(topic, receipt.admission_id, submissionId);
    if (!attachments.length && plainPrompt(text)) entry.editText = text;
    this.#onReply?.(id);
    return receipt.admission_id;
  }

  async answer(id, fence, prompt, answer) {
    const topic = this.#mounted(id, fence);
    if (
      !topic ||
      topic.answering === prompt ||
      this.execution(id, fence)?.clarification !== prompt
    )
      throw new Error('Question no longer pending.');
    // A topic switch can recreate the form while the same request is in flight.
    topic.answering = prompt;
    try {
      const result = await this.#call(topic.mount.link, 'clarify.respond', {
        session_id: fence,
        topic_id: id,
        expected_target: fence,
        execution_generation: prompt.execution_generation,
        prompt_id: prompt.prompt_id,
        answer
      });
      if (
        result?.prompt_id !== prompt.prompt_id ||
        !['resolved', 'already_resolved'].includes(result.status)
      )
        throw new Error('Unexpected Hermes clarification response.');
    } catch (error) {
      if (
        !['stale_generation', 'stale_topic', 'topic_not_listed', 'not_found'].includes(
          error.reason
        )
      )
        throw error;
    } finally {
      if (topic.answering === prompt) topic.answering = undefined;
    }
    if (topic.clarification === prompt) topic.clarification = undefined;
  }

  async steer(id, fence, generation, text) {
    const result = await this.#call(await this.#connected(), 'session.steer', {
      session_id: fence,
      topic_id: id,
      expected_target: fence,
      execution_generation: generation,
      text
    });
    if (
      result?.status === 'rejected' &&
      result.execution_generation === generation
    )
      return false;
    if (
      result?.status !== 'queued' ||
      result.execution_generation !== generation ||
      result.text !== text
    ) {
      throw new Error('Unexpected Hermes steering response.');
    }
    return true;
  }

  async stop(id, fence, generation) {
    const link = await this.#connected();
    const topic = await this.#mount(link, fence, id);
    if (
      !topic.running ||
      topic.generation !== generation ||
      (topic.reply?.closed && topic.reply.generation === generation)
    )
      throw new Error('This reply is no longer running.');
    await this.#call(link, 'session.interrupt', {
      session_id: topic.target,
      execution_generation: generation,
      topic_id: id,
      expected_target: fence
    });
    if (topic.reply?.generation === generation) topic.reply.stopped = true;
    // An interrupt is a request, not settlement. The session events drive busy back to idle.
  }
}
