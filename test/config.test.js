// A config.json that parses to a non-object (JSON `null`, an array, or a
// truncated write) must not crash config.js at import — the whole server boots
// through this module, so a throw here bricks the host. Runs in a child process
// so its ARIGAMI_DIR doesn't leak into the shared test registry.
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

function withConfig(contents) {
  const dir = tmpDir('arigami-cfg-');
  fs.writeFileSync(path.join(dir, 'config.json'), contents);
  return runInChild(
    "const {cfg,DEFAULTS}=await import('./server/lib/config.js');" +
      'emit({port:cfg.port,defaultPort:DEFAULTS.port,hasConfigDir:typeof cfg.configDir});',
    // ARIGAMI_PORT may be set in the outer env (a host session) — it must not
    // leak into "what does a config-less instance default to".
    { ARIGAMI_DIR: dir, ARIGAMI_PORT: '' }
  );
}

test('null config.json loads defaults instead of crashing', () => {
  const r = withConfig('null');
  expect(r.ok).toBe(true);
  expect(r.out[0].port).toBe(r.out[0].defaultPort);
  expect(r.out[0].hasConfigDir).toBe('string');
});

test('array config.json loads defaults instead of crashing', () => {
  const r = withConfig('[1,2,3]');
  expect(r.ok).toBe(true);
  expect(r.out[0].port).toBe(r.out[0].defaultPort);
});

test('garbage config.json loads defaults instead of crashing', () => {
  const r = withConfig('{not json');
  expect(r.ok).toBe(true);
  expect(r.out[0].port).toBe(r.out[0].defaultPort);
});

// Platform-bugs fix: screen.enabled used to default to `true` everywhere,
// which on macOS/Windows (no Xvfb/x11vnc) sent every browser-opening session
// straight into desktops.ts's ENOENT/timeout loop. defaultScreenEnabled() is
// the pure, platform-injectable gate behind DEFAULTS.screen.enabled.
test('defaultScreenEnabled: only linux defaults to true', () => {
  const r = runInChild(
    "const {defaultScreenEnabled}=await import('./server/lib/config.js');" +
      'emit({linux:defaultScreenEnabled("linux"),darwin:defaultScreenEnabled("darwin"),win32:defaultScreenEnabled("win32")});'
  );
  expect(r.ok).toBe(true);
  expect(r.out[0]).toEqual({ linux: true, darwin: false, win32: false });
});

test('cfg.screen.enabled follows the real process.platform when ARIGAMI_SCREEN_ENABLED is unset', () => {
  const dir = tmpDir('arigami-cfg-');
  const r = runInChild(
    "const {cfg}=await import('./server/lib/config.js');emit({enabled:cfg.screen.enabled});",
    { ARIGAMI_DIR: dir, ARIGAMI_PORT: '', ARIGAMI_SCREEN_ENABLED: '' }
  );
  expect(r.ok).toBe(true);
  expect(r.out[0].enabled).toBe(process.platform === 'linux');
});

test('ARIGAMI_SCREEN_ENABLED=1 still forces screen on regardless of platform default', () => {
  const dir = tmpDir('arigami-cfg-');
  const r = runInChild(
    "const {cfg}=await import('./server/lib/config.js');emit({enabled:cfg.screen.enabled});",
    { ARIGAMI_DIR: dir, ARIGAMI_PORT: '', ARIGAMI_SCREEN_ENABLED: '1' }
  );
  expect(r.ok).toBe(true);
  expect(r.out[0].enabled).toBe(true);
});

test('ARIGAMI_SCREEN_ENABLED=0 still forces screen off on linux', () => {
  const dir = tmpDir('arigami-cfg-');
  const r = runInChild(
    "const {cfg}=await import('./server/lib/config.js');emit({enabled:cfg.screen.enabled});",
    { ARIGAMI_DIR: dir, ARIGAMI_PORT: '', ARIGAMI_SCREEN_ENABLED: '0' }
  );
  expect(r.ok).toBe(true);
  expect(r.out[0].enabled).toBe(false);
});

// PR #12 review: every ARIGAMI_SANDBOX_* knob on its own leaves the rest of the file's sandbox block as it is.
test('a sandbox env knob keeps the mode the config file set; without one the default holds, and the env mode wins', () => {
  const load = (sandbox, env) => {
    const dir = tmpDir('arigami-cfg-');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(sandbox ? { sandbox } : {}));
    const r = runInChild("const {cfg}=await import('./server/lib/config.js');emit(cfg.sandbox);", { ARIGAMI_DIR: dir, ...env });
    expect(r.ok).toBe(true);
    return r.out[0];
  };
  const knobs = { ARIGAMI_SANDBOX_AGENT: '127.0.0.1:1', ARIGAMI_SANDBOX_EGRESS: 'x:1', ARIGAMI_SANDBOX_SERVER_PORTS: '5000-5010', ARIGAMI_SANDBOX_WORK_ROOTS: '/w', ARIGAMI_SANDBOX_DOCKER: '/usr/bin/docker', ARIGAMI_SANDBOX_IMAGE: 'i', ARIGAMI_SANDBOX_HOST_LISTEN: 'h', ARIGAMI_SANDBOX_HOST_TARGET: 't', ARIGAMI_SANDBOX_OUTSIDE_NETWORK: 'n', ARIGAMI_SANDBOX_SUBNET: 's', ARIGAMI_SANDBOX_DNS: '1.1.1.1', ARIGAMI_SANDBOX_PATH_MAP: '/a=/b', ARIGAMI_SANDBOX_RESTRICTED_SESSIONS_SHARE_FILES_AND_USER: '1' };
  for (const [k, v] of Object.entries(knobs)) expect([k, load({ mode: 'docker', memory: '9g' }, { [k]: v })]).toMatchObject([k, { mode: 'docker', memory: '9g' }]);
  expect(load(null, { ARIGAMI_SANDBOX_IMAGE: 'i' })).toMatchObject({ mode: 'off', image: 'i' });
  expect(load({ mode: 'docker', image: 'f' }, { ARIGAMI_SANDBOX: 'off', ARIGAMI_SANDBOX_IMAGE: 'e' })).toMatchObject({ mode: 'off', image: 'e' });
}, 60_000);

test('ARIGAMI_SUPERVISOR switches the session supervisor, and the name of a process manager does not', () => {
  const enabled = (v) => runInChild("const {cfg}=await import('./server/lib/config.js');emit(cfg.supervisor.enabled);", { ARIGAMI_DIR: tmpDir('arigami-cfg-'), ARIGAMI_PORT: '', ARIGAMI_SUPERVISOR: v }).out[0];
  expect(['', 'systemd', 'docker', 'launchd', 'self', '1'].map(enabled)).toEqual([true, true, true, true, true, true]);
  expect(['0', 'false', 'off'].map(enabled)).toEqual([false, false, false]);
});
