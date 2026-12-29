// Company sign-in from environment variables: a container has no config.json to edit before its first start.
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const auth = (env: Record<string, string>, file?: object) => {
  const dir = tmpDir('oidc-env-');
  if (file) fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(file));
  const r = runInChild(`const c = await import('./server/lib/config.ts'); emit({ auth: c.cfg.auth, bad: c.validateAuthBind(c.cfg) });`, { ARIGAMI_DIR: dir, ARIGAMI_PORT: '3514', HOME: tmpDir('oidc-home-'), ...env });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('issuer, client id and the allowed lists come from the environment', () => {
  const r = auth({ ARIGAMI_AUTH: 'oidc', ARIGAMI_OIDC_ISSUER: 'https://id.example', ARIGAMI_OIDC_CLIENT_ID: 'app', ARIGAMI_OIDC_ALLOWED_DOMAINS: 'example.com, example.org' });
  expect(r.bad).toBeNull();
  expect(r.auth).toMatchObject({ mode: 'oidc', oidc: { issuer: 'https://id.example', clientId: 'app', allowedDomains: ['example.com', 'example.org'], allowedEmails: [] } });
});

test('config.json stays as it is without the variables', () => {
  const file = { auth: { mode: 'oidc', cookieDays: 7, oidc: { issuer: 'https://a.example', clientId: 'x', allowedEmails: ['a@example.com'], allowedDomains: [], autoCreate: false } } };
  expect(auth({}, file).auth).toMatchObject(file.auth);
});

test('the variables change only what they name; the rest of config.json stays', () => {
  const oidc = { issuer: 'https://a.example', clientId: 'x', allowedEmails: ['a@example.com'], allowedDomains: [], autoCreate: false };
  const r = auth({ ARIGAMI_OIDC_ISSUER: 'https://new.example', ARIGAMI_OIDC_CLIENT_ID: 'y' }, { auth: { mode: 'oidc', cookieDays: 7, oidc } });
  expect(r.auth).toEqual({ mode: 'oidc', cookieDays: 7, oidc: { ...oidc, issuer: 'https://new.example', clientId: 'y' } });
  expect(auth({ ARIGAMI_AUTH: 'pairing' }, { auth: { mode: 'oidc', cookieDays: 7, oidc } }).auth).toEqual({ mode: 'pairing', cookieDays: 7, oidc });
});
