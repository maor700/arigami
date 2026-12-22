// One policy script, in QuickJS compiled to WebAssembly: no fs, network, env or host objects exist in there. Runs in a
// process of its own (policy-script.ts starts it with an empty env and kills it). One JSON line each way per step.
import { newQuickJSWASMModuleFromVariant, newVariant, type QuickJSHandle } from 'quickjs-emscripten-core';
import variant from '@jitl/quickjs-wasmfile-release-sync';

const CPU_MS = 100; // the script's own running time, over all its steps
const PAGES = 512; // 32 MB: the whole wasm memory, enforced by the engine

const lines = (async function* () {
  let buf = '';
  for await (const chunk of process.stdin) {
    buf += chunk;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      yield JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  }
})();
const say = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');
const { code, call, session } = (await lines.next()).value;

const Q = await newQuickJSWASMModuleFromVariant(newVariant(variant as any, { wasmMemory: new WebAssembly.Memory({ initial: 256, maximum: PAGES }) }));
const rt = Q.newRuntime();
rt.setMemoryLimit(16 << 20);
rt.setMaxStackSize(256 << 10);
let used = 0, since = 0;
rt.setInterruptHandler(() => used + performance.now() - since > CPU_MS);
const c = rt.newContext();
const timed = <T>(fn: () => T): T => {
  since = performance.now();
  try { return fn(); } finally { used += performance.now() - since; }
};
const jobs = () => { const r = timed(() => rt.executePendingJobs()); if (r.error) throw new Error(String(c.dump(r.error)?.message)); };

// lookup(tool, args): the host answers; everything crosses as JSON text.
const asked: ReturnType<typeof c.newPromise>[] = [];
c.newFunction('ask', (q: QuickJSHandle) => {
  const p = c.newPromise();
  asked.push(p);
  say({ lookup: JSON.parse(c.getString(q)) });
  return p.handle;
}).consume((f) => c.setProp(c.global, 'ask', f));

const src = `(async (ask, parse, str) => {
  const v = await (${code}\n)(parse(${JSON.stringify(JSON.stringify(call))}), parse(${JSON.stringify(JSON.stringify(session))}), async (tool, args) => parse(await ask(str({ tool, args }))));
  return str({ allow: v !== null && typeof v === 'object' && v.allow === true, reason: String((v && v.reason) || '') });
})(ask, JSON.parse, JSON.stringify)`;
const r = timed(() => c.evalCode(src));
if (r.error) throw new Error(String(c.dump(r.error)?.message));
for (;;) {
  jobs();
  const st = c.getPromiseState(r.value);
  if (st.type === 'fulfilled') { say({ verdict: JSON.parse(c.getString(st.value)) }); break; }
  if (st.type === 'rejected') { say({ error: String(c.dump(st.error)?.message ?? 'rejected') }); break; }
  if (!asked.length) { say({ error: 'it never settles' }); break; }
  const a = (await lines.next()).value; // answers come in the order asked
  const p = asked.shift()!;
  if ('error' in a) p.reject(c.newError(a.error));
  else p.resolve(c.newString(JSON.stringify(a.value ?? null)));
}
process.exit(0);
