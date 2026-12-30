// Settings › General: how the app looks and reads, on this device (theme, language, sizes, direction, accent colour).
// The origami logo chooser stays out of the UI (SETTINGS-IA §1.1 #4).
import { useEffect, useState } from 'react';
import { api } from '../../lib/api.js';
import { toastError } from '../../lib/toast.js';
import { usePrefs, setPrefs, UI_SCALE_IDS } from '../../lib/prefs.js';
import { DEFAULT_ACCENT } from '../../lib/logos.js';
import { LANGS, LANG_IDS } from '../../lib/langs.js';
import { useT } from '../../lib/i18n.js';
import { Field, Segmented, Section, Toggle, BTN_SM, INPUT } from './shared.jsx';
import ChatTextSize from './ChatTextSize.jsx';

/** The browser an agent works in: how it is shown here, and whether it has a window on the computer that runs Arigami. */
function AgentBrowser() {
  const prefs = usePrefs();
  const t = useT();
  const [win, setWin] = useState(null); // 'hidden' | 'window'; null = never hidden on this host
  useEffect(() => {
    api.get('/screen/settings').then((r) => setWin(r?.browserWindow || null)).catch(() => {});
  }, []);
  const save = async (v) => {
    const was = win;
    setWin(v);
    try {
      await api.put('/screen/settings', { browserWindow: v });
    } catch (e) {
      setWin(was);
      toastError(e);
    }
  };
  return (
    <Section id="agent-browser" title={t('float.title')}>
      <Field label={t('settings.floatBrowser')} hint={t('settings.floatBrowser.hint')}>
        <Toggle on={prefs.floatBrowser} onChange={(on) => setPrefs({ floatBrowser: on })} />
      </Field>
      {win && (
        <Field label={t('settings.browserWindow')} hint={t('settings.browserWindow.hint')}>
          <Segmented value={win} onChange={save} options={['hidden', 'window'].map((v) => ({ value: v, label: t(`settings.browserWindow.${v}`) }))} />
        </Field>
      )}
    </Section>
  );
}

export default function General() {
  const prefs = usePrefs();
  const t = useT();
  const lightDark = [
    { value: 'light', label: t('common.light') },
    { value: 'dark', label: t('common.dark') },
  ];

  return (
    <>
      <Section id="chrome" title={t('settings.appearance')} first>
        <Field label={t('settings.theme')} hint={t('settings.theme.hint')}>
          <Segmented
            value={prefs.themeMode}
            onChange={(v) => setPrefs({ themeMode: v })}
            options={[{ value: 'system', label: t('common.system') }, ...lightDark]}
          />
        </Field>
        <Field label={t('settings.termTheme')} hint={t('settings.termTheme.hint')}>
          <Segmented
            value={prefs.termTheme}
            onChange={(v) => setPrefs({ termTheme: v })}
            options={[{ value: 'auto', label: t('settings.chatTheme.auto') }, ...lightDark]}
          />
        </Field>
        <Field label={t('settings.language')} hint={t('settings.language.hint')}>
          <select
            value={prefs.language}
            onChange={(e) => setPrefs({ language: e.target.value })}
            className={`${INPUT} cursor-pointer`}
          >
            <option value="auto">{t('settings.language.auto')}</option>
            {LANG_IDS.map((id) => (
              <option key={id} value={id}>{LANGS[id].label}</option>
            ))}
          </select>
        </Field>
        <Field label={t('settings.uiScale')} hint={t('settings.uiScale.hint')}>
          <Segmented
            value={prefs.uiScale}
            onChange={(v) => setPrefs({ uiScale: v })}
            options={UI_SCALE_IDS.map((id) => ({ value: id, label: t(`settings.uiScale.${id}`) }))}
          />
        </Field>
        <ChatTextSize />
        <Field label={t('settings.textDir')} hint={t('settings.textDir.hint')}>
          <Segmented
            value={prefs.termDir}
            onChange={(v) => setPrefs({ termDir: v })}
            options={[
              { value: 'auto', label: t('common.auto') },
              { value: 'ltr', label: t('common.ltr') },
              { value: 'rtl', label: t('common.rtl') },
            ]}
          />
        </Field>
        <Field label={t('settings.accent')} hint={t('settings.accent.hint')}>
          <span className="flex items-center gap-2">
            <label className="relative flex h-[1.625rem] w-[2.375rem] cursor-pointer coarse:h-11 coarse:w-11 items-center justify-center overflow-hidden rounded-md border border-input">
              <span className="absolute inset-0" style={{ background: prefs.accent || DEFAULT_ACCENT }} />
              <input
                type="color"
                value={prefs.accent || DEFAULT_ACCENT}
                onChange={(e) => setPrefs({ accent: e.target.value })}
                className="absolute inset-0 cursor-pointer opacity-0"
                aria-label={t('settings.accent')}
              />
            </label>
            <code dir="ltr" className="font-mono text-xs text-fgdim">{prefs.accent || DEFAULT_ACCENT}</code>
            {prefs.accent ? (
              <button type="button" onClick={() => setPrefs({ accent: '' })} className={BTN_SM}>
                {t('common.reset')}
              </button>
            ) : null}
          </span>
        </Field>
      </Section>
      <AgentBrowser />
    </>
  );
}
