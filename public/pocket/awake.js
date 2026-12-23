// Keeps the phone's screen from sleeping (the Screen Wake Lock) for as long as the page wants it to.

/** Whether this browser can. On iPhones before iOS 18.4 it does nothing in an app opened from the Home Screen. */
export function canStayAwake(nav = navigator) {
  if (!nav.wakeLock) return false;
  const ios = /(?:iPhone|CPU) OS (\d+)_(\d+)/.exec(nav.userAgent ?? '');
  return !(ios && nav.standalone === true && Number(ios[1]) * 100 + Number(ios[2]) < 1804);
}

/**
 * `wanted()` says whether the screen should stay on now. Call the returned check() whenever that may have changed,
 * and now and then: the browser refuses while the battery is low, and lets go when the page is hidden.
 */
export function stayAwake(wanted, onChange = () => {}) {
  let lock = null;
  let asking = false;
  const letGo = () => {
    const l = lock;
    lock = null; // at once, so a new one can be asked for before this one has finished closing
    l?.release().catch(() => {});
  };
  async function check() {
    if (!wanted()) {
      if (lock) { letGo(); onChange(); }
      return;
    }
    if (lock || asking || document.hidden || !canStayAwake()) return;
    asking = true;
    try {
      const l = await navigator.wakeLock.request('screen');
      if (!l.released) {
        lock = l;
        l.addEventListener('release', () => { if (lock === l) { lock = null; onChange(); } });
      }
    } catch { /* refused: battery saver, or not allowed here */ }
    asking = false;
    if (lock && !wanted()) letGo();
    onChange();
  }
  document.addEventListener('visibilitychange', check);
  return { check, get on() { return lock !== null; } };
}
