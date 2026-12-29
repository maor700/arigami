import { useStore } from '../lib/store.js';
import { useT } from '../lib/i18n.js';

// RESUME: the screen under it is the cached one, so it stays until the replay and the gap of the open chat have landed.
export const isOffline = (s) => s.conn !== 'open' || s.syncing;

/** The state of the link to the host, or nothing while the link is up. `className` places it. */
export default function ConnState({ className = '' }) {
  const t = useT();
  const s = useStore();
  if (!isOffline(s)) return null;
  // CHATWS: "host offline" is misleading when it is the phone that lost its network, so after a first link it says "reconnecting…"
  const text = s.reconnecting || s.syncing ? 'reconnecting' : s.conn === 'connecting' ? 'connecting' : 'offline';
  return (
    <span role="status" data-conn-state={s.conn !== 'open' ? s.conn : 'syncing'} className={`inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground ${className}`}>
      <span className={`size-1.5 shrink-0 rounded-full ${s.conn === 'open' ? 'bg-warn' : 'bg-err'}`} aria-hidden="true" />
      <span className="truncate">{t(`chrome.conn.${text}`)}</span>
    </span>
  );
}
