// The cards of the side, from three sources: the cockpit itself, the agent (MCP panel_card) and the extensions (manifest `cards`).
// The side does not know where a card comes from. Each is {id, title, Body, when?, Tools?, closed?, props?}.
import { useState } from 'react';
import { FileText, X } from 'lucide-react';
import { api } from '../../lib/api.js';
import { confirmDialog } from '../../lib/confirm.js';
import { engineLabel } from '../../lib/engines.js';
import { isActive } from '../../lib/ext.js';
import { goToRequest, openHelper, openOutput } from '../../lib/go.js';
import { t as tNow, useT } from '../../lib/i18n.js';
import { statusLabel } from '../../lib/status.js';
import { hasOpenScreenRequest, listenersForSession, useStore } from '../../lib/store.js';
import { toastError } from '../../lib/toast.js';
import { useLoaded } from '../../lib/useLoaded.js';
import BidiText from '../BidiText.jsx';
import { BgProcessesPanel, bgRunningCount } from '../BgProcesses.jsx';
import { MergePanel } from '../MergeCard.jsx';
import { UiBlock } from '../OpenUICard.jsx';
import { RestrictedBadge } from '../permissions/ProfileBits.jsx';
import { useSessionAccount } from '../session/HeaderMenu.jsx';
import { ListenersPanel } from '../session/Listeners.jsx';
import { useExtFrame } from '../session/useExtFrame.js';
import { Ago, needsOwner, reasonText, saidOutcome, stateOf, StatusLines } from '../session-state/index.js';
import { Button } from '../ui/button.jsx';
import { Tip } from '../ui/tooltip.jsx';
import { Brief, BriefTools } from './Brief.jsx';
import MachineCard, { MachineTools } from './MachineCard.jsx';
import { SubAgentsCard } from './SubAgents.jsx';

/** What the session asks of the owner, with the one thing to do about it. */
export function NextStep({ session }) {
  const t = useT();
  if (!needsOwner(session)) return null;
  const state = stateOf(session);
  const onGitHub = session.sessionState.reason === 'merge-ready';
  if (state === 'merge' && !onGitHub) return <div className="mt-2" data-next-step="merge"><MergePanel session={session} dense /></div>;
  // A helper that asks shows its own question, and the button opens the helper when the host runs it.
  const helper = session.sessionState.subagent && (session.subagents || []).find((x) => x.id === session.sessionState.subagent.id && !x.native);
  const asked = (!session.sessionState.subagent && (saidOutcome(session)?.ask || session.action?.prompt)) || reasonText(session.sessionState);
  const label = state === 'screen' ? 'screen.takeControl' : session.sessionState.reason === 'review' ? 'side.next.review' : onGitHub ? 'side.next.pr' : 'side.next.show';
  return (
    <div className="mt-2" data-next-step={state}>
      <BidiText as="p" text={asked} className="line-clamp-3 text-sm font-medium text-foreground" />
      <Button variant={state === 'screen' ? 'primary' : 'outline'} size="sm" className="mt-1.5" data-next-helper={helper?.id} onClick={() => (helper ? openHelper(session, helper.id) : goToRequest(session))}>{helper ? t('sub.open', { title: helper.title }) : t(label)}</Button>
    </div>
  );
}

const BriefCard = ({ session }) => <Brief session={session}><NextStep session={session} /></Brief>;

const outputRow = 'flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md px-1.5 text-start text-sm outline-none hover:bg-muted focus-visible:bg-muted coarse:min-h-11';
export function OutputList({ session, outputs }) {
  return (
    <div className="-mx-1.5">
      {outputs.map((o) => (
        <button key={o.id} type="button" data-output={o.id} className={outputRow} onClick={() => openOutput(session, o)}>
          <FileText className="size-3.5 shrink-0 text-muted-foreground" /><span dir="auto" className="ui-start min-w-0 flex-1 truncate">{o.title}</span>
          <Ago at={o.at} className="shrink-0 text-2xs text-muted-foreground" />
        </button>
      ))}
    </div>
  );
}
const publishedBy = (session) => [...(session.artifacts || [])].reverse().map((a) => ({ id: a.id, title: a.title, path: a.path, at: a.updatedAt }));

function Row({ label, children, onClick }) {
  const value = <span className="min-w-0 truncate text-foreground">{children}</span>;
  return (
    <div className="flex items-baseline justify-between gap-3 py-0.5 text-sm">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 justify-end">
        {onClick ? <button type="button" onClick={onClick} className="flex min-w-0 cursor-pointer items-center rounded-sm underline decoration-border underline-offset-4 outline-none hover:decoration-foreground focus-visible:outline-2 focus-visible:outline-ring coarse:min-h-11">{value}</button> : value}
      </dd>
    </div>
  );
}
const Code = ({ children }) => <bdi dir="ltr" title={children}>{children}</bdi>;

function Details({ session }) {
  const t = useT();
  const store = useStore();
  const [panel, setPanel] = useState(null);
  const account = useSessionAccount(session);
  const md = session.metadata || {};
  const listeners = listenersForSession(store, session.id).length;
  const folder = md.worktree || session.cwd;
  // 'In Progress' is what every session starts with, so it says nothing.
  const status = session.status && session.status !== 'In Progress' ? statusLabel(session.status) : '';
  return (
    <dl data-session-details="">
      {session.profile && <Row label={t('side.details.permissions')}><RestrictedBadge session={session} /></Row>}
      {status && <Row label={t('side.details.status')}>{status}</Row>}
      {md.ticket && <Row label={t('side.details.ticket')}><Code>{String(md.ticket)}</Code></Row>}
      {md.repo && <Row label={t('side.details.repo')}><Code>{String(md.repo).split('/').filter(Boolean).pop()}</Code></Row>}
      {md.branch && <Row label={t('side.details.branch')}><Code>{String(md.branch)}</Code></Row>}
      {md.prNumber && <Row label={t('side.details.pr')}><Code>{`#${md.prNumber}`}</Code></Row>}
      {folder && <Row label={t('side.details.folder')}><Code>{String(folder)}</Code></Row>}
      {md.port && <Row label={t('side.details.port')}><Code>{String(md.port)}</Code></Row>}
      {listeners > 0 && <Row label={t('side.details.listeners')} onClick={() => setPanel('listeners')}>{listeners}</Row>}
      {session.bg?.length > 0 && <Row label={t('side.details.processes')} onClick={() => setPanel('processes')}>{t('side.details.running', { n: bgRunningCount(session), total: session.bg.length })}</Row>}
      <Row label={t('side.details.engine')}><bdi>{[engineLabel(session.engine), session.claude?.model].filter(Boolean).join(' · ')}</bdi></Row>
      {account && <Row label={t('side.details.account')} onClick={() => window.dispatchEvent(new CustomEvent('host:open-accounts'))}><bdi>{account.email || account.label || t('rail.accountFallback')}</bdi></Row>}
      <Row label={t('side.details.active')}><Ago at={session.updatedAt} /></Row>
      {panel === 'listeners' && <ListenersPanel session={session} onClose={() => setPanel(null)} />}
      {panel === 'processes' && <BgProcessesPanel session={session} onClose={() => setPanel(null)} />}
    </dl>
  );
}

// A card that belongs to every session goes here. `when` leaves it out where it has nothing to show.
const CORE = {
  brief: { title: 'side.card.brief', Body: BriefCard, Tools: BriefTools },
  statuses: { title: 'side.card.statuses', Body: StatusLines, when: ({ session }) => !!session.statuses?.length },
  machine: { title: 'screen.panelTitle', Body: MachineCard, Tools: MachineTools, when: ({ session, asked }) => !!session.metadata?.screen?.vncPort || hasOpenScreenRequest(session) || asked === 'machine' },
  agents: { title: 'side.card.subagents', Body: SubAgentsCard, when: ({ session, asked }) => !!session.subagents?.length || asked === 'agents' },
  outputs: { title: 'side.card.outputs', Body: ({ session }) => <OutputList session={session} outputs={publishedBy(session)} />, when: ({ session }) => !!session.artifacts?.length },
  details: { title: 'side.card.details', Body: Details, closed: true },
};
const ORDER = ['brief', 'statuses', 'machine', 'agents', 'own', 'outputs', 'details'];

function AgentCardBody({ session, card }) {
  const loaded = useLoaded(`/sessions/${session.id}/overview`, JSON.stringify(session.panelCards));
  const ui = loaded?.cards?.find((c) => c.id === card.id)?.ui;
  return ui ? <UiBlock sessionId={session.id} ui={ui} /> : <div data-agent-card-loading="" className="h-6 animate-pulse rounded-md bg-muted" />;
}
function AgentCardTools({ session, card }) {
  const t = useT();
  const close = async () => {
    const ok = await confirmDialog({ title: t('side.agentCard.closeTitle', { title: card.title }), body: t('side.agentCard.closeBody'), confirmLabel: t('side.agentCard.close') });
    if (ok) api.del(`/sessions/${session.id}/panel-cards/${card.id}`).catch((e) => toastError(e));
  };
  return <Tip label={t('side.agentCard.close')}><Button variant="ghost" size="icon-xs" data-agent-card-close={card.id} aria-label={t('side.agentCard.close')} onClick={close}><X /></Button></Tip>;
}

const HEIGHT = { min: 60, max: 480, usual: 160 };
function ExtCardBody({ session, card }) {
  const [mount, setMount] = useState(0);
  const { iframeRef, sandboxed, onLoad } = useExtFrame({ extName: card.ext, session, tabId: null, reload: () => setMount((n) => n + 1) });
  return (
    <iframe
      key={`${mount}:${sandboxed}`}
      ref={iframeRef}
      title={card.title}
      src={`/__ext/${card.ext}/${card.entry.replace(/^ui\//, '')}`}
      onLoad={onLoad}
      {...(sandboxed ? { sandbox: 'allow-scripts allow-forms allow-popups' } : {})}
      style={{ height: Math.min(HEIGHT.max, Math.max(HEIGHT.min, card.height || HEIGHT.usual)) }}
      className="w-full rounded-md border-0 bg-white"
    />
  );
}

/** Every card this session shows now, in order. `skip`: what the view around them says already. `asked`: a card the owner opened by hand. */
export function cardsOf(session, { extensions = [], skip = [], asked = null } = {}) {
  const own = [
    ...(session.panelCards || []).map((card) => ({ id: `agent:${session.id}:${card.id}`, title: card.title, Body: AgentCardBody, Tools: AgentCardTools, props: { card } })),
    ...extensions.filter(isActive).flatMap((e) => (e.cards || []).map((c) => ({ id: `ext:${e.name}:${c.id}`, title: c.title, Body: ExtCardBody, props: { card: { ...c, ext: e.name } } }))),
  ];
  return ORDER.filter((id) => !skip.includes(id)).flatMap((id) => {
    if (id === 'own') return own;
    const { title, when, ...card } = CORE[id];
    return !when || when({ session, asked }) ? [{ id, ...card, title: tNow(title) }] : [];
  });
}
