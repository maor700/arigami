// The core / services split changes nothing a session, an operator or an auditor can see. The same scripted day of
// calls (test/_gatekeeper-world.ts: every session tool and every admin tool, allowed / refused / failed, operator
// approvals, the auto-rule, bindings, git checkout and push) runs once through the frozen pre-split gatekeeper
// (test/fixtures/gatekeeper-legacy) and once through the core + its four services, each against its own copy of the
// same local mock services. Compared step by step: the tool result, the audit lines it wrote, and the calls it made to
// the services (method, path, body, which credential); then the state it left (bindings, used approvals).
//
// The allowed differences, by design: the origin the gatekeeper hands the host (`_meta.arigami/origin`) is now the
// host's opaque `{kind, target}` and still carries the thread's channel and ts; and the GitHub identity's status also
// names the personal-token field (`token`), which the old code did not have.
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDir } from './_tmp.js';

const ROOT = path.resolve(import.meta.dir, '..');
const SEED = Math.floor(Date.now() / 1000);

function runWith(modulePath: string): { steps: any[]; state: any } {
  const tmp = tmpDir('arigami-gk-eq-');
  const gk = path.join(tmp, 'gk');
  fs.mkdirSync(gk);
  const script = `const w = await import(${JSON.stringify(path.join(ROOT, 'test/_gatekeeper-world.ts'))});
    const out = await w.runWorld(${JSON.stringify(modulePath)}, { seed: ${SEED}, tmp: ${JSON.stringify(tmp)} });
    process.stdout.write(JSON.stringify(out));`;
  const env: Record<string, string | undefined> = { ...process.env, GATEKEEPER_DIR: gk, GATEKEEPER_IDENTITIES_FILE: '', GATEKEEPER_CONFIG_FILE: '', EXT_HOST_CALL: '', EXT_PLUGINS: undefined, GATEKEEPER_ADAPTERS: undefined };
  delete env.EXT_PLUGINS;
  delete env.GATEKEEPER_ADAPTERS;
  const r = spawnSync('bun', ['-e', script], { cwd: ROOT, env: env as any, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 << 20 });
  if (r.status !== 0 || !r.stdout) throw new Error(`world run failed (${modulePath}): ${r.stderr?.slice(-2000)}`);
  return JSON.parse(r.stdout);
}

/** The origin handed to the host: compared on what the old one carried (channel, thread_ts). */
function comparable(step: any) {
  const o = step.result?._meta?.['arigami/origin'];
  if (!o) return step;
  return { ...step, result: { ...step.result, _meta: { 'arigami/origin': { channel: o.channel, thread_ts: o.thread_ts } } } };
}

/** The old code's step without the one key it alone has: the test-only approver apps were removed after the split. */
const withoutRemoved = (step: any) => JSON.parse(JSON.stringify(step), (k, v) => (k === 'testApproverApps' ? undefined : v));

/** The new step without what it alone reports: whether a GitHub personal token is set (this run sets an App). */
const withoutTokenField = (step: any) => JSON.parse(JSON.stringify(step), function (this: any, k, v) { return k === 'token' && typeof v === 'boolean' && 'appId' in this ? undefined : v; });

test('the same calls give the same decisions, results, audit lines and service calls — old code vs core + adapters', () => {
  const legacy = runWith(path.join(ROOT, 'test/fixtures/gatekeeper-legacy/tools/module.ts'));
  const split = runWith(path.join(ROOT, 'extensions/gatekeeper/tools/module.ts'));
  expect(split.steps.map((s) => s.step)).toEqual(legacy.steps.map((s) => s.step));
  // The run covers what it claims: every outcome kind, approvals by both routes, and real service writes.
  const decisions = legacy.steps.flatMap((s) => s.audit.map((a: any) => a.decision));
  for (const d of ['allowed', 'refused', 'failed', 'config']) expect(decisions).toContain(d);
  const approvals = legacy.steps.flatMap((s) => s.audit.map((a: any) => a.approval?.kind).filter(Boolean));
  expect(approvals).toContain('operator');
  expect(approvals).toContain('auto-rule');
  expect(legacy.steps.find((s) => s.step === 'push').result).toMatchObject({ ok: true, branch: 'fix/eq' });
  expect(legacy.steps.length).toBeGreaterThan(90);

  const handedOver = split.steps.find((s) => s.result?._meta)?.result._meta['arigami/origin'];
  expect(handedOver).toMatchObject({ kind: 'slack', target: `${handedOver.channel}/${handedOver.thread_ts}` });
  for (let i = 0; i < legacy.steps.length; i++) {
    const a = withoutRemoved(legacy.steps[i]);
    const b = comparable(withoutTokenField(split.steps[i]));
    expect({ step: b.step, result: b.result }).toEqual({ step: a.step, result: a.result });
    expect({ step: b.step, audit: b.audit }).toEqual({ step: a.step, audit: a.audit });
    expect({ step: b.step, calls: b.calls }).toEqual({ step: a.step, calls: a.calls });
  }
  expect(split.state).toEqual(legacy.state);
}, 240_000);
