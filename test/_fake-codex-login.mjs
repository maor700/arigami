#!/usr/bin/env node
// Fake `codex` for the browser sign-in tests. It acts like the loopback server
// of the real `codex login` (openai/codex codex-rs/login/src/server.rs):
//   - prints the authorize URL; its redirect_uri names the loopback port;
//   - /auth/callback with a wrong state → 400 "State mismatch";
//   - /auth/callback with the right state → writes auth.json, then answers
//     302 to /success on the same port and does NOT exit yet;
//   - /success → 200, then exits 0; /cancel → exits 1.
// `codex app-server` answers the identity and rate-limit reads.
// FAKE_CODEX_PORT: the loopback port (default 0 = any free port, so that a
// test never takes the real 1455 of a person who signs in on this machine).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const [cmd] = process.argv.slice(2);
const home = process.env.CODEX_HOME || '.';

if (cmd === '--version') {
  console.log('codex-cli 0.0.0-fake');
  process.exit(0);
}

if (cmd === 'app-server') {
  let buf = '';
  process.stdin.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let j;
      try { j = JSON.parse(line); } catch { continue; }
      if (typeof j.id !== 'number') continue;
      const result = j.method === 'initialize' ? {}
        : j.method === 'account/read' ? { account: { type: 'chatgpt', email: process.env.FAKE_CODEX_EMAIL || 'stub@example.com', planType: 'plus' } }
        : j.method === 'account/rateLimits/read' ? { rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 }, secondary: null, planType: 'plus' } }
        : {};
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: j.id, result }) + '\n');
    }
  });
  process.stdin.on('end', () => process.exit(0));
} else if (cmd === 'login') {
  const state = crypto.randomBytes(16).toString('base64url');
  let done = false;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/auth/callback') {
      if (u.searchParams.get('state') !== state) { res.writeHead(400).end('State mismatch'); return; }
      fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: 'fake' } }), { mode: 0o600 });
      done = true;
      res.writeHead(302, { location: `http://localhost:${server.address().port}/success?plan_type=plus` }).end();
      return;
    }
    if (u.pathname === '/success') {
      res.writeHead(done ? 200 : 409).end(done ? 'Signed in to Codex' : 'Sign-in has not completed');
      if (done) setTimeout(() => process.exit(0), 50);
      return;
    }
    if (u.pathname === '/cancel') { res.end('Login cancelled'); setTimeout(() => process.exit(1), 50); return; }
    res.writeHead(404).end('Not Found');
  });
  server.on('error', (e) => { console.error(`Error: ${e.message}`); process.exit(1); });
  server.listen(Number(process.env.FAKE_CODEX_PORT || 0), '127.0.0.1', () => {
    const port = server.address().port;
    const q = new URLSearchParams({ response_type: 'code', client_id: 'app_fake', redirect_uri: `http://127.0.0.1:${port}/auth/callback`, state });
    console.log(`Starting local login server on http://localhost:${port}.`);
    console.log('If your browser did not open, navigate to this URL to authenticate:\n');
    console.log(`https://auth.openai.com/oauth/authorize?${q}\n`);
  });
} else {
  console.error(`fake codex: unsupported command ${cmd}`);
  process.exit(2);
}
