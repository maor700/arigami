import { useStore } from '../lib/store.js';
import { useT } from '../lib/i18n.js';
import { hostClock } from '../lib/hostZone.js';

/** Under a schedule field: a cron expression runs by the clock of the host, which can differ from the clock of the reader. */
export default function HostZone({ className = '' }) {
  const t = useT();
  const { config } = useStore();
  const clock = hostClock(config?.timezone);
  if (!clock) return null;
  return <div className={className} data-host-zone={config.timezone}>{t('launcher.cron.hostZone', { zone: config.timezone, time: clock })}</div>;
}
