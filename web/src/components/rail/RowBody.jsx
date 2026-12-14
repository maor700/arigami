// What is inside a session row, drawn from a layout (lib/rowLayout.js): the list and the editor's preview use the same one.
import { Bot, GitBranch, GitPullRequest } from 'lucide-react';
import { LINES } from '../../lib/rowLayout.js';
import { dirOf, useT } from '../../lib/i18n.js';
import { useStoreValue } from '../../lib/store.js';
import { AgentAvatar } from '../../openui/primitives.jsx';
import { openAgent } from '../DelegatedLine.jsx';
import { Ago, EngineLogo, StateWord, nowText, sessionTitle, useLook } from '../session-state/index.js';
import { repoOf } from './layout.js';

const SHOWN = LINES.filter((l) => l !== 'hidden');
const hueOf = (name) => [...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);

// The mark of a repository: two letters, in a hue that comes from its name.
function Repo({ name, iconOnly }) {
  const hue = hueOf(name);
  return (
    <span data-row-source={name} title={iconOnly ? name : undefined} className="flex min-w-0 items-center gap-1.5">
      <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center rounded-[4px] text-[0.6875rem] leading-none font-bold" style={{ background: `oklch(0.62 0.15 ${hue} / 0.18)`, color: `color-mix(in oklab, oklch(0.55 0.17 ${hue}) 55%, var(--hb-fg))` }}>
        {/* scaled: a browser may refuse a font this small, and then two letters do not fit */}
        <span className="scale-[0.72]">{name.split(/[-_. ]+/).filter(Boolean).map((x) => x[0]).join('').slice(0, 2).toUpperCase()}</span>
      </span>
      {iconOnly ? <span className="sr-only">{name}</span> : <bdi className="truncate">{name}</bdi>}
    </span>
  );
}

function Agent({ agent, color, iconOnly }) {
  const t = useT();
  return (
    <button type="button" data-row-agent={agent.slug} title={t('session.bornFromTitle', { name: agent.name })} onClick={(e) => { e.stopPropagation(); openAgent(agent.slug); }} className="flex min-w-0 cursor-pointer items-center gap-1.5 rounded-sm hover:text-foreground hover:underline">
      <AgentAvatar agent={{ ...agent, color }} size={16} />
      {iconOnly ? <span className="sr-only">{agent.name}</span> : <bdi className="truncate">{agent.name}</bdi>}
    </button>
  );
}

/**
 * `home`: the repository the surroundings already tell, so only a different one is worth a place.
 * `place`: outside its folder a row says whose it is, in the place of the repository.
 * `alerts`: warnings that show on the line of the name whatever the layout is.
 */
export default function RowBody({ session, layout, home = null, place = null, alerts = null }) {
  const t = useT();
  const look = useLook(session);
  const agents = useStoreValue((s) => s.agents);
  const config = useStoreValue((s) => s.config);
  const m = session.metadata || {};
  const agent = m.agent ? (agents || []).find((a) => a.slug === m.agent) : null;
  const repo = agent ? '' : repoOf(session, config);
  const now = nowText(session);
  const title = sessionTitle(session);
  const pr = String(m.prNumber || m.pr || '').replace(/^#/, '');
  const helpers = (session.subagents || []).filter((x) => x.state === 'work').length;
  const has = { source: !!(place || agent || (repo && repo !== home)), state: true, title: true, now: !!now, branch: !!m.branch, ticket: !!m.ticket, agents: helpers > 0, pr: !!pr, engine: true };

  const draw = ({ id, form, key }) => {
    if (id === 'space') return <span key={key} className="flex-1" />;
    if (!has[id]) return null;
    const iconOnly = form === 'icon';
    switch (id) {
      case 'title':
        return <span key={key} dir={dirOf(title)} data-row-title="" className={`ui-start min-w-0 flex-1 text-sm leading-[1.35] [overflow-wrap:anywhere] ${form === 'one' ? 'line-clamp-1' : 'line-clamp-2'} ${look.hot ? 'font-semibold text-foreground' : look.state === 'quiet' ? 'text-foreground/85' : 'text-foreground/75'}`}>{title}</span>;
      case 'source':
        return place ? <span key={key} className="flex min-w-0 items-center">{place}</span> : agent ? <Agent key={key} agent={agent} color={session.color || '#c4c4c4'} iconOnly={iconOnly} /> : <Repo key={key} name={repo} iconOnly={iconOnly} />;
      case 'state':
        return look.label ? <StateWord key={key} session={session} time iconOnly={iconOnly} /> : <Ago key={key} at={session.updatedAt || session.createdAt} className="shrink-0 tabular-nums" />;
      case 'now':
        return <span key={key} dir={dirOf(now)} data-row-now="" className="ui-start min-w-0 truncate">{now}</span>;
      case 'branch':
        return <span key={key} title={m.branch} data-row-branch="" className="inline-flex min-w-0 items-center gap-1"><GitBranch aria-hidden="true" className="size-3 shrink-0" />{iconOnly ? <span className="sr-only">{m.branch}</span> : <bdi dir="ltr" className="truncate">{m.branch}</bdi>}</span>;
      case 'ticket':
        return <bdi key={key} data-row-ticket="" className="shrink-0 tabular-nums">{m.ticket}</bdi>;
      case 'agents':
        return <span key={key} title={t('row.agentsNow')} className="inline-flex shrink-0 items-center gap-0.5 tabular-nums"><Bot aria-hidden="true" className="size-3.5" />{helpers}<span className="sr-only">{t('row.agentsNow')}</span></span>;
      case 'pr':
        return <span key={key} data-row-pr="" title={t('row.prTitle', { n: pr })} className="st-done inline-flex shrink-0 items-center gap-0.5 tabular-nums"><GitPullRequest aria-hidden="true" className="size-3" /><bdi>{pr}</bdi></span>;
      default:
        return <EngineLogo key={key} engine={session.engine} className={`size-3.5 ${look.state === 'work' || look.state === 'wait' ? 'opacity-70' : ''}`} />;
    }
  };

  const titleLine = SHOWN.find((l) => layout[l].some((x) => x.id === 'title'));
  // A line that is left with only a state or an engine folds, and they join the line of the name.
  const folds = (l) => l !== titleLine && !(layout.same && layout[l].length) && !layout[l].some((x) => !['space', 'state', 'engine'].includes(x.id) && has[x.id]);
  const joined = SHOWN.filter(folds).flatMap((l) => layout[l].filter((x) => x.id === 'state' || x.id === 'engine'));
  // Hiding the item hides the time. A state that waits for the owner always shows.
  const kept = look.need ? layout.hidden.filter((x) => x.id === 'state') : [];
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      {SHOWN.filter((l) => !folds(l)).map((l) => (
        <span key={l} data-line={l} className={`flex min-w-0 gap-1.5 text-xs text-muted-foreground ${l === titleLine ? 'items-start' : 'h-5 items-center'}`}>
          {layout[l].map(draw)}
          {l === titleLine && alerts}
          {l === titleLine && [...joined, ...kept].map(draw)}
        </span>
      ))}
    </span>
  );
}
