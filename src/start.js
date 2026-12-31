import './ui.js';

// Chromium can defer :active on touch until release. Paint the actual
// contact without replacing native button activation or gesture handling.
const root = document.documentElement;
let pressed, contact;
function clearTouchPress() {
  pressed?.removeAttribute('data-touch-pressed');
  pressed = null;
}
document.addEventListener('pointerdown', event => {
  if (!event.isPrimary || event.button !== 0) return;
  clearTouchPress();
  const touch = event.pointerType === 'touch';
  root.toggleAttribute('data-touch-controls', touch);
  if (!touch) return;
  pressed = event.target.closest(
    'button.control-feedback:enabled:not([aria-disabled="true"])'
  );
  if (pressed) {
    contact = event.pointerId;
    pressed.toggleAttribute('data-touch-pressed', true);
  }
});
document.addEventListener('pointermove', event => {
  if (event.pointerType === 'mouse')
    root.removeAttribute('data-touch-controls');
});
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  document.addEventListener(type, event => {
    if (event.pointerId === contact) clearTouchPress();
  });
}
for (const type of ['blur', 'hashchange', 'pagehide'])
  window.addEventListener(type, clearTouchPress);
// Route pushes can keep the same document without dispatching hashchange.
window.navigation?.addEventListener('navigate', event => {
  if (event.destination.url !== location.href) clearTouchPress();
});
