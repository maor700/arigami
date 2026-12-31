// A stand-in for the three engine CLIs that answers with the recorded runs in test/fixtures/: `bun _replay-engine.ts <claude|codex|gemini> <argv…>`.
// What the host wrote to it goes to $REPLAY_LOG, one JSON line per process start, conversation and user message. A message
// also has `knows`: everything that was said before it in the same conversation. Conversations are kept on disk, as the CLIs do.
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
/** With `<log>.signed-out` the engine refuses every turn, as after an expired sign-in. */
const signedOut = () => fs.existsSync(`${process.env.REPLAY_LOG}.signed-out`);
interface Turn { text: string; points: string[] }
const turnsFile = (id: string) => `${process.env.REPLAY_LOG}.${engine}-${id}`;
const turnsOf = (id: string): Turn[] | null => { try { return JSON.parse(fs.readFileSync(turnsFile(id), 'utf8')); } catch { return null; } };
/** A copy of `from` up to the turn that holds `point`. False = there is no such point. */
function copyUpTo(from: string, point: string, to: string): boolean {
  const turns = turnsOf(from) || [];
  const i = turns.findIndex((t) => t.points.includes(point));
  if (i >= 0) fs.writeFileSync(turnsFile(to), JSON.stringify(turns.slice(0, i + 1)));
  return i >= 0;
}
function hear(id: string, text: string, points: string[], o: Record<string, unknown> = {}) {
  const turns = turnsOf(id) || [];
  log({ kind: 'message', id, text, knows: turns.map((t) => t.text).join('\n'), ...o });
  fs.writeFileSync(turnsFile(id), JSON.stringify([...turns, { text, points }]));
}
const SUMMARY = `SUMMARY WRITTEN BY ${engine}`;

const onLine = (fn: (j: any) => void) => readline.createInterface({ input: process.stdin }).on('line', (l) => l.trim() && fn(JSON.parse(l))).on('close', () => process.exit(0));
async function oneShot(prompt: string, answer: (text: string) => void) {
  log({ kind: 'one-shot', text: prompt });
  if (fs.existsSync(`${process.env.REPLAY_LOG}.no-summary`)) process.exit(1);
  while (fs.existsSync(`${process.env.REPLAY_LOG}.slow`)) await Bun.sleep(20);
  answer(SUMMARY);
}

if (engine === 'claude') {
  if (!argv.includes('--input-format')) await oneShot(await Bun.stdin.text(), (result) => out({ type: 'result', result }));
  else {
    // With `<log>.helpers` the turn starts two of Claude's own helpers (Agent tool) in parallel.
    const turnOf = () => lines(fs.existsSync(`${process.env.REPLAY_LOG}.helpers`) ? 'claude-stream/helpers-haiku.jsonl' : 'claude-stream/turn-haiku.jsonl');
    const point = after('--resume-session-at');
    if (point && fs.existsSync(`${process.env.REPLAY_LOG}.no-flag`)) {
      console.error("error: unknown option '--resume-session-at'");
      process.exit(1);
    }
    const forks = argv.includes('--fork-session');
    const resumed = after('--resume');
    const id = forks ? after('--session-id')! : resumed || after('--session-id')!;
    log({ kind: 'conversation', id, resumed: !!resumed && !forks, model: after('--model'), ...(forks ? { from: resumed, point } : {}) });
    if (forks && !copyUpTo(resumed!, point!, id)) {
      out({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: id, errors: [`No message found with message.uuid of: ${point}`] });
      process.exit(1);
    }
    if (resumed && fs.existsSync(`${process.env.REPLAY_LOG}.lost`)) {
      console.error(`No conversation found with session ID: ${resumed}`);
      process.exit(1);
    }
    onLine((j) => {
      if (j.type === 'control_request') return out({ type: 'control_response', response: { subtype: 'success', request_id: j.request_id, response: {} } });
      if (j.type !== 'user') return;
      if (signedOut()) {
        const result = 'Failed to authenticate: OAuth token revoked.';
        out({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: result }] } });
        return out({ type: 'result', is_error: true, result, session_id: id });
      }
      const turn = turnOf();
      const events = turn.map((e) => ({ ...rename(e, turn[0].session_id, id), ...(e.uuid ? { uuid: crypto.randomUUID() } : {}) }));
      const content: any[] = j.message.content;
      hear(id, content.map((c) => c.text || '').join(''), events.map((e) => e.uuid), { images: content.filter((c) => c.type === 'image').length });
      for (const e of events) out(e);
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
      if (j.method === 'thread/fork') {
        id = `codex-${crypto.randomUUID()}`;
        const { threadId: from, lastTurnId: point } = j.params;
        log({ kind: 'conversation', id, resumed: false, from, point });
        if (!copyUpTo(from, point, id)) return out({ id: j.id, error: { code: -32600, message: `turn not found: ${point}` } });
        return answer(rename(reply(2), recorded, id));
      }
      if (j.method === 'thread/start' || j.method === 'thread/resume') {
        id = j.params.threadId || `codex-${crypto.randomUUID()}`;
        log({ kind: 'conversation', id, resumed: j.method === 'thread/resume', model: j.params.model || null });
        return answer(rename(reply(2), recorded, id));
      }
      if (j.method === 'turn/start') {
        const turnId = crypto.randomUUID();
        const asTurn = (e: unknown) => rename(rename(e, recorded, id), reply(3).turn.id, turnId);
        if (signedOut()) {
          const error = { message: 'unexpected status 401 Unauthorized', codexErrorInfo: 'unauthorized' };
          answer(asTurn(reply(3)));
          setTimeout(() => {
            out({ method: 'error', params: { threadId: id, turnId, willRetry: false, error } });
            out({ method: 'turn/completed', params: { threadId: id, turn: { id: turnId, items: [], status: 'failed', error } } });
          }, 15);
          return;
        }
        hear(id, j.params.input.map((i: any) => i.text || '').join(''), [turnId], { images: j.params.input.filter((i: any) => i.type === 'localImage').length });
        answer(asTurn(reply(3)));
        setTimeout(() => { for (const e of rec.slice(at)) out(asTurn(e)); }, 15); // codex answers the request before the turn runs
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
        if (signedOut()) return out({ jsonrpc: '2.0', id: j.id, error: { code: -32000, message: 'request had invalid authentication credentials (UNAUTHENTICATED)' } });
        hear(id, j.params.prompt.map((b: any) => b.text || '').join(''), [], { images: j.params.prompt.filter((b: any) => b.type === 'image').length });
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
