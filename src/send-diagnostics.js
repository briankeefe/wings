const limit = 100;
const outcomes = new Set([
  'unconfirmed',
  'not-sent',
  'submit-error',
  'replied',
  'no-output',
  'reply-error',
  'interrupted'
]);
const checkpoints = ['optimistic', 'dispatch', 'response', 'first', 'rendered'];
const rows = () => IDBKeyRange.lowerBound(0, true);
let opening;

function openDatabase() {
  return (opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('wings-send-diagnostics', 1);
    request.onupgradeneeded = () =>
      request.result.createObjectStore('sends', {autoIncrement: true});
    request.onerror = () => reject(request.error);
    request.onblocked = () =>
      reject(new Error('Send timing storage is blocked.'));
    request.onsuccess = () => resolve(request.result);
  }));
}

async function transaction(mode, run) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('sends', mode);
    const store = tx.objectStore('sends');
    let value;
    tx.oncomplete = () => resolve(value);
    tx.onabort = () => reject(tx.error);
    const current = store.get(0);
    current.onsuccess = () =>
      run(store, current.result, result => (value = result));
  });
}

async function storageScope(scope) {
  // Partition without storing the verified account, profile path or origin.
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(scope)
  );
  return Array.from(new Uint8Array(digest), byte =>
    byte.toString(16).padStart(2, '0')
  ).join('');
}

function clean(row) {
  const sample = {
    outcome: outcomes.has(row?.outcome) ? row.outcome : 'unconfirmed'
  };
  for (const stage of checkpoints) {
    const value = row?.[stage];
    if (Number.isFinite(value) && value >= 0) sample[stage] = value;
  }
  return sample;
}

export class SendDiagnostics {
  #scope;
  #partition;
  #writeFailed;
  #attempts = new Map();

  use(scope, erase = false) {
    if (scope === this.#scope && !erase) return;
    const previous = this.#partition;
    this.#attempts.clear();
    this.#scope = scope;
    const selected =
      scope &&
      storageScope(scope)
        .then(async key => {
          // A slow scope switch must not select a partition after sign-out.
          if (this.#partition !== selected) return;
          await transaction('readwrite', (store, current) => {
            if (this.#partition !== selected || current === key) return;
            store.clear();
            store.put(key, 0);
          });
          return key;
        })
        .catch(() => undefined);
    this.#partition = selected;
    if (erase)
      return (async () => {
        const key = await previous;
        await transaction('readwrite', (store, current) => {
          if (!this.#scope && (!key || current === key)) store.clear();
        });
      })().catch(() => {});
  }

  async #work(partition, mode, run) {
    const key = await partition;
    if (!key || partition !== this.#partition) return;
    return transaction(mode, (store, current, result) => {
      if (partition === this.#partition && current === key) run(store, result);
    }).catch(() => {
      if (mode === 'readwrite') this.#writeFailed = partition;
    });
  }

  start(id, start) {
    const partition = this.#partition;
    if (!partition) return;
    const sample = {outcome: 'unconfirmed'};
    const key = this.#work(partition, 'readwrite', (store, result) => {
      const add = store.add(clean(sample));
      add.onsuccess = () => {
        result(add.result);
        const count = store.count(rows());
        count.onsuccess = () => {
          if (count.result <= limit) return;
          const oldest = store.openKeyCursor(rows());
          oldest.onsuccess = () => store.delete(oldest.result.primaryKey);
        };
      };
    });
    let queued = false;
    const save = () => {
      if (queued || this.#attempts.get(id) !== attempt) return;
      queued = true;
      setTimeout(async () => {
        queued = false;
        const entry = await key;
        if (entry === undefined || this.#attempts.get(id) !== attempt) return;
        await this.#work(partition, 'readwrite', store => {
          const existing = store.getKey(entry);
          existing.onsuccess = () => {
            // Clear and retention are final, even for another tab's in-flight send.
            if (existing.result !== undefined) store.put(clean(sample), entry);
          };
        });
      }, 0);
    };
    const attempt = {
      mark(stage, now = performance.now()) {
        if (sample[stage] === undefined && now >= start) {
          sample[stage] = now - start;
          save();
        }
      },
      get dispatched() {
        return sample.dispatch !== undefined;
      },
      finish(outcome) {
        if (
          sample.outcome === 'unconfirmed' ||
          sample.outcome === 'submit-error'
        ) {
          sample.outcome = outcome;
          save();
        }
      }
    };
    if (this.#attempts.size === limit)
      this.#attempts.delete(this.#attempts.keys().next().value);
    this.#attempts.set(id, attempt);
    return attempt;
  }

  get(id) {
    return this.#attempts.get(id);
  }

  get writeFailed() {
    return Boolean(this.#partition && this.#writeFailed === this.#partition);
  }

  read() {
    return this.#work(this.#partition, 'readonly', (store, result) => {
      const request = store.getAll(rows(), limit);
      request.onsuccess = () => result(request.result.map(clean));
    });
  }

  async clear() {
    this.#attempts.clear();
    const partition = this.#partition;
    const cleared = await this.#work(
      partition,
      'readwrite',
      (store, result) => {
        store.delete(rows());
        result(true);
      }
    );
    if (cleared && this.#writeFailed === partition)
      this.#writeFailed = undefined;
    return cleared;
  }
}

export const timingStages = [
  ['Outgoing bubble', null, 'optimistic'],
  ['Before dispatch', null, 'dispatch'],
  ['Submit round trip', 'dispatch', 'response'],
  ['Wait for reply text', 'dispatch', 'first'],
  ['Render reply', 'first', 'rendered'],
  ['Send to rendered reply', null, 'rendered']
];

export function elapsed(sample, from, to) {
  const start = from === null ? 0 : sample[from];
  const end = sample[to];
  if (end >= start) return end - start;
}

export function summarize(samples, from, to) {
  const values = samples
    .map(row => elapsed(row, from, to))
    .filter(value => value !== undefined)
    .sort((a, b) => a - b);
  const count = values.length;
  if (!count) return {count};
  return {
    count,
    median: (values[(count - 1) >> 1] + values[count >> 1]) / 2,
    p95: values[Math.ceil(count * 0.95) - 1]
  };
}

const outcomeLabels = {
  unconfirmed: 'No completion observed',
  'not-sent': 'Not dispatched',
  'submit-error': 'Submit error',
  replied: 'Reply received',
  'no-output': 'Completed without text',
  'reply-error': 'Reply error',
  interrupted: 'Interrupted'
};

function duration(ms) {
  if (ms === undefined) return 'Not measured';
  if (ms < 1) return '<1 ms';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function overview(samples) {
  const table = element('table');
  table.setAttribute('aria-label', 'Send latency by stage');
  const heading = table.createTHead().insertRow();
  for (const label of ['Stage', 'Median', 'p95', 'Samples']) {
    const cell = element('th', label);
    cell.scope = 'col';
    heading.append(cell);
  }
  const body = table.createTBody();
  for (const [stage, from, to] of timingStages) {
    const {median, p95, count} = summarize(samples, from, to);
    const row = body.insertRow();
    const cell = element('th', stage);
    cell.scope = 'row';
    row.append(cell);
    row.insertCell().textContent = count ? duration(median) : '–';
    row.insertCell().textContent = count ? duration(p95) : '–';
    row.insertCell().textContent = count;
  }
  return table;
}

function attemptList(entries) {
  const list = element('ul');
  for (const {sample, number, observed} of entries) {
    const item = element('li');
    const details = element('details');
    const label = `Send ${number} · ${outcomeLabels[sample.outcome]}`;
    details.append(
      element('summary', observed ? `${label} · ${duration(observed)}` : label)
    );
    if (sample.first < sample.response)
      details.append(
        element('p', 'Reply text arrived before the submit response.')
      );
    const stages = element('dl');
    for (const [label, from, to] of timingStages)
      stages.append(
        element('dt', label),
        element('dd', duration(elapsed(sample, from, to)))
      );
    details.append(stages);
    item.append(details);
    list.append(item);
  }
  return list;
}

export function setupSendDiagnostics(panel, history) {
  const status = panel.querySelector('#send-diagnostics-status');
  const report = panel.querySelector('#send-diagnostics-report');
  const clear = panel.querySelector('#clear-send-timings');
  const confirm = panel.querySelector('#confirm-clear-send-timings');
  const submit = confirm.querySelector('[data-action="clear"]');
  const cancel = confirm.querySelector('[data-action="cancel"]');
  let revision = 0;
  let snapshot;

  function close() {
    revision++;
    panel.open = false;
    confirm.hidden = true;
    clear.hidden = !report.hasChildNodes();
  }
  function reset() {
    close();
    snapshot = undefined;
    clear.hidden = true;
    report.replaceChildren();
    status.textContent = '';
  }

  async function refresh(cleared) {
    if (!panel.open) return;
    const read = ++revision;
    const samples = await history.read();
    if (!panel.open || read !== revision) return;
    const next = JSON.stringify([samples, history.writeFailed, cleared]);
    if (snapshot === next) return;
    snapshot = next;
    report.replaceChildren();
    clear.hidden = !samples?.length;
    if (cleared === false) status.textContent = 'Couldn’t clear send timings.';
    else if (!samples)
      status.textContent =
        'Send timings are unavailable. Check sign-in and browser storage.';
    else if (!samples.length)
      status.textContent = cleared
        ? 'Send timings cleared.'
        : history.writeFailed
          ? 'Couldn’t save send timings in this browser.'
          : 'No send timings yet. Send a message to start.';
    else
      status.textContent = `${samples.length} of 100 sends saved on this device.`;
    if (!samples?.length) return;
    const entries = samples
      .map((sample, i) => ({
        sample,
        number: i + 1,
        observed: Math.max(0, ...checkpoints.map(stage => sample[stage] ?? 0))
      }))
      .reverse();
    const slowest = [...entries]
      .sort((a, b) => b.observed - a.observed)
      .filter(entry => entry.observed > 0)
      .slice(0, 3);
    const recent = element('details');
    recent.append(element('summary', 'Recent sends'), attemptList(entries));
    report.append(
      overview(samples),
      ...(history.writeFailed
        ? [element('p', 'Some send timings couldn’t be saved in this browser.')]
        : []),
      element(
        'p',
        'Before dispatch includes local prep, uploads and checks. The submit round trip includes the network, Wings proxy and Hermes admission. Waiting for text can overlap that round trip. Render ends when Wings mounts the text in Chat, not when the browser paints it. Missing stages don’t count.'
      ),
      element('h4', 'Longest observed waits'),
      attemptList(slowest),
      recent
    );
  }

  panel.ontoggle = () => {
    if (panel.open) void refresh();
    else close();
  };
  clear.onclick = () => {
    confirm.hidden = false;
    clear.hidden = true;
    cancel.focus();
  };
  cancel.onclick = () => {
    confirm.hidden = true;
    clear.hidden = false;
    clear.focus();
  };
  submit.onclick = async () => {
    const read = revision;
    submit.disabled = true;
    const cleared = await history.clear();
    submit.disabled = false;
    if (!panel.open || revision !== read) return;
    confirm.hidden = true;
    panel.querySelector('summary').focus();
    void refresh(cleared === true);
  };
  return {close, reset, refresh};
}
