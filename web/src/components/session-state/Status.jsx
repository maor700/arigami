// The statuses that GitHub and the extensions put on a session (server/session-statuses.ts). The host sends them with the
// highest priority first, and with their looks. Only the pull request has a drawing of its own here.
import { openStatus } from '../../lib/go.js';
import { currentLang, t, useT } from '../../lib/i18n.js';
import Ago from './Ago.jsx';

const COLOR = { dim: 'text-muted-foreground', ok: 'text-ok', warn: 'text-warn', err: 'text-err', info: 'text-info', violet: 'text-violet' };
const colorOf = (status) => COLOR[status?.color] || COLOR.dim;
export const STAGE_COLOR = { draft: 'dim', opened: 'dim', review: 'warn', changes: 'err', rereview: 'warn', approved: 'ok', merged: 'violet', closed: 'err' };

const statusesOf = (session) => session?.statuses || [];
const prOf = (session) => statusesOf(session).find((s) => s.pr);
const faultsOf = (pr) => [pr.ci === 'failed' && t('pr.ciFailed'), pr.conflict && t('pr.conflict')].filter(Boolean);
export const statusName = (s) => (s.pr ? t(`pr.stage.${s.pr.stage}`) : s.name[currentLang()] || s.name.en);

function waitsText({ you, logins, team }) {
  const names = [...logins, team && t('pr.team')].filter(Boolean).join(', ');
  return you ? t('pr.waitsYou') : names ? t('pr.waitsFor', { names }) : '';
}
const roundText = (pr) => (pr.stage === 'rereview' ? t('pr.round', { n: pr.round }) : '');

/** All the statuses of a session in words, one on each line. */
export function statusesText(session) {
  return statusesOf(session).map((s) => {
    const more = s.pr ? [roundText(s.pr), waitsText(s.pr.waitsFor), ...faultsOf(s.pr)] : [s.text];
    return [`${s.title}${s.pr ? ` #${s.pr.number}` : ''}: ${statusName(s)}`, ...more].filter(Boolean).map((x) => `⁨${x}⁩`).join(' · ');
  }).join('\n');
}

const FROM = <><circle cx="6" cy="6" r="3" /><path d="M6 9v12" /></>;
const TO = <circle cx="18" cy="18" r="3" />;
const OPEN = <>{FROM}<path d="M13 6h3a2 2 0 0 1 2 2v7" />{TO}</>;
const SHAPE = {
  draft: <>{FROM}{TO}<path d="M18 6V5" /><path d="M18 11v-1" /></>,
  merged: <><circle cx="6" cy="6" r="3" /><path d="M6 21V9" /><path d="M6 9a9 9 0 0 0 9 9" />{TO}</>,
  closed: <>{FROM}<path d="m15.5 3.5 5 5" /><path d="m15.5 8.5 5-5" /><path d="M18 11.62V15" />{TO}</>,
};

// The round needs room between the two lines, so this one is wider: 31 units, not 24.
const wide = (round) => (
  <>
    {FROM}<path d="M15 6h8a2 2 0 0 1 2 2v7" /><circle cx="25" cy="18" r="3" />
    <text data-pr-round="" x="14.2" y="22" textAnchor="middle" fontSize={round > 9 ? 10 : 14} fontWeight="700" fill="currentColor" stroke="none">{round}</text>
  </>
);

/** lucide's git-pull-request, all of it in the colour of the stage. `round`: how many times a review was asked for again. */
export function PrGlyph({ stage = 'opened', fault = false, round = 0, className = 'size-4' }) {
  const width = round ? 31 : 24;
  return (
    <svg aria-hidden="true" data-pr-stage={stage} viewBox={`0 0 ${width} 24`} style={round ? { width: 'auto', aspectRatio: '31 / 24' } : undefined} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={`shrink-0 overflow-visible ${COLOR[STAGE_COLOR[stage]]} ${className}`}>
      {round ? wide(round) : SHAPE[stage] || OPEN}
      {fault && <circle data-pr-fault="" cx={width - 2} cy="2.5" r="3.5" fill="currentColor" stroke="none" className="text-err" />}
    </svg>
  );
}

/** The icon of one status, in its colour. An extension's SVG is a mask: it gives the shape, and nothing in it runs. */
export function StatusGlyph({ status, withRound = false, className = 'size-4' }) {
  if (status.pr) return <PrGlyph stage={status.pr.stage} round={withRound && status.pr.stage === 'rereview' ? status.pr.round : 0} fault={faultsOf(status.pr).length > 0} className={className} />;
  const mask = `url(${JSON.stringify(status.icon)}) center / contain no-repeat`;
  return <span aria-hidden="true" data-status-icon={status.id} style={{ mask, WebkitMask: mask }} className={`inline-block shrink-0 bg-current ${colorOf(status)} ${className}`} />;
}

/** What a row has room for: the icon of the first status, and the number of the pull request in the colour of its stage. */
export function StatusMark({ session, iconOnly = false }) {
  useT();
  const gh = prOf(session);
  const first = statusesOf(session)[0];
  const number = gh ? gh.pr.number : String(session.metadata?.prNumber || session.metadata?.pr || '').replace(/^(#|.*\/pull\/)/, '');
  if (!first && !number) return null;
  const words = [!gh && number && t('row.prTitle', { n: number }), statusesText(session)].filter(Boolean).join('\n');
  return (
    <span data-row-pr="" title={words} className="inline-flex shrink-0 items-center gap-1 tabular-nums">
      {first ? <StatusGlyph status={first} withRound /> : <PrGlyph />}
      {number && !iconOnly && <bdi dir="ltr" className={colorOf(gh)}>{number}</bdi>}
      <span className="sr-only">{words}</span>
    </span>
  );
}

function Strip({ pr }) {
  const steps = [pr.stage === 'draft' ? 'draft' : 'opened', 'review', 'changes', 'rereview', 'approved', pr.stage === 'closed' ? 'closed' : 'merged'];
  return (
    <ol data-pr-strip="" className="mt-1.5 flex items-center gap-1.5">
      {steps.map((stage) => {
        const now = stage === pr.stage;
        return (
          <li key={stage} data-step={stage} aria-current={now ? 'step' : undefined} title={t(`pr.stage.${stage}`)} className={`flex size-6 items-center justify-center rounded-md ${now ? 'bg-muted' : pr.reached.includes(stage) ? '' : 'opacity-35'}`}>
            <PrGlyph stage={stage} /><span className="sr-only">{t(`pr.stage.${stage}`)}</span>
          </li>
        );
      })}
    </ol>
  );
}

function StatusLine({ session, status }) {
  const { pr } = status;
  const faults = pr ? faultsOf(pr) : [];
  const facts = pr
    ? [`#${pr.number}`, waitsText(pr.waitsFor), !faults.length && pr.ci && t(pr.ci === 'pending' ? 'pr.ciRuns' : 'pr.ciPassed')].filter(Boolean)
    : [status.text].filter(Boolean);
  const Line = status.url ? 'button' : 'div';
  return (
    <li data-status={status.source}>
      <Line {...(status.url ? { type: 'button', onClick: () => openStatus(session, status), title: t('status.open', { title: status.title }) } : {})} className={`-mx-1.5 flex w-[calc(100%+0.75rem)] items-start gap-2 rounded-md px-1.5 py-1 text-start text-sm outline-none ${status.url ? 'cursor-pointer hover:bg-muted focus-visible:bg-muted coarse:min-h-11' : ''}`}>
        <StatusGlyph status={status} className="mt-0.5 size-4" />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className="min-w-0 flex-1 font-medium text-foreground">{!pr && <><bdi>{status.title}</bdi> · </>}{statusName(status)}{pr && roundText(pr) && <> · {roundText(pr)}</>}</span>
            <Ago at={status.at} className="shrink-0 text-2xs text-muted-foreground" />
          </span>
          {facts.length > 0 && <span className="block text-xs text-muted-foreground">{facts.map((x, i) => <span key={i}>{i > 0 && ' · '}<bdi>{x}</bdi></span>)}</span>}
          {faults.length > 0 && <span data-pr-faults="" className="block text-xs text-err">{faults.join(' · ')}</span>}
        </span>
      </Line>
      {pr && <Strip pr={pr} />}
    </li>
  );
}

/** Each source in its own line: what it says, since when, and who must act. */
export function StatusLines({ session }) {
  useT();
  return <ul className="flex flex-col gap-2">{statusesOf(session).map((s) => <StatusLine key={s.source} session={session} status={s} />)}</ul>;
}
