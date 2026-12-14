// Settings › Customization: how sessions look and read, and how the agents behave (PROMPT1). What an agent or a session
// inherits is in their own pages. The expert editor stays collapsed until opened (Instructions.jsx): the page should not
// invite casual edits, the defaults are meant to just work.
import { useStoreValue } from '../../lib/store.js';
import { useT } from '../../lib/i18n.js';
import Instructions from './Instructions.jsx';
import { BackgroundCall, SESSION_BLOCKS, SessionPrompts, SessionRows } from './SessionLook.jsx';
import StateSettings from './StateSettings.jsx';

export default function Customization() {
  const t = useT();
  const auth = useStoreValue((s) => s.auth);
  const admin = !!auth?.isAdmin || auth?.authMode === 'off';
  return (
    <>
      <p className="mb-4 text-sm text-fgdim">{t('customization.intro')}</p>
      <SessionRows />
      {admin && (
        <>
          <StateSettings />
          <BackgroundCall />
          <SessionPrompts />
        </>
      )}
      <Instructions without={SESSION_BLOCKS} />
    </>
  );
}
