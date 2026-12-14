// The owner edits a sent message in place, flips between its versions, or opens a new session from it
// (GET / POST /sessions/:id/edit, /version, /fork).
import { useEffect, useId, useRef, useState } from 'react';
import { ChevronLeftIcon, ChevronRightIcon, GitBranchIcon, PencilLineIcon } from 'lucide-react';
import { api } from '../lib/api.js';
import { confirmDialog } from '../lib/confirm.js';
import { getState, useStore } from '../lib/store.js';
import { toast, toastError } from '../lib/toast.js';
import { dirOf, useT } from '../lib/i18n.js';
import { Button } from './ui/index.js';

const BLOCKED = ['working', 'waiting', 'switching'];
const SHOWN = 3;

const reasonOf = (e, t) => {
  const code = e?.body?.code;
  return BLOCKED.includes(code) ? t(`chat.edit.why.${code}`) : e?.body?.error || e?.message || String(e);
};
/** "one answer", "2 answers": the languages differ in which numbers have a form of their own. */
const count = (t, key, n) => t(`${key}.${n < 3 ? n : 'many'}`, { n });

/** "2/2" under an edited message. */
export function Versions({ sessionId, event, busy }) {
  const t = useT();
  const v = event.versions;
  if (!v) return null;
  const flip = async (version) => {
    const stops = (getState().sessions.find((s) => s.id === sessionId)?.bg || []).filter((b) => b.status === 'running').length;
    if (stops && !(await confirmDialog({ title: t('chat.version.confirm'), body: `${count(t, 'chat.edit.stops', stops)}.`, confirmLabel: t('chat.version.confirm.ok') }))) return;
    try {
      await api.post(`/sessions/${sessionId}/version`, { seq: event.seq, version });
    } catch (e) {
      toastError(reasonOf(e, t));
    }
  };
  const step = 'inline-flex size-6 cursor-pointer items-center justify-center rounded-md hover:bg-[var(--term-hover)] hover:text-[var(--term-fg)] disabled:pointer-events-none disabled:opacity-40 coarse:size-11 [&_svg]:size-3.5 rtl:[&_svg]:-scale-x-100';
  return (
    <span data-versions role="group" aria-label={t('chat.version', { n: v.version, of: v.count })} className="inline-flex items-center text-xs text-[var(--term-dim)]">
      <button type="button" className={step} aria-label={t('chat.version.prev')} disabled={busy || v.version <= 1} onClick={() => flip(v.version - 1)}><ChevronLeftIcon /></button>
      <span dir="ltr" aria-hidden="true">{v.version}/{v.count}</span>
      <button type="button" className={step} aria-label={t('chat.version.next')} disabled={busy || v.version >= v.count} onClick={() => flip(v.version + 1)}><ChevronRightIcon /></button>
    </span>
  );
}

export function MessageActions({ sessionId, event, onEdit, RowAction }) {
  const t = useT();
  const [forking, setForking] = useState(false);
  const fork = async () => {
    if (forking) return;
    setForking(true);
    try {
      const s = await api.post(`/sessions/${sessionId}/fork`, { seq: event.seq });
      window.location.hash = `#/session/${encodeURIComponent(s.id)}`;
      toast(t('chat.fork.opened'));
    } catch (e) {
      toastError(reasonOf(e, t));
    }
    setForking(false);
  };
  if (event.notOwner) return null;
  return (
    <>
      <span data-msg-edit className="contents"><RowAction label={t('chat.edit.open')} onClick={onEdit}><PencilLineIcon /></RowAction></span>
      <RowAction label={t('chat.fork')} onClick={fork}><GitBranchIcon /></RowAction>
    </>
  );
}

// In the order of how much it matters that it stays: what other people see first.
const KINDS = ['sent', 'outside', 'commits', 'files', 'sessions', 'helpers', 'processes'];

/** What really happened since the message. An edit undoes none of it. */
export function Happened({ happened }) {
  const t = useT();
  const [all, setAll] = useState(false);
  const rows = KINDS.map((kind) => [kind, (happened[kind] || []).map((x) => (typeof x === 'string' ? x : x.title))]).filter(([, items]) => items.length);
  const hidden = rows.some(([, items]) => items.length > SHOWN);
  return (
    <div data-happened className="mt-2 text-xs leading-relaxed text-muted-foreground">
      <p>{rows.length ? t('chat.edit.stays') : t('chat.edit.nothing')}</p>
      {rows.length > 0 && (
        <ul className="mt-1 max-h-48 space-y-0.5 overflow-y-auto thin-scroll" tabIndex={hidden && all ? 0 : undefined}>
          {rows.map(([kind, items]) => (
            <li key={kind} data-kind={kind} className="[overflow-wrap:anywhere]">
              <span className="text-foreground">{count(t, `chat.edit.${kind}`, items.length)}</span>{': '}
              {(all ? items : items.slice(0, SHOWN)).map((x, i) => <span key={i}>{i > 0 && ', '}<bdi>{x}</bdi></span>)}
              {!all && items.length > SHOWN && '…'}
            </li>
          ))}
        </ul>
      )}
      {hidden && <button type="button" onClick={() => setAll(!all)} className="cursor-pointer underline underline-offset-2 hover:text-foreground coarse:min-h-11">{all ? t('chat.less') : t('chat.edit.showAll')}</button>}
      {happened.stops?.length > 0 && <p className="mt-1 text-warn" data-kind="stops">{count(t, 'chat.edit.stops', happened.stops.length)}: {happened.stops.map((x, i) => <span key={i}>{i > 0 && ', '}<bdi>{x}</bdi></span>)}</p>}
    </div>
  );
}

export function EditMessage({ sessionId, event, onClose }) {
  const t = useT();
  const note = useId();
  const box = useRef(null);
  const session = useStore().sessions.find((s) => s.id === sessionId);
  const [info, setInfo] = useState(null);
  const [text, setText] = useState(null);
  const [failed, setFailed] = useState(null);
  const [busy, setBusy] = useState(false);
  const state = session?.claude?.state;

  useEffect(() => {
    let live = true;
    api.get(`/sessions/${sessionId}/edit?seq=${event.seq}`).then((r) => {
      if (!live) return;
      setInfo(r);
      setText((cur) => cur ?? r.text);
    }).catch((e) => live && setFailed(e));
    return () => { live = false; };
  }, [sessionId, event.seq, state, session?.action, session?.switchingEngine]);
  const ready = text !== null;
  useEffect(() => {
    const el = box.current;
    if (ready && el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
  }, [ready]);

  const blocked = info?.blocked?.code;
  const ok = info && !blocked && !info.missing.length && !busy && (text.trim() || info.files.length > 0);
  const send = async () => {
    if (!ok) return;
    setBusy(true);
    setFailed(null);
    try {
      await api.post(`/sessions/${sessionId}/edit`, { seq: event.seq, text });
      onClose();
    } catch (e) {
      setFailed(e);
      setBusy(false);
    }
  };
  const onKeyDown = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); }
    else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); }
  };
  return (
    <div data-edit-box onKeyDown={onKeyDown} className="my-4 rounded-xl border border-ring bg-card p-3 text-card-foreground shadow-card">
      {ready ? (
        <textarea
          ref={box}
          dir={dirOf(text)}
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-label={t('chat.edit.label')}
          aria-describedby={note}
          className="thin-scroll max-h-80 min-h-16 w-full resize-none bg-transparent text-[15px] leading-relaxed text-foreground outline-none"
          style={{ fieldSizing: 'content' }}
        />
      ) : <div className="min-h-16" aria-busy={!failed}>{!failed && <span className="host-spinner inline-block size-3" />}</div>}
      <div id={note} className="border-t border-border pt-2">
        {info && (
          <>
            {info.files.length > 0 && <p className="mb-1 text-xs text-muted-foreground">{t('chat.edit.attached')}: {info.files.map((f, i) => <span key={i}>{i > 0 && ', '}<bdi>{f}</bdi></span>)}</p>}
            <p className="text-xs leading-relaxed text-muted-foreground">{t('chat.edit.from')} {count(t, 'chat.edit.answers', info.answers)}</p>
            <Happened happened={info.happened} />
          </>
        )}
        {(blocked || info?.missing.length > 0 || failed) && (
          <p role="alert" data-edit-refused={blocked || ''} className="mt-2 text-xs leading-relaxed text-warn" dir="auto">
            {blocked ? t(`chat.edit.why.${blocked}`) : info?.missing.length ? t('chat.edit.missing', { files: info.missing.join(', ') }) : reasonOf(failed, t)}
          </p>
        )}
      </div>
      <div className="mt-2.5 flex flex-wrap justify-end gap-2">
        <Button variant="outline" size="sm" onClick={onClose}>{t('chat.edit.cancel')}</Button>
        <Button variant="primary" size="sm" data-edit-send disabled={!ok} onClick={send}>{busy && <span className="host-spinner size-3" />}{t('chat.edit.send')}</Button>
      </div>
    </div>
  );
}

/** The line in a chat that began as a copy of another one. */
export function ForkedLine({ event }) {
  const t = useT();
  return (
    <div role="separator" data-forked={event.from} className="my-5 flex items-center gap-3 text-xs text-[var(--term-dim)]">
      <span className="h-px flex-1 bg-[var(--term-border)]" />
      <span className="min-w-0 text-center">
        {t('chat.forked')} <a className="underline underline-offset-2 hover:text-[var(--term-fg)]" href={`#/session/${encodeURIComponent(event.from)}`}><bdi>{event.title}</bdi></a>
      </span>
      <span className="h-px flex-1 bg-[var(--term-border)]" />
    </div>
  );
}
