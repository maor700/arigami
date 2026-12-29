// What xinput.py types into a real X screen: any language arrives whole, or nothing at all does. Needs Xvfb and xterm.
import { test, expect, afterAll, beforeAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpDir } from './_tmp.js';

const XINPUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../skills/_lib/xinput.py');
const missing = ['Xvfb', 'xterm', 'python3'].filter((c) => !Bun.which(c));
const env = { ...process.env, LC_ALL: 'C.UTF-8' };
let screen, term, out;

const until = async (ok, ms = 8000) => { const end = Date.now() + ms; while (!ok()) { if (Date.now() > end) return false; await Bun.sleep(50); } return true; };
const x = (...args) => spawnSync('python3', [XINPUT, ...args], { env, encoding: 'utf8' });
const typed = () => fs.readFileSync(out, 'utf8');

beforeAll(async () => {
  if (missing.length) return;
  const dir = tmpDir('xinput-');
  out = path.join(dir, 'out.txt');
  screen = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '640x400x24', '-nolisten', 'tcp'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
  const number = await new Promise((resolve) => screen.stdio[3].once('data', (b) => resolve(String(b).trim())));
  env.DISPLAY = `:${number}`;
  term = spawn('xterm', ['-u8', '-geometry', '100x25+0+0', '-e', 'sh', '-c', `stty -echo; : > '${out}'; exec cat >> '${out}'`], { env, stdio: 'ignore' });
  await until(() => fs.existsSync(out));
  x('move', '200', '200');
  await until(() => { x('type', '\n'); return typed().length > 0; });
}, 30_000);
afterAll(() => { term?.kill(); screen?.kill(); });

test.skipIf(missing.length > 0)('Hebrew, accents, emoji and plain text arrive in their order', async () => {
  fs.truncateSync(out);
  const text = 'echo hello שלום; date é € 漢字 😀 OK!';
  expect(x('type', `${text}\n`)).toMatchObject({ status: 0, stderr: '' });
  await until(() => typed().includes('OK!'));
  expect(typed().trim()).toBe(text);
}, 15_000);

test.skipIf(missing.length > 0)('more different letters than the keymap has room for', async () => {
  fs.truncateSync(out);
  const text = 'אבגדהוזחטיכלמנסעפצקרשתךםןףץ абвгдежзийклмнопрстуфхцчшщъыьэюя';
  expect(x('type', `${text}\n`).status).toBe(0);
  await until(() => typed().includes('я'));
  expect(typed().trim()).toBe(text);
}, 15_000);

test.skipIf(missing.length > 0)('text with a character that is no text types nothing', async () => {
  fs.truncateSync(out);
  const r = x('type', 'rm -r x\u0001\n');
  expect(r.status).toBe(3);
  expect(r.stderr).toContain('nothing was typed');
  await Bun.sleep(300);
  expect(typed()).toBe('');
}, 15_000);
