// Settings › Health: is everything well? The load of the machine, the sessions and their quotas, incidents, and budgets.
import { useT } from '../../lib/i18n.js';
import { MachinePanel } from '../Machine.jsx';
import Budgets from './Budgets.jsx';
import Health from './Health.jsx';
import { Section } from './shared.jsx';

export default function HealthPage() {
  const t = useT();
  return (
    <>
      <Section id="resources" title={t('machine.title')} first><MachinePanel /></Section>
      <Health />
      <Budgets />
    </>
  );
}
