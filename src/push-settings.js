import {incidentFetch} from './incident-client.js';

const section = document.querySelector('#notifications');
const switches = section.querySelectorAll('[role="switch"]');
const status = document.querySelector('#notification-status');
const off = {scheduled: false, replies: false, previews: false};
let registration,
  publicKey,
  previewAvailable = false,
  settings = off,
  busy = false;

async function request(action, subscription) {
  const response = await incidentFetch('notifications', '/api/notifications', {
    method: 'POST',
    cache: 'no-store',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({...subscription, action}),
    signal: AbortSignal.timeout(10000)
  });
  if (response.status === 404 && action === 'key') return null;
  if (!response.ok) throw new Error('Notification settings unavailable');
  return response.json();
}

export function clearPreviews() {
  const clear = worker => worker?.active?.postMessage('clear-previews');
  if (registration) clear(registration);
  else
    navigator.serviceWorker
      ?.getRegistration()
      .then(clear)
      .catch(() => {});
}

function paint(message = '') {
  const denied = window.Notification?.permission === 'denied';
  const showPreviews = previewAvailable || settings.previews;
  const canPreview =
    previewAvailable && (settings.replies || settings.scheduled);
  document.querySelector('#notification-previews-label').hidden = !showPreviews;
  document.querySelector('#notification-note').textContent = showPreviews
    ? 'Previews can show message text on this device’s lock screen.'
    : 'Alerts don’t include message or report text.';
  for (const control of switches) {
    const enabled = !!settings[control.dataset.kind];
    const preview = control.dataset.kind === 'previews';
    if (preview) control.hidden = !showPreviews;
    control.disabled =
      !registration || (!enabled && (denied || (preview && !canPreview)));
    control.setAttribute('aria-checked', String(enabled));
    control.setAttribute('aria-disabled', String(busy || control.disabled));
  }
  status.textContent =
    message ||
    (denied ? 'Notifications are blocked in your browser settings.' : '');
}

export async function loadPushSettings() {
  if (busy) return;
  busy = true;
  paint();
  let message = '';
  try {
    const configuration = await request('key');
    section.hidden = !configuration;
    if (!configuration) return;
    previewAvailable = configuration.previewAvailable === true;
    if (
      !(
        'serviceWorker' in navigator &&
        'PushManager' in window &&
        'Notification' in window
      )
    ) {
      message =
        'Not available in this browser. On iPhone or iPad, open Wings from your Home Screen.';
      return;
    }
    publicKey = Uint8Array.from(
      atob(configuration.publicKey.replace(/-/g, '+').replace(/_/g, '/')),
      c => c.charCodeAt(0)
    );
    await navigator.serviceWorker.register('/push-worker.js');
    registration = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise((_, reject) => setTimeout(reject, 8000))
    ]);
    const sub = await registration.pushManager.getSubscription();
    settings = sub ? await request('status', sub.toJSON()) : off;
  } catch {
    registration = undefined;
    section.hidden = false;
    message = 'Could not check notifications. Reopen Settings to try again.';
  } finally {
    busy = false;
    paint(message);
  }
}

for (const control of switches)
  control.onclick = async () => {
    if (busy || !registration || control.disabled) return;
    const kind = control.dataset.kind,
      enabled = !settings[kind];
    busy = true;
    paint();
    let error = '';
    try {
      let sub = await registration.pushManager.getSubscription();
      if (!sub && kind === 'previews')
        throw new Error('Subscription unavailable');
      if (!sub && enabled) {
        sub = await registration.pushManager.subscribe({
          applicationServerKey: publicKey,
          userVisibleOnly: true
        });
      }
      settings = sub
        ? await request('set', {...sub.toJSON(), kind, enabled})
        : off;
      if (!enabled) clearPreviews();
      if (sub && !settings.scheduled && !settings.replies)
        await sub.unsubscribe();
    } catch {
      if (Notification.permission !== 'denied')
        error = 'Could not update notifications. Try again.';
    } finally {
      busy = false;
      paint(error);
    }
  };
