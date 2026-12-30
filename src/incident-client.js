// The navigation carries the build that served this document, not the build at probe time.
const build = performance.getEntriesByType('navigation')[0]?.serverTiming?.find(
  item => item.name === 'wings'
)?.description;
const version = /^([0-9a-f]{16})\.[0-9a-f]{32}$/.exec(build)?.[1];
const route = '/api/diagnostics';
const workerScope = `${globalThis.location?.origin}${route}/`;
const allowedSources = new Set([
  'appearance.js', 'channels-view.js', 'hermes-client.js', 'photo.js',
  'push-settings.js', 'recent-history-worker.js', 'reply-markdown.mjs',
  'send-diagnostics.js', 'topic-cache.js', 'topic-read-queue.js', 'ui.js',
  'voice.js', 'voice-live.js', 'voice-wave.js'
]);
const pending = [];
let lease, flushTimer, flushing, checking, epoch = 0, latest, pendingSince;

export const incidentId = () => crypto.randomUUID?.();

function request(action, fields) {
  return fetch(route, {
    method: 'POST',
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    headers: {'Content-Type': 'application/json'},
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({action, build, ...fields})
  });
}

function schedule(delay = 1200) {
  if (flushTimer === undefined && pending.length)
    flushTimer = setTimeout(flush, delay);
}

export function reportIncident(kind, operation, trace, frames) {
  if (!version || !navigator.onLine || (operation !== 'script' && !trace)) return;
  if (pending.length === 16) return;
  if (!pending.length) pendingSince = performance.now();
  pending.push({kind, operation, trace, frames});
  schedule();
}

function accept(result) {
  if (lease && result.lease !== lease) pending.length = 0;
  lease = result.lease;
  latest = result.version;
  if (summary)
    summary.textContent = latest !== version ? 'Update available'
      : result.alertCount ? `${result.alertCount} recent ${result.alertCount === 1 ? 'alert' : 'alerts'}` : '';
}

function check() {
  if (!version || !navigator.onLine || document.hidden) return;
  if (checking) return checking;
  const generation = epoch;
  const run = (async () => {
    try {
      const response = await request('check');
      if (generation !== epoch) return;
      if (response.status === 401 || response.status === 403) {
        resetIncidents();
        return;
      }
      if (response.ok) {
        const result = await response.json();
        if (generation === epoch) accept(result);
      }
    } catch {} // Diagnostics must not report itself or change connectivity.
  })();
  checking = run;
  void run.finally(() => {
    if (checking === run) checking = undefined;
  });
  return run;
}

async function flush() {
  flushTimer = undefined;
  if (flushing || !pending.length) return;
  if (performance.now() - pendingSince > 120000) {
    pending.length = 0;
    return;
  }
  if (!navigator.onLine) return; // The next online event schedules another attempt.
  const generation = epoch;
  flushing = true;
  let retry = false;
  try {
    if (!lease) await check();
    if (generation !== epoch || !pending.length) return;
    if (!lease) {
      retry = true;
      return;
    }
    const events = pending.slice(0, 8);
    const response = await request('report', {lease, events});
    if (generation !== epoch || pending[0] !== events[0]) return;
    if (response.status === 401 || response.status === 403) resetIncidents();
    else if (response.status >= 500) retry = true;
    else pending.splice(0, events.length);
  } catch {
    retry = true;
  } finally {
    flushing = false;
    schedule(retry ? 30000 : undefined);
  }
}

export function incidentFetch(operation, input, options, trace) {
  if (!version) return fetch(input, options);
  trace ??= incidentId();
  const headers = new Headers(options.headers);
  if (trace) headers.set('X-Wings-Trace', trace);
  headers.set('X-Wings-Build', build);
  return fetch(input, {...options, headers}).then(response => {
    if (response.status >= 500 && !(operation === 'voice-session' && response.status === 503))
      reportIncident('http-failed', operation, trace);
    return response;
  }, error => {
    const reason = options.signal?.aborted ? options.signal.reason : undefined;
    if (reason?.name === 'TimeoutError' || error?.name === 'TimeoutError')
      reportIncident('http-timeout', operation, trace);
    else if (!options.signal?.aborted && error?.name !== 'AbortError')
      reportIncident('http-network', operation, trace);
    throw error;
  });
}

function frame(url, line, column) {
  if (typeof url !== 'string' || !url.startsWith(`${location.origin}/`)) return;
  const file = url.slice(location.origin.length + 1);
  if (allowedSources.has(file) && [line, column].every(
    number => Number.isSafeInteger(number) && number > 0 && number <= 100000
  )) return [file, line, column];
}

function stackFrames(error, first) {
  const frames = first ? [first] : [];
  try {
    const stack = error?.stack;
    if (typeof stack === 'string')
      for (const row of stack.slice(0, 4096).split('\n')) {
        const at = /^\s*at\s+/.test(row) ? row.lastIndexOf('http') : row.indexOf('@http') + 1;
        if (at <= 0) continue;
        const match = /^(https?:\/\/[^\s()]+):(\d+):(\d+)\)?$/.exec(row.slice(at).trim());
        if (!match) continue;
        const next = frame(match[1], Number(match[2]), Number(match[3]));
        if (next && !frames.some(f => f.every((v, i) => v === next[i]))) frames.push(next);
        if (frames.length === 4) break;
      }
  } catch {} // A rejection may be an arbitrary object with throwing getters.
  return frames;
}

if (version) {
  window.addEventListener('error', event => {
    if (!(event instanceof ErrorEvent)) return;
    reportIncident('js-exception', 'script', undefined,
      stackFrames(event.error, frame(event.filename, event.lineno, event.colno)));
  });
  window.addEventListener('unhandledrejection', event => {
    if (event.reason instanceof DOMException && event.reason.name === 'AbortError') return;
    reportIncident('unhandled-rejection', 'script', undefined, stackFrames(event.reason));
  });
  const recheck = () => {
    void check();
    schedule();
  };
  setTimeout(recheck, 0);
  setInterval(recheck, 120000);
  window.addEventListener('online', recheck);
  window.addEventListener('pageshow', recheck);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) recheck();
  });
}

const select = selector => globalThis.document?.querySelector(selector);
const panel = select('#incidents');
const summary = select('#incidents-summary');
const status = select('#incidents-status');
const list = select('#incident-groups');
const refresh = select('#incidents-refresh');
const toggle = select('#incident-push');
const pushStatus = select('#incident-push-status');
const pushSetting = select('#incident-push-setting');
const labels = {
  'js-exception': 'JavaScript exception',
  'unhandled-rejection': 'Unhandled rejection',
  'http-failed': 'HTTP request failed',
  'http-network': 'HTTP connection failed',
  'http-timeout': 'Browser HTTP timeout',
  'socket-disconnected': 'WebSocket disconnected',
  'socket-timeout': 'WebSocket connection timed out',
  'rpc-disconnected': 'RPC disconnected',
  'rpc-timeout': 'Browser RPC timeout',
  'rpc-failed': 'RPC failed',
  'proxy-http-error': 'Proxy HTTP error',
  'proxy-rpc-error': 'Proxy RPC error',
  'stock-http-error': 'Hermes HTTP error',
  'stock-timeout': 'Hermes timeout',
  'stock-unavailable': 'Hermes unavailable',
  'stock-upgrade-failed': 'Hermes WebSocket upgrade failed',
  'stock-disconnected': 'Hermes WebSocket disconnected',
  'stock-rpc-error': 'Hermes RPC error',
  'turn-failed': 'Hermes reply failed',
  'outdated': 'Outdated Wings tab'
};
const names = {browser: 'Browser', proxy: 'Proxy', hermes: 'Hermes'};
const operations = {
  script: 'Wings script', app: 'Wings app', socket: 'WebSocket',
  identity: 'Sign-in check', ticket: 'WebSocket ticket', 'scheduled-jobs': 'Scheduled jobs',
  'image-upload': 'Image upload', 'file-upload': 'File upload', media: 'Media',
  'voice-status': 'Voice status', 'voice-session': 'Voice session',
  'voice-speak': 'Voice playback', 'voice-transcribe': 'Transcription',
  notifications: 'Notification settings'
};
const date = new Intl.DateTimeFormat(undefined, {dateStyle: 'medium', timeStyle: 'medium'});
let snapshot, pushKey, pushing;

function node(tag, text) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  return element;
}

function time(stamp) {
  const value = new Date(stamp * 1000);
  const element = node('time', date.format(value));
  element.dateTime = value.toISOString();
  return element;
}

function describe(event) {
  const [, source, kind, operation, , , , step, status] = event;
  return `${names[source]} · ${labels[kind]} · ${operations[operation] || operation}` +
    (step && kind !== 'outdated' && step !== operation ? ` → ${step}` : '') +
    (status ? ` · HTTP ${status}` : '');
}

function paint(events) {
  const traceEvents = new Map(), groups = new Map();
  for (const row of events) {
    const [, source, kind, operation, trace, build, frames, step] = row;
    const group = JSON.stringify([source, kind, operation, step,
      JSON.parse(frames)[0], kind === 'outdated' ? build : null]);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(row);
    if (trace) {
      if (!traceEvents.has(trace)) traceEvents.set(trace, []);
      traceEvents.get(trace).push(row);
    }
  }
  list.replaceChildren();
  const stale = latest !== version;
  status.textContent = stale
    ? `This tab is on ${version}. Wings now serves ${latest}. Reopen when ready to update. Wings won’t reload this tab.`
    : events.length ? `Client ${version} is current.` : `No incidents recorded. Client ${version} is current.`;
  const results = [...groups.values()];
  for (const group of results) {
    const [latestEvent] = group;
    const disclosure = node('details');
    const lastNotice = group.find(event => event[9]);
    const heading = node('summary');
    heading.append(node('strong', labels[latestEvent[2]]), node('span',
      `${names[latestEvent[1]]} · ${operations[latestEvent[3]] || latestEvent[3]} · ${group.length} ${group.length === 1 ? 'event' : 'events'}` +
      (lastNotice ? ` · ${lastNotice[9] === 'new' ? 'New' : 'Recurring'}` : '')
    ));
    heading.append(time(latestEvent[0]));
    disclosure.append(heading);
    // Render bounded details on demand. Other entries for a trace can belong to a different group.
    disclosure.addEventListener('toggle', () => {
      if (!disclosure.open || disclosure.childElementCount > 1) return;
      const entries = node('ol');
      for (const row of group) {
        const [stamp, , kind, , trace, build, frames, step] = row;
        const entry = node('li');
        entry.append(time(stamp), node('p', build ? `Client ${build}` : 'Client version unknown'));
        if (kind === 'outdated') entry.append(node('p', `Served client ${step}`));
        for (const location of JSON.parse(frames)) entry.append(node('code', location.join(':')));
        if (trace) {
          entry.append(node('code', `Trace ${trace}`));
          const chain = node('ul');
          for (const event of traceEvents.get(trace).slice().reverse()) {
            const item = node('li', describe(event));
            item.append(' · ', time(event[0]));
            chain.append(item);
          }
          entry.append(chain);
        }
        entries.append(entry);
      }
      disclosure.append(entries);
    });
    list.append(disclosure);
  }
}

async function registration() {
  const worker = await navigator.serviceWorker.getRegistration(workerScope);
  return worker?.scope === workerScope ? worker : undefined;
}

async function setPush(subscription, enabled) {
  const response = await request('alerts', {
    subscription: {endpoint: subscription.endpoint, keys: subscription.toJSON().keys},
    enabled
  });
  if (!response.ok) throw new Error('Alert settings unavailable');
  return (await response.json()).enabled;
}

async function loadPush(key, current) {
  pushKey = key;
  pushSetting.hidden = !(key && window.isSecureContext && 'serviceWorker' in navigator &&
    'PushManager' in window && 'Notification' in window);
  if (pushSetting.hidden || pushing) return;
  toggle.disabled = true;
  pushStatus.textContent = '';
  try {
    const sub = await (await registration())?.pushManager.getSubscription();
    const enabled = sub ? await setPush(sub, null) : false;
    if (current()) toggle.setAttribute('aria-checked', String(enabled));
  } catch {
    if (current()) pushStatus.textContent = 'Couldn’t check push alerts. Check again to retry.';
    return;
  }
  if (current()) toggle.disabled = Notification.permission === 'denied';
  if (current() && toggle.disabled) pushStatus.textContent = 'Notifications are blocked in this browser.';
}

async function activeWorker(worker) {
  if (worker.active) return;
  const installing = worker.installing || worker.waiting;
  if (!installing) throw new Error('Diagnostics worker unavailable');
  const signal = AbortSignal.timeout(8000);
  await new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), {once: true});
    const state = () => {
      if (installing.state === 'activated') resolve();
      if (installing.state === 'redundant') reject(new Error('Diagnostics worker unavailable'));
    };
    installing.addEventListener('statechange', state, {signal});
    state();
  });
}

async function load() {
  if (!version) {
    status.textContent = 'This tab can’t check incidents. Reopen Wings to try again.';
    return;
  }
  const generation = epoch;
  const attempt = (snapshot = {});
  const current = () => generation === epoch && snapshot === attempt && panel.open;
  refresh.disabled = true;
  status.textContent = 'Checking recent incidents…';
  try {
    const response = await request('snapshot');
    if (!response.ok) throw new Error('Incidents unavailable');
    const result = await response.json();
    if (!current()) return;
    accept(result);
    paint(result.events);
    await loadPush(result.pushKey, current);
  } catch {
    if (current()) {
      list.replaceChildren();
      pushSetting.hidden = true;
      status.textContent = 'Couldn’t load incidents. Check again when connected.';
    }
  } finally {
    if (current()) refresh.disabled = false;
  }
}

export function resetIncidents() {
  epoch++;
  lease = latest = undefined;
  pending.length = 0;
  if (summary) summary.textContent = '';
  closeIncidents();
}

export function closeIncidents() {
  snapshot = undefined;
  if (!panel) return;
  panel.open = false;
  list.replaceChildren();
  status.textContent = '';
  pushSetting.hidden = true;
  refresh.disabled = false;
}

export function openIncidents() {
  if (panel) panel.open = true;
}

export function forgetIncidentDevice() {
  if (!('serviceWorker' in navigator)) return;
  void registration().then(async worker => {
    const sub = await worker?.pushManager.getSubscription();
    await sub?.unsubscribe();
    worker?.active?.postMessage('clear-diagnostics');
  }).catch(() => {});
}

if (panel) {
  refresh.onclick = load;
  panel.addEventListener('toggle', () => {
    if (panel.open) void load();
    else closeIncidents();
  });
  toggle.onclick = async () => {
    if (toggle.disabled || pushing) return;
    pushing = true;
    toggle.disabled = true;
    pushStatus.textContent = '';
    const enabled = toggle.getAttribute('aria-checked') === 'false';
    const generation = epoch;
    try {
      if (enabled && await Notification.requestPermission() !== 'granted') return;
      const worker = enabled ? await navigator.serviceWorker.register('/push-worker.js', {scope: workerScope})
        : await registration();
      let sub = await worker?.pushManager.getSubscription();
      if (enabled && !sub) {
        await activeWorker(worker);
        sub = await worker.pushManager.subscribe({userVisibleOnly: true, applicationServerKey: pushKey});
      }
      if (generation !== epoch) {
        if (enabled) await sub?.unsubscribe();
        return;
      }
      if (sub) await setPush(sub, enabled);
      if (!enabled) worker?.active?.postMessage('clear-diagnostics');
      if (generation === epoch) toggle.setAttribute('aria-checked', String(enabled));
    } catch {
      if (generation === epoch) pushStatus.textContent = 'Couldn’t update push alerts. Try again.';
    } finally {
      pushing = false;
      if (generation === epoch) toggle.disabled = Notification.permission === 'denied';
      if (generation === epoch && toggle.disabled) pushStatus.textContent = 'Notifications are blocked in this browser.';
    }
  };
}
