/* Tab favicon marker: while a grant is on, the tab's own icon is
 * swapped for a triangle (amber = reading, red = management). The
 * injected part owns exactly one <link> in the page head and restores
 * the original icon when the grant ends. */

const TAB_ICON_READ = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" ' +
  'viewBox="0 0 16 16">' +
  '<path d="M8 1.5 15 14H1Z" fill="#f59e0b" stroke="#92400e" ' +
  'stroke-width="1" stroke-linejoin="round"/>' +
  '<path d="M8 5.8v4.2" stroke="#1a1a1a" stroke-width="1.7" ' +
  'stroke-linecap="round"/>' +
  '<circle cx="8" cy="12.1" r="0.95" fill="#1a1a1a"/></svg>');
const TAB_ICON_CONTROL = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" ' +
  'viewBox="0 0 16 16">' +
  '<path d="M8 1.5 15 14H1Z" fill="#dc2626" stroke="#7f1d1d" ' +
  'stroke-width="1" stroke-linejoin="round"/>' +
  '<path d="M8 5.8v4.2" stroke="#ffffff" stroke-width="1.7" ' +
  'stroke-linecap="round"/>' +
  '<circle cx="8" cy="12.1" r="0.95" fill="#ffffff"/></svg>');

/* Runs in the granted tab's top document only. Holds a private
 * runtime port; the background posts {mode, original} and the owned
 * link follows it. Everything is best effort and in memory only. */
function connectTabIcon(expectedOrigin, readIcon, controlIcon) {
  const FALLBACK = 'chrome://global/skin/icons/defaultFavicon.svg';
  if (location.origin !== expectedOrigin || !document.head ||
      document.readyState !== 'complete' ||
      globalThis.__ftmTabIconPort) {
    return false;
  }
  const port = browser.runtime.connect({ name: 'ftm-tab-icon' });
  globalThis.__ftmTabIconPort = port;
  let link = null;
  let timer = 0;
  let restoring = false;
  let original = FALLBACK;

  function show(mode) {
    if (timer) { clearTimeout(timer); timer = 0; }
    restoring = false;
    if (!link) {
      link = document.createElement('link');
      link.rel = 'icon';
      link.type = 'image/svg+xml';
      document.head.appendChild(link);
    }
    link.href = mode === 'control' ? controlIcon : readIcon;
  }
  function restore() {
    /* Firefox observes the favicon change asynchronously: remove our
     * link right away and the marker would stick as the last icon it
     * saw. Point the link back at the original first and give the
     * browser a beat to notice before the element goes. */
    if (!link || restoring) return;
    restoring = true;
    link.href = original;
    timer = setTimeout(() => {
      timer = 0;
      restoring = false;
      if (link) { link.remove(); link = null; }
    }, 350);
  }
  function teardown() {
    if (timer) { clearTimeout(timer); timer = 0; }
    restoring = false;
    if (link) { link.remove(); link = null; }   // never into BFCache
    if (globalThis.__ftmTabIconPort === port) {
      globalThis.__ftmTabIconPort = null;
    }
    try { port.disconnect(); } catch (e) {}
  }
  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (typeof msg.original === 'string' && msg.original &&
        msg.original !== readIcon && msg.original !== controlIcon) {
      original = msg.original;
    }
    if (msg.mode === 'read' || msg.mode === 'control') {
      show(msg.mode);
    } else if (msg.mode === null) {
      restore();
    }
  });
  globalThis.addEventListener('pagehide', teardown, { once: true });
  port.onDisconnect.addListener(() => {
    if (globalThis.__ftmTabIconPort === port) {
      globalThis.__ftmTabIconPort = null;
    }
    restore();
  });
  return true;
}
