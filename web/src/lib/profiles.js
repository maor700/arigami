// The named permission profiles, and the engines a session with one cannot run on.
import { useEffect, useState } from 'react';
import { api } from './api.js';
import { engineOptions } from './engines.js';
import { useT } from './i18n.js';

/** Named profiles as [id, name]; `on` = this host can run restricted sessions. */
export function useProfiles(enabled = true) {
  const [s, setS] = useState({ list: [], on: false, engines: [] });
  useEffect(() => {
    if (!enabled) return;
    api.get('/session-profiles').then((r) => setS({ on: !!r.sandbox, engines: r.engines || [], list: Object.entries({ ...r.builtin, ...r.profiles }).map(([id, p]) => [id, p.name || id]).sort((a, b) => a[1].localeCompare(b[1])) })).catch(() => {});
  }, [enabled]);
  return s;
}

/** { engine: why } for the engines a session with this profile cannot run on. */
export function useBlockedEngines(profile) {
  const t = useT();
  const { engines } = useProfiles(!!profile);
  if (!profile || !engines.length) return {};
  return Object.fromEntries(engineOptions().filter((o) => !engines.includes(o.value)).map((o) => [o.value, t('perm.engineBlocked', { engine: o.label })]));
}
