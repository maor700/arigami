import { useEffect, useState } from 'react';
import { Check, ChevronRight, CircleDashed, CircleSlash, MoreHorizontal } from 'lucide-react';
import { api } from '../../lib/api.js';
import { goToRequest, goToSession } from '../../lib/go.js';
import { useT } from '../../lib/i18n.js';
import { pendingRequestOf } from '../../lib/orch-pending.js';
import { resultLine } from '../../lib/project-plan.js';
import { answerPermission } from '../../lib/store.js';
import { relTime } from '../../lib/time.js';
import { toastError } from '../../lib/toast.js';
import { MergePanel } from '../MergeCard.jsx';
import { EngineLogo, nowText, StateWord, stateOf, StatusMark } from '../session-state/index.js';
import { Button } from '../ui/button.jsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/dropdown-menu.jsx';

const ACTION = { ask: 'project.act.answer', approve: 'project.act.open', merge: 'chat.merge', screen: 'screen.takeControl', fail: 'project.act.handle' };

/** The tool a session asks to use, so the owner can decide from here. Read only while it asks. */
function usePermission(session) {
  const asks = session?.sessionState?.reason === 'permission' ? session.sessionState.since : null;
  const [request, setRequest] = useState(null);
  useEffect(() => {
    setRequest(null);
    if (!asks) return;
    let stop = false;
    api.get(`/sessions/${session.id}/chat?limit=40&clip=300`).then((r) => {
      const found = pendingRequestOf(r?.events || r);
      if (!stop && found?.type === 'permission') setRequest(found);
    }).catch(() => {}); // without it the button opens the session
    return () => { stop = true; };
  }, [session?.id, asks]);
  return request;
}

function Menu({ row, request, answer, onStop, onRetry }) {
  const t = useT();
  const { node, child, session, title } = row;
  if (!node && !session && !child) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-xs" data-task-menu={row.id} aria-label={t('project.actions', { title })} className="shrink-0 text-muted-foreground coarse:-my-2.5 coarse:size-11"><MoreHorizontal /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {session && <DropdownMenuItem onSelect={() => goToSession(session.id)}>{t('project.openSession')}</DropdownMenuItem>}
        {request && <DropdownMenuItem data-task-deny="" onSelect={() => answer('deny')}>{t('chat.orchDeny')}</DropdownMenuItem>}
        <DropdownMenuItem data-task-retry="" onSelect={() => onRetry(row)}>{t('chat.retry')}</DropdownMenuItem>
        {child && child.claude_state !== 'dead' && !child.archived && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" data-task-stop="" onSelect={() => onStop(row)}>{t('project.stop')}</DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Task({ row, narrow, onStop, onRetry }) {
  const t = useT();
  const { node, child, session, group, title, after } = row;
  const [merging, setMerging] = useState(false);
  const request = usePermission(group === 'need' ? session : null);
  const need = group === 'need';
  const state = stateOf(session);
  const answer = (behavior) => answerPermission(session.id, request.requestId, behavior).catch((e) => toastError(e));
  // The merge panel is for work that the owner approved here. One that was approved on GitHub is merged on its page.
  const mergesHere = state === 'merge' && session.sessionState.reason !== 'merge-ready';
  const run = () => (request ? answer('allow') : mergesHere ? setMerging((v) => !v) : goToRequest(session));
  const open = session ? () => goToSession(session.id) : null;

  const line = request ? null
    : group === 'next' ? (after.length ? t('project.after', { titles: after.join(', ') }) : t('project.ready'))
    : group === 'finished' ? (node?.state === 'cancelled' ? t('chat.stateCancelled') : resultLine(row))
    : (session && nowText(session)) || resultLine(row) || node?.desc || '';
  const mark = group === 'finished'
    ? <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground tabular-nums">{node?.state === 'cancelled' ? <CircleSlash className="size-3" /> : <Check className="size-3" />}{relTime(child?.merged?.at || child?.result?.reportedAt)}</span>
    : group === 'next' ? !narrow && <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground"><CircleDashed className="size-3.5" />{t('project.planned')}</span>
    : session ? <StateWord session={session} time /> : <span className="shrink-0 text-xs text-muted-foreground">{t(node?.state === 'error' ? 'chat.stateError' : node?.state === 'blocked' ? 'chat.stateBlocked' : 'chat.stateRunning')}</span>;

  const name = (
    <button
      type="button"
      disabled={!open}
      onClick={open || undefined}
      data-task-open={row.id}
      className={`min-w-0 flex-1 rounded-sm text-start text-sm leading-snug outline-none focus-visible:ring-2 focus-visible:ring-ring ${open ? 'cursor-pointer hover:underline hover:underline-offset-4' : ''} ${need ? 'font-semibold text-foreground' : group === 'work' ? 'text-foreground' : 'text-muted-foreground'}`}
    >
      <span dir="auto" className={`ui-start ${narrow ? 'line-clamp-2' : 'line-clamp-1'}`}>{title}</span>
    </button>
  );
  const sub = request
    ? <span data-task-request="" dir="auto" className="ui-start min-w-0 flex-1 truncate text-xs text-foreground"><b className="font-medium">{request.tool}</b>{request.summary && <> · <bdi dir="ltr" className="font-mono">{request.summary}</bdi></>}</span>
    : <span dir="auto" className={`ui-start min-w-0 flex-1 text-xs text-muted-foreground ${need ? 'line-clamp-2' : 'truncate'}`}>{line}</span>;
  const action = need && session && (
    <Button variant="outline" size={narrow ? 'xs' : 'sm'} data-task-action={state} aria-expanded={mergesHere ? merging : undefined} onClick={run} className="shrink-0">
      {t(request ? 'chat.orchApprove' : session.sessionState?.reason === 'review' ? 'project.act.review' : (state !== 'merge' || mergesHere) && ACTION[state] || 'project.act.open')}
    </Button>
  );
  const menu = <Menu row={row} request={request} answer={answer} onStop={onStop} onRetry={onRetry} />;

  return (
    <li data-task={row.id} className="border-t border-border first:border-t-0">
      {narrow ? (
        // Beside the chat there is no room for columns: the state sits by the name, and the action by what it answers.
        <div className="py-2 ps-2.5 pe-1">
          <div className="flex items-start gap-2">{name}<span className="mt-px flex shrink-0 items-center gap-1">{session && <StatusMark session={session} iconOnly />}{mark}{menu}</span></div>
          {(line || request || action) && <div className="mt-1 flex items-center gap-2 pe-1.5">{sub}{action}</div>}
        </div>
      ) : (
        <div className="flex min-h-14 items-center gap-3 py-2 ps-3.5 pe-2">
          <span className="flex min-w-0 flex-1 flex-col gap-0.5"><span className="flex">{name}</span>{(line || request) && <span className="flex">{sub}</span>}</span>
          {session && <span className="flex shrink-0 text-xs text-muted-foreground"><StatusMark session={session} /></span>}
          {session && group !== 'finished' && <EngineLogo engine={session.engine} />}
          {mark}{action}{menu}
        </div>
      )}
      {merging && <div className="border-t border-border px-2.5 py-1.5"><MergePanel session={session} dense /></div>}
    </li>
  );
}

export default function TaskGroup({ id, rows, closed = false, narrow, onStop, onRetry }) {
  const t = useT();
  const [picked, setPicked] = useState(null);
  const open = picked ?? !closed;
  if (!rows.length) return null;
  return (
    <section data-task-group={id}>
      <button type="button" aria-expanded={open} onClick={() => setPicked(!open)} className="mb-1 flex cursor-pointer items-center gap-1 rounded-md py-1 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring coarse:min-h-11">
        <ChevronRight className={`size-3.5 transition-transform ${open ? 'rotate-90' : 'rtl:rotate-180'}`} />{t(`project.group.${id}`)}<span className="tabular-nums">{rows.length}</span>
      </button>
      {open && <ul className="overflow-hidden rounded-lg border border-border bg-card">{rows.map((row) => <Task key={row.id} row={row} narrow={narrow} onStop={onStop} onRetry={onRetry} />)}</ul>}
    </section>
  );
}
