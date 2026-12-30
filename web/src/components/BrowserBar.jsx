// The buttons a hidden browser has no window for: back, forward, reload, the address — in the enlarged view, over the
// picture of the page (ScreenModal.jsx). They work in control only, like every input.
import { useState } from 'react';
import { AppWindowIcon, ArrowLeftIcon, ArrowRightIcon, RotateCwIcon } from 'lucide-react';
import { screenNav } from '../lib/useScreenConnection.js';
import { api } from '../lib/api.js';
import { toastError } from '../lib/toast.js';
import { useT } from '../lib/i18n.js';
import { Button, Input } from './ui/index.js';

export default function BrowserBar({ sessionId, page, interactive, hidden, onWindow }) {
  const t = useT();
  const [draft, setDraft] = useState(null); // what the owner types; null = the page's own address
  const [busy, setBusy] = useState(false);
  const nav = (action) => () => screenNav(sessionId, action);
  const go = (e) => {
    e.preventDefault();
    if (draft?.trim()) screenNav(sessionId, 'go', draft.trim());
    setDraft(null);
    document.activeElement?.blur?.();
  };
  const toWindow = async () => {
    setBusy(true);
    try {
      const r = await api.post(`/sessions/${sessionId}/browser/window`, { window: true });
      if (r?.ok === false) throw new Error(r.error);
      onWindow();
    } catch (e) {
      toastError(e);
      setBusy(false);
    }
  };
  // An address reads left to right in every language, and so do the browser's buttons.
  return (
    <form dir="ltr" onSubmit={go} data-browser-bar="" className="flex items-center gap-1 border-b border-border px-2 py-1 md:px-3">
      <Button type="button" variant="ghost" size="icon-sm" disabled={!interactive} onClick={nav('back')} title={t('float.back')} aria-label={t('float.back')}><ArrowLeftIcon /></Button>
      <Button type="button" variant="ghost" size="icon-sm" disabled={!interactive} onClick={nav('forward')} title={t('float.forward')} aria-label={t('float.forward')}><ArrowRightIcon /></Button>
      <Button type="button" variant="ghost" size="icon-sm" disabled={!interactive} onClick={nav('reload')} title={t('float.reload')} aria-label={t('float.reload')}><RotateCwIcon /></Button>
      <Input
        value={draft ?? page.url}
        readOnly={!interactive}
        onFocus={(e) => e.target.select()}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => setDraft(null)}
        inputMode="url"
        enterKeyHint="go"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        aria-label={t('float.address')}
        className="min-w-0 flex-1 text-xs"
      />
      {hidden && (
        <Button type="button" variant="ghost" size="icon-sm" data-browser-window="" disabled={busy} onClick={toWindow} title={t('float.window')} aria-label={t('float.window')}><AppWindowIcon /></Button>
      )}
    </form>
  );
}
