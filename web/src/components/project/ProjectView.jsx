// A project at a glance: the goal, how far along it is, what waits for the owner, what runs, what comes next. It reads the
// manager's plan and the state of every session (GET /sessions/:id/orchestration, lib/project-plan.js), never a chat.
import { useCallback, useEffect, useState } from 'react';
import { Plus, TriangleAlert } from 'lucide-react';
import { api } from '../../lib/api.js';
import { confirmDialog } from '../../lib/confirm.js';
import { goToTab, chatTabOf } from '../../lib/go.js';
import { useT } from '../../lib/i18n.js';
import { outputsOf, progressOf, projectRows } from '../../lib/project-plan.js';
import { getDraft, setDraft, useStore } from '../../lib/store.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useIsDesktop } from '../../lib/useMedia.js';
import BidiText from '../BidiText.jsx';
import { sessionTitle } from '../session-state/index.js';
import { Brief, BriefTools } from '../side/Brief.jsx';
import { NextStep, OutputList } from '../side/cards.jsx';
import { CardList } from '../side/Overview.jsx';
import { Button } from '../ui/button.jsx';
import TaskGroup from './TaskGroup.jsx';

const POLL_MS = 3500;
// Above the groups the view already has them.
const SAID = ['brief', 'outputs'];

function useProject(id, active) {
  const [got, setGot] = useState({});
  const load = useCallback(() => api.get(`/sessions/${id}/orchestration`).then((data) => setGot({ data }), (e) => setGot((g) => ({ ...g, error: e.message || String(e) }))), [id]);
  useEffect(() => {
    if (!active) return;
    load();
    const timer = setInterval(load, POLL_MS); // a plan is a file the manager writes: nothing announces it
    return () => clearInterval(timer);
  }, [active, load]);
  return { ...got, load };
}

/** `narrow`: beside the chat. */
export default function ProjectView({ session, active, narrow = false }) {
  const t = useT();
  const desktop = useIsDesktop();
  const { sessions } = useStore();
  const { data, error, load } = useProject(session.id, active);
  const compact = narrow || !desktop;

  const stop = async ({ child, title }) => {
    const ok = await confirmDialog({ title: t('project.stopTitle', { title }), body: t('chat.killWorkerCleanup'), confirmLabel: t('chat.killWorkerConfirm'), danger: true });
    if (!ok) return;
    try {
      await api.del(`/sessions/${child.id}?runCleanup=true`);
      toastSuccess(t('project.stopped', { title }));
      load();
    } catch (e) { toastError(e); }
  };
  // Which session does a task again, and how, is the manager's decision: it gets a message.
  const retry = async ({ id, title }) => {
    try {
      await api.post(`/sessions/${session.id}/message`, { text: `Please retry orchestration node "${id}" — relaunch its worker (kill the old one with cleanup first if it's still around), per the dispatch protocol.` });
      toastSuccess(t('project.retried', { title }));
    } catch (e) { toastError(e); }
  };
  const add = () => {
    if (!getDraft(session.id).text) setDraft(session.id, { text: t('project.addDraft') });
    goToTab(session.id, chatTabOf(session));
    setTimeout(() => window.dispatchEvent(new CustomEvent('host:focus-input')));
  };

  if (!data)
    return error
      ? <p className="flex items-center gap-2 p-4 text-sm text-destructive"><TriangleAlert className="size-4 shrink-0" /> <span dir="auto">{error}</span></p>
      : <div data-project-loading="" className="p-4"><span className="host-spinner block size-4" /></div>;

  const rows = projectRows(data, sessions);
  const { done, total } = progressOf(rows);
  const outputs = outputsOf(data);
  const group = (id) => ({ id, rows: rows.filter((r) => r.group === id), narrow: compact, onStop: stop, onRetry: retry });
  return (
    <div data-project-view={narrow ? 'side' : 'tab'} className="thin-scroll min-h-0 flex-1 overflow-y-auto bg-background">
      <div className={`mx-auto flex max-w-3xl flex-col ${compact ? 'gap-4 px-3 py-3' : 'gap-5 px-4 py-5'}`}>
        <div>
          <div className="flex items-start gap-1">
            <BidiText as="h2" text={data.plan?.task || sessionTitle(session)} data-project-goal="" className={`min-w-0 flex-1 leading-snug font-medium text-foreground ${compact ? 'text-sm' : 'text-base'}`} />
            <span className="flex shrink-0 items-center gap-1"><BriefTools session={session} /></span>
          </div>
          <div className="mt-2"><Brief session={session} goal={!data.plan?.task}><NextStep session={session} /></Brief></div>
          {total > 0 && (
            <div className="mt-3 flex items-center gap-3 text-xs text-muted-foreground">
              <span className="shrink-0 tabular-nums">{t('project.progress', { done, total })}</span>
              <div role="progressbar" aria-label={t('project.progressLabel')} aria-valuemin={0} aria-valuemax={total} aria-valuenow={done} className="h-1 flex-1 overflow-hidden rounded-full bg-muted">
                <div className="h-full rounded-full bg-foreground/70 transition-[width]" style={{ width: `${(done / total) * 100}%` }} />
              </div>
            </div>
          )}
        </div>
        {data.planError && !data.plan && <p data-plan-error="" className="rounded-lg border border-border bg-muted/50 px-3 py-2 text-xs text-muted-foreground" title={data.planError}>{t('project.noPlan')}</p>}
        <TaskGroup {...group('need')} />
        <TaskGroup {...group('work')} />
        <TaskGroup {...group('next')} closed={narrow} />
        <TaskGroup {...group('finished')} closed />
        {!rows.length && <p className="py-4 text-center text-sm text-muted-foreground">{t('project.empty')}</p>}
        {outputs.length > 0 && (
          <section data-project-outputs="">
            <h3 className="mb-1 py-1 text-xs font-medium text-muted-foreground">{t('side.card.outputs')}</h3>
            <div className="px-1.5"><OutputList session={session} outputs={outputs} /></div>
          </section>
        )}
        <div><Button variant="ghost" size="sm" data-project-add="" onClick={add}><Plus /> {t('project.add')}</Button></div>
        <div className="-mx-1.5 border-t border-border"><CardList session={session} skip={SAID} /></div>
      </div>
    </div>
  );
}
