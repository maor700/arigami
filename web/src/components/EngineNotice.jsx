// Says before the start that the picked engine is not connected, and where to connect it.
import { useEffect, useState } from 'react';
import { useT } from '../lib/i18n.js';
import { engineLabel, resolveEngine } from '../lib/engines.js';
import * as setupApi from '../lib/setup-api.js';
import { enginesFrom } from './setup/EngineConnect.jsx';
import { Button } from './ui/button.jsx';

/** The setup state of each engine, or null while it is not known. A sign-in that ends in another window shows up by itself. */
export function useEngines() {
  const [engines, setEngines] = useState(null);
  useEffect(() => {
    let live = true;
    const check = () => setupApi.overview().then((ov) => { if (live) setEngines(enginesFrom(ov)); }).catch(() => {});
    check();
    const id = setInterval(check, 4000);
    return () => { live = false; clearInterval(id); };
  }, []);
  return engines;
}

/** 'missing' = its program is not on this host, so no session can start · 'signed-out' = it may still work (a key in the environment). */
export function engineProblem(engines, engine) {
  const cap = engines?.[resolveEngine(engine)];
  if (!cap || cap.ok) return null;
  return cap.data?.cli === false ? 'missing' : 'signed-out';
}

export function EngineNotice({ engine, problem }) {
  const t = useT();
  if (!problem) return null;
  const name = engineLabel(resolveEngine(engine));
  return (
    <div role="status" data-engine-notice={problem} className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-hair bg-panel px-3 py-2.5">
      <div className="min-w-0 flex-1 basis-56">
        <div className="text-sm font-medium text-fg">{t(`launcher.engine.${problem}`, { engine: name })}</div>
        <div className="text-xs leading-snug text-fgdim">{t('launcher.engine.keeps')}</div>
      </div>
      <Button asChild variant="outline" size="sm"><a href="#/settings/connections/claude">{t('rail.engine.connect', { engine: name })}</a></Button>
    </div>
  );
}
