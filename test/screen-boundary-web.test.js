// A screen that does not load, or that breaks, takes only its own place: the rail and the open session stay, and the
// screen can be tried again.
import { test, expect, beforeAll, beforeEach } from 'bun:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cockpit, inFreshProcess } from './_cockpit-dom.js';

if (inFreshProcess(import.meta.url, 'screen boundary')) {
  const web = (f) => path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web', f);
  let p, React, createRoot, Boundary, lazyScreen, root, mount;
  let reloads = 0;
  beforeAll(async () => {
    p = await cockpit();
    React = (await import(web('node_modules/react/index.js'))).default;
    ({ createRoot } = await import(web('node_modules/react-dom/client.js')));
    ({ default: Boundary, lazyScreen } = await import(web('src/components/ScreenBoundary.jsx')));
    Object.defineProperty(globalThis, 'location', { value: { ...globalThis.location, hash: '', reload: () => { reloads += 1; } }, configurable: true, writable: true });
    console.error = () => {};
  }, 30_000);
  beforeEach(async () => {
    reloads = 0;
    if (root) await p.act(async () => root.unmount());
    mount = document.body.appendChild(document.createElement('div'));
    root = createRoot(mount);
  });
  const h = (...a) => React.createElement(...a);
  const show = async (Screen, props = {}) => {
    await p.act(async () => root.render(h('div', null, h('nav', null, 'rail'), h(Boundary, { online: true, view: 'one', ...props }, h(React.Suspense, { fallback: null }, h(Screen))))));
    await p.settle(10);
  };
  const broken = () => mount.querySelector('[data-screen-error]')?.getAttribute('data-screen-error') ?? null;
  const retry = async () => { await p.click([...mount.querySelectorAll('button')].find((b) => b.textContent === 'Try again')); await p.settle(10); };
  // A loader that fails `n` times.
  const flaky = (n) => { let left = n; return lazyScreen(async () => { if (left-- > 0) throw new TypeError('Failed to fetch dynamically imported module'); return { default: () => 'the screen' }; }); };

  test('a failed load says so next to the rail, and Try again loads it', async () => {
    await show(flaky(1));
    expect(mount.textContent).toContain('rail');
    expect(broken()).toBe('load');
    await retry();
    expect(mount.textContent).toContain('the screen');
    expect(reloads).toBe(0);
  });

  test('it loads by itself when the connection is back', async () => {
    const Screen = flaky(1);
    await show(Screen, { online: false });
    expect(broken()).toBe('load');
    await show(Screen, { online: true });
    expect(mount.textContent).toContain('the screen');
  });

  test('it loads by itself when the connection never looked lost', async () => {
    await show(flaky(2), { retryMs: 30 });
    expect(broken()).toBe('load');
    await p.settle(120);
    expect(mount.textContent).toContain('the screen');
    expect(reloads).toBe(0);
  });

  test('a file of a version that is gone: Try again reloads the page and keeps the drafts, but nothing reloads by itself', async () => {
    p.store.setDraft('a', { text: 'half a message' });
    const Screen = flaky(99);
    await show(Screen, { online: false });
    await show(Screen, { online: true });
    expect(reloads).toBe(0);
    await retry();
    expect(reloads).toBe(1);
    expect(JSON.parse(sessionStorage.getItem('arigami.drafts'))).toEqual({ a: { text: 'half a message', attachments: [] } });
  });

  test('a screen that breaks is replaced by a message, and another view works', async () => {
    await show(() => { throw new Error('boom'); });
    expect(broken()).toBe('crash');
    await show(() => 'other view', { view: 'two' });
    expect(broken()).toBeNull();
    expect(mount.textContent).toContain('other view');
  });
}
