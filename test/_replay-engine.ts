// A stand-in for the three engine CLIs that answers with the recorded runs in test/fixtures/: `bun _replay-engine.ts <claude|codex|gemini> <argv…>`.
// What the host wrote to it goes to $REPLAY_LOG, one JSON line per process start, conversation and user message.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const [engine, ...argv] = process.argv.slice(2);
const session = process.env.ARIGAMI_SESSION_ID || null;
const FIX = path.join(import.meta.dir, 'fixtures');
const lines = (f: string): any[] => fs.readFileSync(path.join(FIX, f), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
const log = (o: Record<string, unknown>) => fs.appendFileSync(process.env.REPLAY_LOG!, JSON.stringify({ engine, session, ...o }) + '\n');
const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');
const after = (flag: string): string | null => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : null);
const rename = (o: unknown, from: string, to: string) => JSON.parse(JSON.stringify(o).replaceAll(from, to));
const SUMMARY = `SUMMARY WRITTEN BY ${engine}`;

const onLine = (fn: (j: any) => void) => readline.createInterface({ input: process.stdin }).on('line', (l) => l.trim() && fn(JSON.parse(l))).on('close', () => process.exit(0));
async function oneShot(prompt: string, answer: (text: string) => void) {
  log({ kind: 'one-shot', text: prompt });
  if (fs.existsSync(`${process.env.REPLAY_LOG}.no-summary`)) process.exit(1);
  while (fs.existsSync(`${process.env.REPLAY_LOG}.slow`)) await Bun.sleep(20);
  answer(SUMMARY);
}

if (engine === 'claude') {
  if (!argv.includes('--input-format')) await oneShot(argv[argv.indexOf('-p') + 1], (result) => out({ type: 'result', result }));
  else {
    const turn = lines('claude-stream/turn-haiku.jsonl');
    const resumed = after('--resume');
    const id = resumed || after('--session-id')!;
    log({ kind: 'conversation', id, resumed: !!resumed, model: after('--model') });
    if (resumed && fs.existsSync(`${process.env.REPLAY_LOG}.lost`)) {
      console.error(`No conversation found with session ID: ${resumed}`);
      process.exit(1);
    }
    onLine((j) => {
      if (j.type === 'control_request') return out({ type: 'control_response', response: { subtype: 'success', request_id: j.request_id, response: {} } });
      if (j.type !== 'user') return;
      log({ kind: 'message', id, text: j.message.content.map((c: any) => c.text || '').join('') });
      for (const e of turn) out(rename(e, turn[0].session_id, id));
    });
  }
} else if (engine === 'codex') {
  if (argv[0] === 'exec') await oneShot(await Bun.stdin.text(), (text) => fs.writeFileSync(after('-o')!, text));
  else if (argv[0] !== 'app-server') process.exit(0);
  else {
    const rec = lines('codex-app/turn-gpt55.jsonl');
    const reply = (n: number) => rec.find((e) => e.id === n).result;
    const recorded = reply(2).thread.id;
    const at = rec.findIndex((e) => e.method === 'turn/started');
    let id = '';
    onLine((j) => {
      const answer = (result: unknown) => out({ id: j.id, result });
      if (j.method === 'initialize') return answer(reply(1));
      if (j.method === 'thread/start' || j.method === 'thread/resume') {
        id = j.params.threadId || `codex-${crypto.randomUUID()}`;
        log({ kind: 'conversation', id, resumed: j.method === 'thread/resume', model: j.params.model || null });
        return answer(rename(reply(2), recorded, id));
      }
      if (j.method === 'turn/start') {
        log({ kind: 'message', id, text: j.params.input.map((i: any) => i.text || '').join('') });
        answer(reply(3));
        setTimeout(() => { for (const e of rec.slice(at)) out(rename(e, recorded, id)); }, 15); // codex answers the request before the turn runs
        return;
      }
      if (j.id != null) answer(j.method === 'model/list' ? { data: [] } : {});
    });
  }
} else {
  const print = argv.find((a) => a.startsWith('-p='));
  if (print) await oneShot(print.slice(3), (response) => out({ ...JSON.parse(fs.readFileSync(path.join(FIX, 'gemini-acp/print.json'), 'utf8')), response }));
  else if (argv[0] !== 'acp') process.exit(0);
  else {
    const [init, opened] = lines('gemini-acp/session-new.jsonl');
    const rec = lines('gemini-acp/turn-flash.jsonl');
    const recorded = rec.find((e) => e.params?.sessionId).params.sessionId;
    let id = '';
    onLine((j) => {
      const answer = (result: unknown) => out({ jsonrpc: '2.0', id: j.id, result });
      if (j.method === 'initialize') return answer(init.result);
      if (j.method === 'session/new' || j.method === 'session/resume') {
        id = j.params.sessionId || `gemini-${crypto.randomUUID()}`;
        log({ kind: 'conversation', id, resumed: j.method === 'session/resume' });
        return answer({ ...opened.result, sessionId: id });
      }
      if (j.method === 'session/prompt') {
        log({ kind: 'message', id, text: j.params.prompt.map((b: any) => b.text || '').join('') });
        for (const e of rec) {
          if (e.method === 'session/update') out(rename(e, recorded, id));
          else if (e.result?.stopReason) answer(e.result);
        }
        return;
      }
      if (j.method && j.id != null) answer({});
    });
  }
}
