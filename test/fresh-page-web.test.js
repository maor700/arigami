// After an update the open page loads itself again, in every window, and never in the middle of something.
import { test, expect, beforeAll, beforeEach } from 'bun:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cockpit, inFreshProcess } from './_cockpit-dom.js';

if (inFreshProcess(import.meta.url, 'fresh page')) {
  const web = (f) => path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web/src', f);
  const page = (hash) => `<script type="module" crossorigin src="/__host/assets/index-${hash}.js"></script>`;
  let p, fresh, served;
  let reloads = 0;
  let boot = 0;
  const restart = async () => { await p.pushState({ v: 2, rev: 1, boot: `b${++boot}` }); await p.settle(20); };
  const key = (init) => { const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }); document.body.dispatchEvent(e); return e; };

  beforeAll(async () => {
    p = await cockpit();
    fresh = await import(web('lib/freshPage.js'));
    const real = globalThis.fetch;
    globalThis.fetch = async (url, init) => (url === '/__host/' ? { ok: true, text: async () => served } : real(url, init));
    Object.defineProperty(globalThis, 'location', { value: { ...globalThis.location, hash: '', reload: () => { reloads += 1; } }, configurable: true, writable: true });
    const s = document.createElement('script');
    s.setAttribute('type', 'text/plain');
    s.setAttribute('src', '/__host/assets/index-old.js');
    document.head.appendChild(s);
    fresh.installFreshPage();
    await p.open();
  }, 30_000);
  beforeEach(async () => {
    served = page('old');
    await restart();
    sessionStorage.clear();
    delete window.__arigami;
    reloads = 0;
  });

  test('a restart with a new build reloads the page once', async () => {
    served = page('new');
    await restart();
    expect(reloads).toBe(1);
    // The reload brought the old file again (a copy on the way): the next restart must not start a circle.
    sessionStorage.setItem('arigami.freshPage', '/assets/index-new.js');
    await restart();
    expect(reloads).toBe(1);
  });

  test('a restart with the same build, a page without a build and a lost connection do nothing', async () => {
    await restart();
    served = '<h1>Bad gateway</h1>';
    await restart();
    served = page('new');
    await p.pushState({ v: 2, rev: 2, boot: `b${boot}` });
    await p.settle(20);
    expect(reloads).toBe(0);
  });

  test('it waits while the person is busy, says so, and reloads after', async () => {
    served = page('new');
    let busy = true;
    await p.act(async () => { await fresh.refreshPage({ busy: () => busy, reload: async () => { reloads += 1; }, everyMs: 10 }); });
    await p.settle(40);
    expect(reloads).toBe(0);
    expect(document.body.textContent).toContain('A new version is ready');
    busy = false;
    await p.settle(40);
    expect(reloads).toBe(1);
    expect(document.body.textContent).not.toContain('A new version is ready');
  });

  test('busy: a key a moment ago, text in a field, an open dialog', async () => {
    const later = () => Date.now() + 10_000;
    expect(fresh.pageBusy(later())).toBe(false);
    key({ key: 'a' });
    expect(fresh.pageBusy()).toBe(true);
    expect(fresh.pageBusy(later())).toBe(false);

    const field = document.body.appendChild(document.createElement('textarea'));
    field.value = 'half a note';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    expect(fresh.pageBusy(later())).toBe(true);
    field.remove();
    expect(fresh.pageBusy(later())).toBe(false);

    // The message box keeps its text over a reload.
    const composer = document.body.appendChild(document.createElement('textarea'));
    composer.setAttribute('data-composer', '');
    composer.value = 'half a message';
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    expect(fresh.pageBusy(later())).toBe(false);
    composer.remove();

    const dialog = document.body.appendChild(document.createElement('div'));
    dialog.setAttribute('role', 'dialog');
    expect(fresh.pageBusy(later())).toBe(true);
    dialog.remove();
  });

  test('Cmd+R reloads in the desktop app; a browser keeps its own key', async () => {
    expect(key({ code: 'KeyR', key: 'ר', metaKey: true }).defaultPrevented).toBe(false);
    expect(reloads).toBe(0);
    window.__arigami = {};
    expect(key({ code: 'KeyR', key: 'ר', metaKey: true }).defaultPrevented).toBe(true);
    await p.settle();
    expect(reloads).toBe(1);
  });
}
