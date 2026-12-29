// The way to Arigami from a phone: what the settings say in each state of Tailscale, and why a browser cannot get notifications.
import { test, expect, describe, beforeAll } from 'bun:test';
import { cockpit, inFreshProcess } from './_cockpit-dom.js';

if (inFreshProcess(import.meta.url, 'phone access')) {
  let p;
  const push = {};
  beforeAll(async () => {
    p = await cockpit();
    Object.assign(push, await import('../web/src/lib/push.js'));
    Object.assign(p.host.replies, { '/setup/capabilities': { capabilities: [{ id: 'remote', ok: false }] }, '/composio/toolkits': { toolkits: [] }, '/whatsapp/status': { status: 'disconnected' }, '/memory/learning': { runs: [] }, '/webhooks/config': null });
  }, 30_000);

  const section = async (remote, capabilities = [{ id: 'remote', ok: false }]) => {
    p.host.replies['/remote'] = remote;
    p.host.replies['/setup/capabilities'] = { capabilities };
    await p.open({ hash: '#/settings/connections/remote' });
    await p.settle(30);
    return p.$('#settings-remote');
  };
  const done = (s) => [...s.querySelectorAll('[data-remote-step]')].map((x) => x.dataset.done === 'true');

  describe('phone and remote access', () => {
    test('nothing installed: a download for the computer and one for each phone', async () => {
      const s = await section({ available: false });
      expect(done(s)).toEqual([false, false, false]);
      expect([...s.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['https://tailscale.com/download', 'https://tailscale.com/download/ios', 'https://tailscale.com/download/android']);
      expect(s.querySelector('[role="switch"]')).toBeNull();
    });

    test('connected: the switch turns the address on, then the address shows', async () => {
      const s = await section({ available: true, loggedIn: true, serving: false, directUrl: null, httpsUrl: null });
      expect(done(s)).toEqual([true, false, false]);
      expect(s.textContent).not.toContain('https://');
      p.host.replies['/remote'] = { ok: true, available: true, loggedIn: true, serving: true, directUrl: null, httpsUrl: 'https://home.example.ts.net/__host/' };
      await p.click(s.querySelector('[role="switch"]'));
      expect(p.writes()).toContainEqual({ method: 'POST', path: '/remote', body: { enable: true } });
      expect(done(s)).toEqual([true, false, true]);
      expect(s.textContent).toContain('https://home.example.ts.net/__host/');
    });

    test('in a container: the command for the computer, and no switch that cannot work', async () => {
      const s = await section({ available: false }, [{ id: 'git', ok: true }]);
      expect(s.textContent).toContain('tailscale serve --bg');
      expect(s.querySelector('[role="switch"]')).toBeNull();
    });
  });

  describe('why a browser cannot get notifications', () => {
    const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1';
    const IPAD = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.5 Safari/605.1.15';
    const browser = ({ ua = 'test', touch = 0, secure = true, installed = false, has = false }) => {
      Object.assign(navigator, { userAgent: ua, maxTouchPoints: touch, standalone: installed });
      window.isSecureContext = secure;
      delete window.PushManager;
      if (has) window.PushManager = class {};
    };
    for (const [name, state, want] of [
      ['it can', { has: true }, null],
      ['iPhone in Safari', { ua: IPHONE, touch: 5 }, 'install'],
      ['iPad in Safari, which says it is a Mac', { ua: IPAD, touch: 5 }, 'install'],
      ['a Mac', { ua: IPAD }, 'unsupported'],
      ['the installed app on an old iPhone', { ua: IPHONE, touch: 5, installed: true }, 'unsupported'],
      ['an iPhone on a plain http address: https comes first', { ua: IPHONE, touch: 5, secure: false }, 'insecure'],
    ]) test(name, () => { browser(state); expect(push.pushBlocker()).toBe(want); });
  });

  describe('the settings page', () => {
    const pane = () => p.$('[data-settings-pane]');
    test('a new page starts at its top', async () => {
      await p.open({ hash: '#/settings/connections' });
      pane().scrollTop = 900;
      await p.click(p.$$('nav button').find((b) => b.textContent.includes('Customization')));
      expect(pane().scrollTop).toBe(0);
    });

    test('Escape closes a dialog first, and the page only after it', async () => {
      const sessions = [{ id: 'a', title: 'A', cwd: '/work', metadata: {}, claude: { state: 'idle' }, tabs: [] }];
      await p.open({ hash: '#/settings/connections', sessions });
      await p.click(p.$('[data-add-connection-btn]'));
      expect(p.$('[role="dialog"]')).toBeTruthy();
      await p.fire(p.$('[role="dialog"]'), 'keydown', { key: 'Escape' });
      expect(p.$('[role="dialog"]')).toBeNull();
      expect(location.hash).toBe('#/settings/connections');
      await p.fire(document.body, 'keydown', { key: 'Escape' });
      expect(location.hash).toStartWith('#/session/a');
    });
  });
}
