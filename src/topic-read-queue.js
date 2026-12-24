const prefix = 'channels.pending-topic-reads.v1/';
const fenceKey = `${prefix}fence`;
const lifetime = 24 * 60 * 60 * 1000;
export const pendingReadLimit = 256;
const receiptId =
  /^(?:topic-[a-f0-9]{32}|local-[a-f0-9]{64})\/(?:[a-f0-9]{32}|reply:[1-9][0-9]{0,18})$/;
const storedId = /^(?:initial|[a-f0-9]{32})\/[a-f0-9]{64}\/(.+)$/;

export const newPendingRead = (id, event) =>
  receiptId.test(`${id}/${event}`)
    ? {id, event, expires: Date.now() + lifetime}
    : undefined;

function epoch() {
  return localStorage.getItem(fenceKey) ?? 'initial';
}

function keys() {
  return Object.keys(localStorage).filter(
    key => key.startsWith(prefix) && key !== fenceKey
  );
}

function expiry(key, now) {
  const value = Number(localStorage.getItem(key));
  return Number.isSafeInteger(value) && value > now && value <= now + lifetime
    ? value
    : 0;
}

function prune(fence) {
  const now = Date.now();
  const live = [];
  const snapshot = keys();
  if (epoch() !== fence) return live;
  for (const key of snapshot) {
    const suffix = key.slice(prefix.length);
    const match = storedId.exec(suffix);
    const expires = expiry(key, now);
    if (
      !suffix.startsWith(`${fence}/`) ||
      !receiptId.test(match?.[1]) ||
      !expires
    )
      localStorage.removeItem(key);
    else live.push([key, expires]);
  }
  if (live.length > pendingReadLimit) {
    live.sort((a, b) => a[1] - b[1]);
    for (const [key] of live.splice(0, live.length - pendingReadLimit))
      localStorage.removeItem(key);
  }
  return live;
}

export async function openPendingReads(scope) {
  try {
    const fence = epoch();
    if (!/^(?:initial|[a-f0-9]{32})$/.test(fence)) return;
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(scope)
    );
    const hash = [...new Uint8Array(digest)]
      .map(n => n.toString(16).padStart(2, '0'))
      .join('');
    const base = `${prefix}${fence}/${hash}/`;
    return {
      matches: key => !key || key === fenceKey || key.startsWith(base),
      fenced() {
        try {
          return fence !== epoch();
        } catch {
          return false;
        }
      },
      load() {
        try {
          if (this.fenced()) return [];
          return prune(fence)
            .filter(([key]) => key.startsWith(base))
            .map(([key, expires]) => {
              const [id, event] = key.slice(base.length).split('/');
              return {id, event, expires, key};
            });
        } catch {}
      },
      save(read) {
        try {
          if (this.fenced()) return;
          const key = `${base}${read.id}/${read.event}`;
          const expires = expiry(key, Date.now()) || read.expires;
          localStorage.setItem(key, String(expires));
          if (this.fenced()) {
            localStorage.removeItem(key);
            return;
          }
          if (localStorage.length > pendingReadLimit) prune(fence);
          read.key = key;
          read.expires = expires;
        } catch {}
      }
    };
  } catch {}
}

export function storedReadExists({key, expires}) {
  if (!key) return true;
  try {
    return expiry(key, Date.now()) === expires;
  } catch {
    return true;
  }
}

export function removeStoredRead(read) {
  if (!read.key) return;
  try {
    if (localStorage.getItem(read.key) === String(read.expires))
      localStorage.removeItem(read.key);
  } catch {}
}

export function purgePendingReads() {
  // Fence old pages before removing receipts. If quota blocks the fence, free
  // the queue's own keys and try once more. Storage denial is best effort.
  const fence = crypto.randomUUID?.().replaceAll('-', '');
  try {
    try {
      if (fence) localStorage.setItem(fenceKey, fence);
    } catch {}
    for (const key of keys()) localStorage.removeItem(key);
    if (fence && epoch() !== fence) localStorage.setItem(fenceKey, fence);
  } catch {}
}
