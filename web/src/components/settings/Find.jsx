// "Find a setting" — a jump list for the common settings that live in different
// pages (theme, language, text size, accent, notifications, voice, memory…),
// and for the pages themselves. Typing filters a small index: every typed word
// must be in the translated name, the translated keywords (`settings.find.kw.<key>`)
// or the English keywords. Picking one goes to #/settings/<page>/<section>, which scrolls to it (and
// opens the Advanced drawer when the section lives in one).
import { useId, useState } from 'react';
import { SearchIcon } from 'lucide-react';
import { useT } from '../../lib/i18n.js';

// [i18n key of the setting's own name, page, section ('' = the page itself), extra keywords]
export const SETTINGS_INDEX = [
  ['settings.theme', 'appearance', 'chrome', 'dark light mode system appearance'],
  ['rail.chatTheme', 'appearance', 'chrome', 'chat theme dark light terminal'],
  ['settings.language', 'appearance', 'chrome', 'hebrew english rtl direction'],
  ['settings.uiScale', 'appearance', 'chrome', 'interface size zoom large small'],
  ['settings.fontSize', 'appearance', 'chrome', 'chat text size font bigger smaller'],
  ['settings.accent', 'appearance', 'chrome', 'colour color brand'],
  ['float.title', 'appearance', 'agent-browser', 'browser chrome floating window hidden picture agent web'],
  ['remote.title', 'access', 'remote', 'remote access phone mobile iphone android tailscale vpn tunnel https outside network qr'],
  ['settings.pushTitle', 'notifications', 'notifications', 'notifications push alerts browser iphone home screen'],
  ['settings.notify.whatsapp', 'notifications', 'notifications', 'whatsapp jid notify target owner number'],
  ['chrome.voice.section', 'voice', 'voice', 'voice microphone dictation hotkey'],
  ['memory.title', 'memory', 'memory', 'memory learning brain'],
  ['brain.heartbeatTitle', 'memory', 'heartbeat', 'heartbeat schedule'],
  ['telemetry.title', 'host', 'telemetry', 'telemetry usage analytics privacy'],
  ['row.look', 'customization', 'session-rows', 'session rows list layout lines order group status'],
  ['look.summary', 'customization', 'summary', 'summary brief tldr goal fields'],
  ['states.title', 'customization', 'states', 'state status colour color icon working waiting done'],
  ['look.background', 'customization', 'background-call', 'background call engine model name summary off haiku'],
  ['look.prompts', 'customization', 'session-prompts', 'prompt instructions name summary title'],
  ['settings.connections.claude', 'accounts', 'claude', 'claude codex gemini agy google account login engine'],
  ['settings.connections.channels', 'connections', 'channels', 'whatsapp slack channels'],
  ['host.backup', 'host', 'backup', 'backup restore export'],
  ['machine.title', 'health', 'resources', 'machine resources cpu memory disk'],
  ['auth.settings.title', 'access', 'users', 'users access pairing pair code device invite sign in login'],
  ['settings.danger', 'host', 'danger', 'reset clear preferences'],
  ['host.defaultEngine', 'accounts', 'default-engine', 'default engine claude codex gemini new session'],
  ['vault.section', 'passwords', 'passwords', 'password passwords vault keepass login sign in'],
  ['settings.cat.health', 'health', '', 'health incidents budget budgets quota limits load'],
  ['settings.cat.permissions', 'permissions', '', 'permission permissions sandbox security bypass approve allow block ask tools network folders profile'],
  ['settings.cat.extensions', 'extensions', '', 'extension extensions plugin plugins add-on tab install'],
  ['settings.cat.host', 'host', '', 'host server version update upgrade restart'],
  ['settings.cat.connections', 'connections', '', 'connection connections integrations mcp composio gmail slack linear github'],
];

export function findSettings(query, t, index = SETTINGS_INDEX) {
  const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const local = (key) => { const id = `settings.find.kw.${key}`; const s = t(id); return s === id ? '' : s; };
  return index
    .map(([key, cat, section, kw]) => ({ key, cat, section, label: t(key), hay: `${t(key)} ${local(key)} ${kw}`.toLowerCase() }))
    .filter((e) => words.every((w) => e.hay.includes(w)))
    .slice(0, 6);
}

export default function SettingsFind() {
  const t = useT();
  const id = useId();
  const [q, setQ] = useState('');
  const results = findSettings(q, t);
  return (
    <div className="relative ms-auto min-w-0 max-w-56 flex-1" data-settings-find>
      <SearchIcon aria-hidden="true" className="pointer-events-none absolute start-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
      <input
        type="search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape' && q) { e.stopPropagation(); setQ(''); } }}
        aria-label={t('settings.find')}
        aria-controls={q ? `${id}-r` : undefined}
        placeholder={t('settings.find')}
        dir="auto"
        className="h-8 w-full min-w-0 rounded-md border border-input bg-background ps-7 pe-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35 coarse:h-11"
      />
      {q && (
        <ul id={`${id}-r`} className="absolute inset-x-0 top-full z-20 mt-1 overflow-hidden rounded-md border border-border bg-popover py-1 shadow-md">
          {results.length === 0 && <li className="px-3 py-2 text-xs text-muted-foreground">{t('settings.find.none')}</li>}
          {results.map((r) => (
            <li key={r.key}>
              <a
                href={`#/settings/${r.cat}${r.section ? `/${r.section}` : ''}`}
                onClick={() => setQ('')}
                className="flex min-h-8 items-center justify-between gap-2 px-3 py-1.5 text-sm text-foreground no-underline hover:bg-muted focus-visible:bg-muted coarse:min-h-11"
              >
                <span className="min-w-0 truncate">{r.label}</span>
                {r.section && <span className="shrink-0 text-xs text-muted-foreground">{t(`settings.cat.${r.cat}`)}</span>}
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
