// The navigation carries the build that served this document, not the build at probe time.
const build = performance.getEntriesByType('navigation')[0]?.serverTiming?.find(
  item => item.name === 'wings'
)?.description;
const version = /^([0-9a-f]{16})\.[0-9a-f]{32}$/.exec(build)?.[1];
const route = '/api/diagnostics';
const allowedSources = new Set([
  'appearance.js', 'channels-view.js', 'hermes-client.js', 'photo.js',
  'push-settings.js', 'recent-history-worker.js', 'reply-markdown.mjs',
  'send-diagnostics.js', 'topic-cache.js', 'topic-read-queue.js', 'ui.js',
  'voice.js', 'voice-live.js', 'voice-wave.js'
]);
const pending = [];
let lease, flushTimer, flushing, checking, epoch = 0, pendingSince;
let counts, woke = -Infinity;

export const incidentId = () => crypto.randomUUID?.();

function request(action, fields) {
  return fetch(route, {
    method: 'POST',
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    headers: {'Content-Type': 'application/json'},
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({action, build: version ? build : null, ...fields})
  });
}

function schedule(delay = 1200) {
  if (flushTimer === undefined && (pending.length || counts))
    flushTimer = setTimeout(flush, delay);
}

export function attempt(name) {
  const generation = epoch;
  return outcome => {
    if (generation !== epoch || typeof window === 'undefined' || !navigator.onLine) return;
    if (!counts && !pending.length) pendingSince = performance.now();
    const results = ((counts ??= {})[name] ??= {});
    results[outcome] = Math.min(65535, (results[outcome] ?? 0) + 1);
    schedule(30000);
  };
}

export function reportDrop(trace, code, calls) {
  const state = document.hidden ? 'hidden' :
    performance.now() - woke < 15000 ? 'recent-wake' : 'active';
  const affected = {};
  for (const {method} of calls.values())
    affected[method] = Math.min(255, (affected[method] ?? 0) + 1);
  reportIncident('socket-disconnected', 'socket', trace, {
    state, code: code >= 1000 && code <= 1015 ? code : 0, affected
  });
  for (const [id, {method}] of calls) {
    if (method === 'prompt.submit') {
      reportIncident('rpc-disconnected', method, id);
      break;
    }
  }
}

export function reportIncident(kind, operation, trace, frames) {
  if (!navigator.onLine || (operation !== 'script' && !trace)) return;
  if (pending.length === 16) return;
  if (!pending.length) {
    pendingSince = performance.now();
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
  pending.push({kind, operation, trace, frames});
  schedule();
}

export function resetIncidents() {
  epoch++;
  lease = undefined;
  clearTimeout(flushTimer);
  flushTimer = undefined;
  pending.length = 0;
  counts = undefined;
}

function check() {
  if (!navigator.onLine || document.hidden) return;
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
        if (generation === epoch) {
          if (lease && result.lease !== lease) resetIncidents();
          lease = result.lease;
        }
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
  if (flushing || (!pending.length && !counts)) return;
  if (performance.now() - pendingSince > 120000) {
    pending.length = 0;
    counts = undefined;
    return;
  }
  if (!navigator.onLine) return; // The next online event schedules another attempt.
  const generation = epoch;
  flushing = true;
  let retry = false;
  try {
    if (!lease) await check();
    if (generation !== epoch || (!pending.length && !counts)) return;
    if (!lease) {
      retry = true;
      return;
    }
    // Never retry counters after ambiguous delivery. Keep incident retries
    // trace-deduplicated and leave room for grouped socket metadata.
    const events = pending.slice(0, 4);
    const batch = counts;
    counts = undefined;
    const response = await request('report', {lease, events, counts: batch});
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
  const finish = operation === 'identity' ? attempt('identity') : undefined;
  trace ??= incidentId();
  const headers = new Headers(options.headers);
  if (trace) headers.set('X-Wings-Trace', trace);
  if (version) headers.set('X-Wings-Build', build);
  return fetch(input, {...options, headers}).then(response => {
    finish?.(response.ok ? 'ok' : 'failed');
    if (response.status >= 500 && !(operation === 'voice-session' && response.status === 503))
      reportIncident('http-failed', operation, trace);
    return response;
  }, error => {
    const reason = options.signal?.aborted ? options.signal.reason : undefined;
    finish?.(reason?.name === 'TimeoutError' || error?.name === 'TimeoutError'
      ? 'timeout' : options.signal?.aborted || error?.name === 'AbortError' ? 'cancelled' : 'network');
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

if (typeof window !== 'undefined') {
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
  window.addEventListener('online', recheck);
  window.addEventListener('pageshow', recheck);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      woke = performance.now();
      recheck();
    } else if (counts && lease) {
      clearTimeout(flushTimer);
      void flush();
    }
  });
}
