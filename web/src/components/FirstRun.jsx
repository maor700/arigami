import { useState } from 'react';
import { createSession } from '../lib/createSession.js';
import { getTaskDraft, setTaskDraft } from '../lib/taskDraft.js';
import { getDraft, setDraft } from '../lib/store.js';
import { Icon } from '../lib/icons.js';
import { useT, fieldDir, withoutIsolates } from '../lib/i18n.js';
import { Logo } from './Logo.jsx';
import { Button } from './ui/button.jsx';
import { Tip } from './ui/tooltip.jsx';
import { useEngines } from './EngineNotice.jsx';
import { anyEngineConnected } from './setup/EngineConnect.jsx';
import { faArrowUp, faCamera, faComment, faCodeBranch, faEnvelope } from '@fortawesome/free-solid-svg-icons';

// F8: no sessions yet → one question ("What would you like me to do?"), three
// suggestion chips, and a small "Advanced" link to the full launcher. The
// text becomes the first session's opening prompt; the session starts in the
// default workspace with the host's default permission mode. No Linear, no
// permission-mode jargon on the very first screen.
export const FIRST_RUN_CHIPS = [
  { id: 'screenshot', icon: faCamera, label: 'launcher.firstRun.chip.screenshot', prompt: 'launcher.firstRun.chip.screenshot.prompt' },
  { id: 'whatsapp', icon: faComment, label: 'launcher.firstRun.chip.whatsapp', prompt: 'launcher.firstRun.chip.whatsapp.prompt' },
  { id: 'clone', icon: faCodeBranch, label: 'launcher.firstRun.chip.clone', prompt: 'launcher.firstRun.chip.clone.prompt' },
];

const MAIL_CHIP = { id: 'mail', icon: faEnvelope, label: 'launcher.firstRun.chip.mail', prompt: 'launcher.firstRun.chip.mail.prompt' };

function Chips({ chips, onPick }) {
  const t = useT();
  return (
    <div className="mt-3 flex flex-wrap justify-center gap-2">
      {chips.map((c) => (
        <Button key={c.id} variant="outline" size="sm" data-testid={`first-run-chip-${c.id}`} onClick={() => onPick(withoutIsolates(t(c.prompt)))}>
          <Icon icon={c.icon} /> {t(c.label)}
        </Button>
      ))}
    </div>
  );
}

/** The same question and suggestions in the empty chat of the only session. A suggestion fills the message field. */
export function FirstChatIdeas({ sessionId }) {
  const t = useT();
  const pick = (text) => {
    const typed = getDraft(sessionId).text.trim();
    setDraft(sessionId, { text: typed ? `${typed}\n${text}` : text });
    window.dispatchEvent(new CustomEvent('host:draft-restored', { detail: { sessionId } }));
    window.dispatchEvent(new CustomEvent('host:focus-input'));
  };
  return (
    <div data-first-chat className="flex flex-col items-center px-4 pt-10 text-center font-sans">
      <div className="mb-1 text-xl leading-tight font-semibold tracking-tight text-fg">{t('launcher.firstRun.heading')}</div>
      <div className="max-w-[28.75rem] text-sm leading-relaxed text-fgdim">{t('launcher.firstRun.sub')}</div>
      <Chips chips={[...FIRST_RUN_CHIPS.filter((c) => c.id !== 'clone'), MAIL_CHIP]} onPick={pick} />
    </div>
  );
}

export default function FirstRun({ config, onCreated, onOpenLauncher, onNeedsSetup }) {
  const t = useT();
  const [val, setValState] = useState(getTaskDraft);
  const setVal = (text) => { setValState(text); setTaskDraft(text); };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  // Is an engine (Claude, Codex or Gemini) connected? null = not known yet (never blocks; the host's own card still catches it).
  const engines = useEngines();
  const needsEngine = !!engines && !anyEngineConnected(engines);

  const submit = async () => {
    if (busy) return; // guard: Enter can fire while a POST is already in flight
    if (needsEngine) { onNeedsSetup?.(); return; } // an unanswerable first message would only fail with "Not logged in"
    const prompt = val.trim();
    if (!prompt) {
      setError(t('launcher.firstRun.emptyError'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const session = await createSession({
        prompt,
        cwd: config?.defaultCwd || undefined,
        permissionMode: 'bypassPermissions',
      });
      setTaskDraft('');
      onCreated(session);
    } catch (e) {
      setError(t('launcher.firstRun.createError', { msg: String(e.message || e) }));
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-1 flex-col items-center justify-center bg-bg p-6 text-fg">
      <Logo size="3rem" className="mb-4" />
      <div className="mb-1 text-2xl leading-tight font-semibold tracking-tight">{t('launcher.firstRun.heading')}</div>
      <div className="mb-5 max-w-[28.75rem] text-center text-sm leading-relaxed text-fgdim">{t('launcher.firstRun.sub')}</div>
      {needsEngine && (
        <div role="status" data-testid="first-run-connect" className="mb-3 flex w-[28.75rem] max-w-[92%] flex-col gap-2 rounded-lg border border-hair bg-panel px-4 py-3">
          <div className="text-sm font-medium text-fg">{t('launcher.firstRun.needEngineTitle')}</div>
          <div className="text-xs leading-snug text-fgdim">{t('launcher.firstRun.needEngineBody')}</div>
          <Button variant="primary" onClick={onNeedsSetup} className="self-start">
            {t('launcher.firstRun.needEngineBtn')}
          </Button>
        </div>
      )}
      <div className="flex w-[28.75rem] max-w-[92%] items-end gap-2 rounded-lg border border-input bg-panel px-3 py-2.5 transition-[border-color,box-shadow] focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/35">
        <textarea
          value={val}
          onChange={(e) => setVal(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } }}
          placeholder={t('launcher.firstRun.placeholder')}
          rows={2}
          autoFocus
          dir={fieldDir(val)}
          data-testid="first-run-prompt"
          className="min-w-0 flex-1 resize-none bg-transparent text-sm leading-snug outline-none placeholder:text-muted-foreground"
        />
        <Tip label={t('launcher.firstRun.createTitle')}>
          <Button variant={needsEngine ? 'default' : 'primary'} size="icon" onClick={submit} disabled={busy} aria-label={t('launcher.firstRun.createTitle')}>
            {busy ? '…' : <Icon icon={faArrowUp} />}
          </Button>
        </Tip>
      </div>
      <Chips chips={FIRST_RUN_CHIPS} onPick={(text) => { setVal(text); setError(null); }} />
      {error && <div role="alert" className="mt-3 text-xs text-err">{error}</div>}
      <button
        type="button"
        onClick={onOpenLauncher}
        className="mt-6 cursor-pointer text-xs text-fgdim underline-offset-2 outline-none hover:underline focus-visible:outline-2 focus-visible:outline-ring coarse:min-h-11"
      >
        {t('launcher.firstRun.advanced')}
      </button>
    </div>
  );
}
