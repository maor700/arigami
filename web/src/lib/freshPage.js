// After an update the host restarts with a new web page, and an open tab still runs the old one. The tab loads itself
// again then, in every kind of window: the desktop app and an installed web app have no reload button.
import { overlayOpen } from './esc-interrupt.js';
import { getCall } from './call.js';
import { getHandsFree } from './handsfree.js';
import { getState as getVoice } from './voice.js';
import { t } from './i18n.js';
import { dismissToast, toast } from './toast.js';
import { shellInfo } from './shell.js';
import { getState, reloadKeepingDrafts } from './store.js';
import { isVncInputTarget } from './useScreenConnection.js';

/** The name of the page's main file. It has a hash of the content, so another name is another build. Null in development. */
export const entryOf = (text) => /\/assets\/index-[\w-]+\.js/.exec(String(text || ''))?.[0] || null;

const TRIED = 'arigami.freshPage';
const store = (fn) => { try { return fn(window.sessionStorage); } catch { return null; } }; // storage can be off

/** The main file the host serves now, when it is not the one that runs here. */
async function newEntry() {
  const here = entryOf([...document.querySelectorAll('script[src]')].map((s) => s.getAttribute('src')).join(' '));
  if (!here) return null;
  const html = await fetch('/__host/', { cache: 'no-store' }).then((r) => (r.ok ? r.text() : ''), () => '');
  const there = entryOf(html);
  // Loaded for this build before and still the old file: something on the way keeps a copy. Do not go round in circles.
  return there && there !== here && store((s) => s.getItem(TRIED)) !== there ? there : null;
}

const edited = new Set(); // fields the person typed in; what is in them is not kept over a reload
let lastKey = 0;

/** Would a reload now take something away from the person? The text of an unsent message is kept, so it does not count. */
export function pageBusy(now = Date.now()) {
  for (const el of edited) if (!el.isConnected || !(el.value || el.textContent)) edited.delete(el);
  const s = getState();
  return !!(
    now - lastKey < 3000 ||
    edited.size ||
    overlayOpen() ||
    s.screen?.modal ||
    Object.values(s.drafts).some((d) => d.attachments?.length) ||
    getCall().active || getHandsFree().active || getVoice().status !== 'idle' ||
    document.activeElement?.tagName === 'IFRAME'
  );
}

let waiting = null;
/** The host came back from a restart. Load the page again when it has a new one: now, or as soon as the person is free. */
export async function refreshPage({ busy = pageBusy, reload = reloadKeepingDrafts, everyMs = 3000 } = {}) {
  if (waiting) return;
  const entry = await newEntry();
  if (!entry || waiting) return;
  const go = async () => {
    store((s) => s.setItem(TRIED, entry));
    await reload();
    store((s) => s.removeItem(TRIED)); // still here: the person said "not now"
  };
  if (!busy()) return void window.setTimeout(go, 0);
  const note = toast(t('chrome.newVersion'), { ttl: 0, action: { label: t('chrome.reload.ok'), onClick: go } });
  waiting = setInterval(() => {
    if (busy()) return;
    clearInterval(waiting);
    waiting = null;
    dismissToast(note);
    go();
  }, everyMs);
}

export function installFreshPage() {
  window.addEventListener('host:restarted', () => refreshPage());
  document.addEventListener('input', (e) => {
    const el = e.target;
    if (el?.matches?.('textarea, input:not([type=checkbox]):not([type=radio]):not([type=search]), [contenteditable]') && !el.matches('[data-composer]')) edited.add(el);
  }, true);
  window.addEventListener('keydown', (e) => {
    lastKey = Date.now();
    // A browser reloads by itself. The Mac app has no such key.
    const key = e.key === 'F5' || (e.code === 'KeyR' && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey);
    if (!key || !shellInfo() || isVncInputTarget(e.target)) return;
    e.preventDefault();
    reloadKeepingDrafts();
  }, true);
}
