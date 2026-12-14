import { Bot, ListChecks, Play, Plus, Trash2 } from 'lucide-react';
import { fmtDateTime } from '../../lib/time.js';
import { useT, dirOf } from '../../lib/i18n.js';
import { Truncate } from '../Truncate.jsx';
import { AgentAvatar } from '../AgentCard.jsx';
import { deleteAgentConfirmed } from '../DelegatedLine.jsx';
import { untilTime, nextCronFor } from '../RoutineList.jsx';
import { StatusDot } from '../ui/badge.jsx';
import { Button } from '../ui/button.jsx';
import { Tip } from '../ui/tooltip.jsx';
import { DropdownMenu, DropdownMenuContent } from '../ui/dropdown-menu.jsx';
import { DD, META_CLS, MoreTrigger, ROW_CLS, StatusWord, TRAIL_CLS, WaitingBadge } from './parts.jsx';
import { SectionHeading } from './SectionHeading.jsx';

// The agent menu items, shared by the row's ⋯ menu; `M` carries the parts so a
// test can render them without a Radix menu around them.
export function AgentMenuItems({ M, agent, onOpenAgent, t }) {
  return (
    <>
      <M.Item data-agent-menu-home onSelect={() => onOpenAgent?.(agent.slug, 'home')}>
        <Play /> {t('rail.teamHomeChat')}
      </M.Item>
      <M.Item data-agent-menu-runs onSelect={() => onOpenAgent?.(agent.slug, 'runs')}>
        <ListChecks /> {t('agent.page.tab.runs')}
      </M.Item>
      <M.Item onSelect={() => onOpenAgent?.(agent.slug, 'persona')}>
        <Bot /> {t('rail.teamOpenPage')}
      </M.Item>
      <M.Separator />
      <M.Item variant="destructive" data-agent-menu-delete onSelect={() => deleteAgentConfirmed(agent, t)}>
        <Trash2 /> {t('agent.page.delete')}
      </M.Item>
    </>
  );
}

const TEAM = { id: 'team', name: '', system: 'team' };

// A1 — the Team section: one row per agent. Status: working when any live session
// born from the agent is mid-turn, else its WORK-session count / idle.
// A2: an idle agent with an enabled cron job shows its NEXT run instead
// ("⏰ in 3h"), read from the store's triggers (`agent` + `nextRunAt`).
// UX1: a row is a door to the agent SURFACE (#/agents/<slug>), whose Home tab is
// the DM chat — the home chat is not a session row anymore, so "click an agent"
// and "open a session" stopped looking like the same act. ⋯ still offers both
// doors explicitly (Home / the persona page).
export function TeamSection({ agents, sessions, triggers, onOpenAgent, onNewAgent, agentOpen, open, onToggle, waitingByAgent, heading }) {
  const t = useT();
  const list = agents || [];
  const byAgent = new Map();
  for (const s of sessions || []) {
    if (s.archived || !s.metadata?.agent) continue;
    const l = byAgent.get(s.metadata.agent) || [];
    l.push(s);
    byAgent.set(s.metadata.agent, l);
  }
  // RES1 §4: a collapsed Team section hides every per-agent waiting badge —
  // roll the total up onto the header count, same idiom as a folder.
  const hiddenWaiting = open
    ? 0
    : [...(waitingByAgent?.values() || [])].reduce((n, items) => n + items.length, 0);
  return (
    <div data-rail-team>
      <SectionHeading
        section={TEAM}
        {...heading}
        open={open}
        onToggle={onToggle}
        title={hiddenWaiting ? t('rail.waitingInsideClick', { n: hiddenWaiting }) : t('agent.oneLiner')}
        end={
          <>
            <span data-rail-team-count="" className="shrink-0 text-xs tabular-nums text-muted-foreground">{`${list.length}${hiddenWaiting ? ` · !${hiddenWaiting > 1 ? hiddenWaiting : ''}` : ''}`}</span>
            <Tip label={t('rail.teamNewAgent')}>
              <Button variant="ghost" size="xs" data-rail-team-new aria-label={t('rail.teamNewAgent')} onClick={onNewAgent} className="text-muted-foreground">
                <Plus /> <span className="truncate">{t('rail.teamNewAgent').replace(/^\+\s*/, '')}</span>
              </Button>
            </Tip>
          </>
        }
      />
      {open && list.length === 0 && (
        <div className="px-2.5 py-1.5 text-2xs text-muted-foreground">{t('rail.teamEmpty')}</div>
      )}
      {open && list.length > 0 && (
        <div className="px-2.5 pb-1 text-2xs leading-snug text-muted-foreground">{t('agent.oneLiner')}</div>
      )}
      {open &&
        list.map((a) => {
          const mine = byAgent.get(a.slug) || [];
          const working = mine.some((s) => s.claude?.state === 'working');
          // UX1: the count is WORK sessions — the home chat is the agent, not a job it is doing.
          const runs = mine.filter((s) => !s.metadata?.agentHome);
          const nextCron = runs.length === 0 ? nextCronFor(a.slug, triggers) : null;
          const surfaceOpen = agentOpen === a.slug;
          const mineWaiting = waitingByAgent?.get(a.slug) || [];
          return (
            <div
              key={a.slug}
              data-rail-agent={a.slug}
              role="button"
              tabIndex={0}
              onClick={() => onOpenAgent?.(a.slug, 'home')}
              onKeyDown={(e) => {
                if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                  e.preventDefault();
                  onOpenAgent?.(a.slug, 'home');
                }
              }}
              // The skills list left the row (detail); it lives in the tooltip now.
              title={a.skills?.length ? a.skills.join(' · ') : t('agent.oneLiner')}
              className={`${ROW_CLS} ${surfaceOpen ? 'row-selected' : 'hover:bg-muted'}`}
            >
              <span className="mt-px flex w-4 shrink-0 justify-center">
                <AgentAvatar agent={a} size={18} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2">
                  <Truncate text={a.name} dir={dirOf(a.name)} className="min-w-0 flex-1 text-sm font-medium leading-tight text-foreground" />
                  {mineWaiting.length > 0 && <WaitingBadge items={mineWaiting} t={t} />}
                </span>
                <span className={META_CLS}>
                  {working ? (
                    <>
                      <span className="host-spinner size-2.5 shrink-0" />
                      <StatusWord>{t('rail.teamWorking')}</StatusWord>
                    </>
                  ) : (
                    <span className="flex shrink-0 items-center gap-1.5" {...(nextCron ? { 'data-agent-next-cron': String(nextCron), title: t('rail.teamNextCronTitle', { when: fmtDateTime(nextCron) }) } : {})}>
                      <StatusDot status={runs.length ? 'ok' : 'idle'} />
                      {nextCron ? t('rail.teamNextCron', { when: untilTime(nextCron, t) }) : runs.length === 0 ? t('rail.teamIdle') : runs.length === 1 ? t('rail.teamSession') : t('rail.teamSessions', { n: runs.length })}
                    </span>
                  )}
                </span>
              </span>
              <span className={TRAIL_CLS}>
                <DropdownMenu>
                  <MoreTrigger label={t('rail.teamActions')} className="coarse:col-auto" />
                  <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()} data-agent-menu="">
                    <AgentMenuItems M={DD} agent={a} onOpenAgent={onOpenAgent} t={t} />
                  </DropdownMenuContent>
                </DropdownMenu>
              </span>
            </div>
          );
        })}
    </div>
  );
}
