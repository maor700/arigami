// The child of hidden-browser.test.ts: a real Chrome through the host's own modules, no host.
const out: any = {};
const chrome = await import('../server/lib/chrome.js');
const actions = await import('../server/lib/browser-actions.js');
const cdp = await import('../server/lib/chrome-cdp.js');
const dialogs = await import('../server/lib/hidden-dialogs.js');
const cast = await import('../server/screencast.js');
const state = await import('../server/state.js');
const { pickDriver } = await import('../server/lib/screen-driver.js');
const http = await import('node:http');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PAGES: Record<string, string> = {
  '/one': `<title>one</title><body style="margin:0"><input id=i style="position:absolute;left:0;top:0;width:200px;height:40px">
    <button onclick="alert('hi')">Warn</button><button onclick="window.said=confirm('sure?')">Ask</button><a href="/two" target="_blank">Other</a>`,
  '/two': '<title>two</title>two',
  '/three': '<title>three</title>three',
};
const web = http.createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end(`<style>button,a{margin-top:80px;display:inline-block}</style>${PAGES[q.url!] || ''}`); });
await new Promise<void>((r) => web.listen(0, '127.0.0.1', () => r()));
web.on('upgrade', cast.handleUpgrade);
const base = `http://127.0.0.1:${(web.address() as any).port}`;

const until = async <T>(fn: () => T | Promise<T>, ms = 6000): Promise<T> => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v || Date.now() - t0 > ms) return v;
    await sleep(50);
  }
};
try {
  const s = state.createSession({ title: 't', cwd: '/tmp' } as any);
  const id = s.id;
  const told: boolean[] = [];
  chrome.onBrowserChange((sid, b) => {
    told.push(b.open);
    if (b.open && b.hidden) dialogs.watchDialogs(sid);
    else dialogs.unwatchDialogs(sid);
  });
  out.args = (await pickDriver().browserLaunch(id)).extraArgs;
  const { screenshot, ...opened } = await actions.open(id, `${base}/one`);
  out.opened = opened;
  out.shot = !!screenshot;
  out.desktopOn = (await import('../server/lib/config.js')).cfg.screen.enabled;
  out.state = chrome.browserState(id);

  const ws = new WebSocket(`${base.replace('http', 'ws')}/__screencast?session=${id}`);
  let page: any = null, frame: any = null, closed = false;
  ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); if (m.type === 'page') page = m; if (m.type === 'frame') frame = m; };
  ws.onclose = () => { closed = true; };
  await until(() => frame && page);
  out.frame = frame && { width: frame.width, height: frame.height };
  out.page = page;
  const say = (m: any) => ws.send(JSON.stringify(m));
  for (const action of ['down', 'up']) say({ type: 'mouse', action, x: 20, y: 20, button: 'left', clickCount: 1 });
  say({ type: 'text', text: 'hello' });
  out.typed = await until(() => cdp.pageEvaluate(id, 'document.getElementById("i").value'));

  out.alert = await actions.click(id, { text: 'Warn' });
  const ask = async (acceptDialog: boolean) => ({ dialogs: (await actions.click(id, { text: 'Ask', acceptDialog })).dialogs, said: await cdp.pageEvaluate(id, 'window.said') });
  out.confirmNo = await ask(false);
  out.confirmYes = await ask(true);

  await actions.click(id, { text: 'Other' });
  out.newTab = await until(() => page.title === 'two' && 'two') || page.title;
  const two = await cdp.frontPage(id);
  await fetch(`http://127.0.0.1:${cdp.cdpPort(id)}/json/close/${two.id}`);
  out.closedTab = await until(() => page.title === 'one' && 'one') || page.title;
  await sleep(300);
  say({ type: 'nav', action: 'go', url: `${base}/three` });
  out.went = await until(() => page.title === 'three' && 'three') || page.title;
  await sleep(300);
  say({ type: 'nav', action: 'back' });
  out.back = await until(() => page.title === 'one' && 'one') || page.title;

  // The view and the dialog watcher hold DevTools connections all along: they must not count as use.
  chrome.touch(id);
  const stop = chrome.startIdleCloser(() => false, (x) => cdp.cdpPort(x), chrome.cdpActivity, 400);
  await sleep(1200);
  const whileUsed = chrome.isChromeRunning(id);
  await until(() => !chrome.isChromeRunning(id), 12_000);
  await sleep(300);
  stop();
  out.idle = { whileUsed, after: chrome.isChromeRunning(id), told: told.at(-1) === false, socketClosed: await until(() => closed, 18_000) };
  chrome.closeChrome(id, 'test over');
} catch (e) {
  out.error = String((e as Error)?.stack || e);
}
console.log('RESULT ' + JSON.stringify(out));
process.exit(0);
