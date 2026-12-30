// A hidden browser (screen-driver-native.ts) shows its alert / confirm / prompt boxes to nobody, and an open one freezes
// the page for good. So the host answers them: an alert and a "leave this page?" are accepted, a confirm or a prompt is
// dismissed unless the agent asked to accept (browser_click's accept_dialog). What was asked is told to the agent with
// the click that caused it.
import { cdpPort } from './chrome-cdp.js';
import { addHostClient, browserState } from './chrome.js';

export interface SeenDialog { type: string; message: string; answer: 'accepted' | 'dismissed' }

const accept = new Set<string>();
const seen = new Map<string, SeenDialog[]>();
const watched = new Map<string, () => void>();

/** While on, a confirm or a prompt of this session's page is accepted. */
export function answerDialogs(sessionId: string, on: boolean): void {
  if (on) accept.add(sessionId);
  else accept.delete(sessionId);
}
export function takeDialogs(sessionId: string): SeenDialog[] {
  const list = seen.get(sessionId) || [];
  seen.delete(sessionId);
  return list;
}

/** The answer to one box. Pure. */
export function answerFor(type: string, accepting: boolean): boolean {
  return type === 'alert' || type === 'beforeunload' || accepting;
}

export function unwatchDialogs(sessionId: string): void {
  watched.get(sessionId)?.();
}

/** Answer the boxes of every tab of this session's hidden browser until it ends. */
export function watchDialogs(sessionId: string): void {
  unwatchDialogs(sessionId);
  let ws: WebSocket | null = null;
  let stopped = false;
  let paused = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const forget = addHostClient(sessionId, {
    pause() { paused = true; ws?.close(); },
    resume() { paused = false; void connect(); },
  });
  const stop = () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    forget();
    ws?.close();
    seen.delete(sessionId);
    if (watched.get(sessionId) === stop) watched.delete(sessionId);
  };
  watched.set(sessionId, stop);

  const again = () => {
    if (stopped || paused) return;
    if (!browserState(sessionId).open) return stop();
    timer = setTimeout(() => void connect(), 250);
  };
  async function connect(): Promise<void> {
    if (stopped || paused || ws) return;
    const port = cdpPort(sessionId);
    if (!port) return again(); // still starting
    let url: string;
    try {
      url = ((await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) })).json()) as any).webSocketDebuggerUrl;
    } catch {
      return again();
    }
    if (stopped || paused || ws) return;
    const w = new WebSocket(url);
    ws = w;
    let id = 1;
    const send = (method: string, params: Record<string, unknown>, target?: string) => {
      try { w.send(JSON.stringify({ id: id++, method, params, ...(target ? { sessionId: target } : {}) })); } catch {}
    };
    w.onopen = () => send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'page' }] });
    w.onmessage = (ev) => {
      let m: any;
      try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.method === 'Target.attachedToTarget') send('Page.enable', {}, m.params.sessionId);
      if (m.method !== 'Page.javascriptDialogOpening') return;
      const type = String(m.params?.type || 'alert');
      const yes = answerFor(type, accept.has(sessionId));
      send('Page.handleJavaScriptDialog', { accept: yes }, m.sessionId);
      const list = seen.get(sessionId) || [];
      if (list.length < 5) list.push({ type, message: String(m.params?.message || '').slice(0, 300), answer: yes ? 'accepted' : 'dismissed' });
      seen.set(sessionId, list);
    };
    w.onclose = w.onerror = () => {
      if (ws !== w) return;
      ws = null;
      again();
    };
  }
  void connect();
}
