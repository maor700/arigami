// bin/host on a PC that has nothing on PATH, with systemctl/sudo/journalctl replaced by stubs that only write down their arguments.
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDir } from './_tmp.js';

const ROOT = path.resolve(import.meta.dir, '..');

function pc(root = ROOT) {
  const home = tmpDir('host-cli-'), bin = path.join(home, 'stub'), units = path.join(home, 'units'), log = path.join(home, 'calls');
  const dir = path.join(home, '.arigami');
  for (const d of [bin, units, dir, path.join(home, '.bun/bin')]) fs.mkdirSync(d, { recursive: true });
  const stub = (n: string, body: string) => fs.writeFileSync(path.join(bin, n), `#!/bin/bash\necho "${n} $*" >>'${log}'\n${body}\n`, { mode: 0o755 });
  stub('systemctl', 'exit 1'); stub('launchctl', 'exit 1'); stub('journalctl', 'exit 1'); stub('sudo', 'exit 1');
  fs.symlinkSync(process.execPath, path.join(home, '.bun/bin/bun'));
  const run = (args: string[], env: Record<string, string> = {}) => {
    const r = spawnSync('setsid', ['-w', path.join(root, 'bin/host'), ...args], { encoding: 'utf8', timeout: 60_000, input: '', env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, ARIGAMI_UNIT_DIR: units, ARIGAMI_PORT: '4791', ...env } });
    return { code: r.status, out: (r.stdout + r.stderr).replace(/\x1b\[\d+m/g, '') };
  };
  return { home, dir, units, stub, run, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '') };
}

test('pair finds bun in ~/.bun/bin when PATH does not have it', () => {
  const p = pc();
  const r = p.run(['pair']);
  expect([r.code, /pairing code: \w{4}-\w{4}/.test(r.out)]).toEqual([0, true]);
});

test('doctor shows auth.mode, not the first "mode" of config.json', () => {
  const p = pc();
  fs.writeFileSync(path.join(p.dir, 'config.json'), JSON.stringify({ sandbox: { mode: 'off' }, auth: { oidc: { issuer: 'https://id.example' }, mode: 'pairing' } }, null, 2));
  expect(p.run(['doctor']).out).toContain('mode: pairing');
});

test('--help of a command never runs the command', () => {
  const p = pc();
  fs.writeFileSync(path.join(p.units, 'arigami.service'), '[Service]\n');
  for (const c of ['uninstall', 'pair', 'stop']) expect(p.run([c, '--help'])).toMatchObject({ code: 0, out: expect.stringContaining('usage: host') });
  expect(fs.existsSync(path.join(p.units, 'arigami.service'))).toBe(true);
  expect(fs.existsSync(path.join(p.dir, 'run/pairing-code'))).toBe(false);
});

test('uninstall says that it failed when the unit is still there, and lists what stays when it worked', () => {
  const p = pc();
  const unit = path.join(p.units, 'arigami.service');
  fs.writeFileSync(unit, '[Service]\n');
  const no = p.run(['uninstall']);
  expect([no.code, no.out.includes('✓'), no.out.includes('sudo systemctl disable --now arigami.service')]).toEqual([1, false, true]);
  p.stub('sudo', '[ "$1" = -n ] && exit 0; exec "$@"');
  const yes = p.run(['uninstall']);
  expect([yes.code, fs.existsSync(unit), fs.existsSync(p.dir)]).toEqual([0, false, true]);
  expect(yes.out).toContain('✓ removed');
  expect(yes.out).toContain(`rm -rf ${p.dir}`);
});

test('the port and the settings of $ARIGAMI_DIR/env reach a host that systemd does not start; the environment wins', () => {
  const p = pc();
  fs.writeFileSync(path.join(p.dir, 'env'), 'ARIGAMI_PORT=4792\nGH_TOKEN="a $b c"\nARIGAMI_BIND=127.0.0.9\n');
  expect(p.run(['doctor'], { ARIGAMI_PORT: '' }).out).toContain('port: 4792');
  fs.rmSync(path.join(p.home, '.bun/bin/bun'));
  fs.writeFileSync(path.join(p.home, '.bun/bin/bun'), '#!/bin/bash\necho "$ARIGAMI_PORT|$GH_TOKEN|$ARIGAMI_BIND|$*"\n', { mode: 0o755 });
  expect(p.run(['run'], { ARIGAMI_PORT: '', ARIGAMI_BIND: '127.0.0.1' }).out.trim()).toBe('4792|a $b c|127.0.0.1|server/index.ts');
});

test('upgrade --check works without a token: 0 when the remote is ahead, 1 when it is not', () => {
  const base = tmpDir('host-cli-git-'), up = path.join(base, 'up'), local = path.join(base, 'local');
  const g = (cwd: string, ...a: string[]) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };
  fs.mkdirSync(path.join(up, 'bin'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'bin/host'), path.join(up, 'bin/host'));
  fs.writeFileSync(path.join(up, 'VERSION'), '1.0.0\n');
  g(up, 'init', '-q', '-b', 'main'); g(up, 'add', '.'); g(up, 'commit', '-qm', 'one'); g(base, 'clone', '-q', up, local);
  const p = pc(local);
  p.stub('curl', 'case "$*" in */__api/config*) exit 0 ;; esac; exit 22');
  expect(p.run(['upgrade', '--check'])).toMatchObject({ code: 1, out: expect.stringContaining('up to date') });
  fs.writeFileSync(path.join(up, 'VERSION'), '1.1.0\n'); g(up, 'commit', '-qam', 'two');
  const r = p.run(['upgrade', '--check']);
  expect([r.code, /current: +1\.0\.0/.test(r.out), /available: +1\.1\.0/.test(r.out)]).toEqual([0, true, true]);
});

test('macOS: the launchd agent starts `bin/host run`, which loads $ARIGAMI_DIR/env, and has no secret in it', () => {
  const p = pc();
  p.stub('uname', 'echo Darwin');
  fs.writeFileSync(path.join(p.dir, 'env'), 'GH_TOKEN=not-a-real-token\n');
  expect(p.run(['install']).code).toBe(0);
  const plist = fs.readFileSync(path.join(p.home, 'Library/LaunchAgents/io.arigami.host.plist'), 'utf8');
  expect(plist).toContain(`<string>${ROOT}/bin/host</string>\n    <string>run</string>`);
  expect(plist).toContain(`<key>ARIGAMI_DIR</key><string>${p.dir}</string>`);
  expect(plist).not.toContain('not-a-real-token');
});

test('start puts the host in its own session, so a closed terminal does not stop it', () => {
  const p = pc();
  fs.rmSync(path.join(p.home, '.bun/bin/bun'));
  fs.writeFileSync(path.join(p.home, '.bun/bin/bun'), '#!/bin/bash\necho "$$ $(ps -o sid= -p $$)" >"$HOME/ids"\n', { mode: 0o755 });
  p.run(['start']);
  const [pid, sid] = fs.readFileSync(path.join(p.home, 'ids'), 'utf8').trim().split(/\s+/);
  expect(sid).toBe(pid);
  expect(fs.readFileSync(path.join(p.dir, 'host.pid'), 'utf8').trim()).toBe(pid);
});

test('status of a stopped systemd service is "not running" (systemd gives pid 0)', () => {
  const p = pc();
  p.stub('systemctl', '[ "$1" = show ] && echo 0; exit 0');
  expect(p.run(['status']).out).toContain('not running');
});

// root and the other user are stubs: `runuser` writes down its command and runs it.
function rootPc() {
  const p = pc();
  const me = os.userInfo().username, home = path.join(p.home, 'svc');
  fs.mkdirSync(path.join(home, '.arigami'), { recursive: true });
  p.stub('id', '[ "$1" = -u ] && echo 0 || echo root');
  p.stub('getent', `echo "${me}:x:1:1::${home}:/bin/bash"`);
  p.stub('chown', 'exit 0');
  p.stub('runuser', `shift 3; export PATH="$(dirname "$0")/asuser:$PATH"; exec "$@"`);
  fs.mkdirSync(path.join(p.home, 'stub/asuser'));
  fs.symlinkSync('/usr/bin/id', path.join(p.home, 'stub/asuser/id'));
  return { ...p, me, svc: path.join(home, '.arigami'), env: { PATH: `${p.home}/stub:${p.home}/.bun/bin:/usr/bin:/bin` } };
}

test('root without a service works as the owner of the program, on the data of that user', () => {
  const p = rootPc();
  const r = p.run(['pair'], p.env);
  expect(r.out).toContain(`${p.svc}/run/pairing-code`);
  expect(p.calls()).toContain(`runuser -u ${p.me} -- ${ROOT}/bin/host pair`);
  expect(fs.existsSync(path.join(p.dir, 'run'))).toBe(false);
});

test('root exports to and imports from a folder that the service user cannot open', () => {
  const p = rootPc();
  fs.writeFileSync(path.join(p.svc, 'marker.json'), '{"keep":1}');
  const file = path.join(p.home, 'b.tgz');
  const out = p.run(['export', '--full', file], p.env);
  expect([out.code, fs.existsSync(file), out.out.includes(file), out.out.includes('/var/tmp')]).toEqual([0, true, true, false]);
  fs.rmSync(path.join(p.svc, 'marker.json'));
  expect(p.run(['import', file], p.env).code).toBe(0);
  expect(fs.readFileSync(path.join(p.svc, 'marker.json'), 'utf8')).toBe('{"keep":1}');
  expect(p.run(['import', path.join(p.home, 'no.tgz')], p.env)).toMatchObject({ code: 1, out: expect.stringContaining('no such file') });
});

test('the unit keeps a data folder that is not ~/.arigami, and the commands use it', () => {
  const p = pc();
  const data = path.join(p.home, 'mydata');
  fs.writeFileSync(path.join(p.units, 'arigami.service'), `[Service]\nUser=${os.userInfo().username}\nWorkingDirectory=${ROOT}\nEnvironment=HOME=${p.home}\nEnvironment=ARIGAMI_DIR=${data}\n`);
  expect(p.run(['doctor'], { ARIGAMI_PORT: '' }).out).toContain('port: 4099');
  const unit = p.run(['render-unit']).out;
  expect(unit).toContain(`Environment=ARIGAMI_DIR=${data}\nEnvironment=ARIGAMI_SUPERVISOR`);
  expect(unit).toContain(`EnvironmentFile=-${data}/env`);
});

test('macOS: an agent of version 0.40 gets the env file at the next start, and until then its port is not read from there', () => {
  const p = pc();
  p.stub('uname', 'echo Darwin');
  p.stub('curl', 'exit 0');
  const plist = path.join(p.home, 'Library/LaunchAgents/io.arigami.host.plist');
  fs.mkdirSync(path.dirname(plist), { recursive: true });
  fs.writeFileSync(plist, `<string>${ROOT}/server/index.ts</string>\n`);
  fs.writeFileSync(path.join(p.dir, 'env'), 'ARIGAMI_PORT=3200\n');
  expect(p.run(['doctor'], { ARIGAMI_PORT: '' }).out).toContain('port: 3099');
  expect(p.run(['start'], { ARIGAMI_PORT: '' }).out).toContain('127.0.0.1:3200');
  expect(fs.readFileSync(plist, 'utf8')).toContain('<string>run</string>');
});
