// Regression: flush() must be a no-op until load() has run. The scheduler
// (which calls load()) only starts in the server.listen callback; if a
// SIGTERM/SIGINT arrives before that — or the port bind fails — shutdown() still
// calls flush(), which would otherwise clobber the real triggers.json with an
// empty default store. Runs in a child so triggers.js' captured STORE path is
// isolated from the shared registry.
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

test('flush() before the scheduler has loaded does not overwrite triggers.json', () => {
  const dir = tmpDir('arigami-trig-');
  const storeFile = path.join(dir, 'triggers.json');
  const realData = JSON.stringify({
    triggers: [{ id: 'trig_1', type: 'linear-filter', name: 'keep me', seen: ['ENG-1'] }],
    pending: [{ id: 'pend_1', ticket: 'ENG-2', kind: 'ticket' }],
    settings: { autoplay: true, maxConcurrent: 5 },
  });
  fs.writeFileSync(storeFile, realData);

  const r = runInChild(
    "const t=await import('./server/triggers.js');t.flush();emit({done:true});",
    { ARIGAMI_DIR: dir, ARIGAMI_STATE_FILE: path.join(dir, 'state.json') }
  );
  expect(r.ok).toBe(true);
  // File on disk is untouched by the premature flush.
  expect(JSON.parse(fs.readFileSync(storeFile, 'utf8'))).toEqual(JSON.parse(realData));
});

test('a Linear trigger made as not autonomous asks first, and one that never said stays as it was', () => {
  const r = runInChild(
    "const t=await import('./server/triggers.js');const made=[];" +
      "for(const autonomous of [false,true,undefined])made.push(await t.createTrigger({name:'x',autonomous}));" +
      "emit(made.map((x)=>[x.autonomous,!!x.asksFirst]));" +
      "t.patchTrigger(made[2].id,{autonomous:false});t.patchTrigger(made[0].id,{autonomous:true});emit([!!made[2].asksFirst,!!made[0].asksFirst]);",
    { ARIGAMI_DIR: tmpDir('arigami-trig-'), ARIGAMI_STATE_FILE: path.join(tmpDir('arigami-trig-'), 'state.json') }
  );
  if (!r.ok) throw new Error(r.error);
  expect(r.out).toEqual([[[false, true], [true, false], [false, false]], [true, false]]);
});
