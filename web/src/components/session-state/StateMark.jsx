import { CircleAlert, CircleCheck, CircleDashed, CircleDotDashed, CirclePause, Clock, Eye, Flag, GitMerge, MessageCircleQuestionMark, MessageSquareText, Monitor, Phone, Send, ShieldQuestionMark, Star, UserRound } from 'lucide-react';
import { useStoreValue } from '../../lib/store.js';
import { useT } from '../../lib/i18n.js';
import Ago from './Ago.jsx';
import { lookOf, reasonText } from './look.js';

// The closed list of icon names (server/own-states.ts ICONS).
export const STATE_ICONS = { screen: Monitor, ask: MessageCircleQuestionMark, approve: ShieldQuestionMark, merge: GitMerge, fail: CircleAlert, work: CircleDashed, wait: CircleDotDashed, answer: MessageSquareText, done: CircleCheck, clock: Clock, pause: CirclePause, eye: Eye, send: Send, phone: Phone, user: UserRound, flag: Flag, star: Star };

/** The bare icon, in the text colour. `spin`: the session works now. */
export function StateGlyph({ icon, spin = false, className = 'size-4' }) {
  const I = STATE_ICONS[icon];
  return I ? <I aria-hidden="true" data-state-icon={icon} className={`shrink-0 ${className} ${spin ? 'animate-spin [animation-duration:3s]' : ''}`} /> : null;
}

export const useLook = (session) => {
  useT();
  return lookOf(session, useStoreValue((s) => s.states));
};

/** The icon of a session's state, in its colour. Nothing for a session with nothing new. */
export function StateIcon({ session, className = 'size-3.5' }) {
  const look = useLook(session);
  if (!look.label) return null;
  return <span data-state={look.state} title={look.label} className={`inline-flex shrink-0 ${look.color}`}><StateGlyph icon={look.icon} spin={look.state === 'work'} className={className} /><span className="sr-only">{look.label}</span></span>;
}

/**
 * Icon and word in the state's colour. Nothing for a session with nothing new.
 * `time`: while it works, also for how long. `iconOnly`: the word is for a screen reader only.
 */
export function StateWord({ session, time = false, iconOnly = false, className = '' }) {
  const look = useLook(session);
  if (!look.label) return null;
  return (
    <span data-state={look.state} title={reasonText(session.sessionState) || undefined} className={`inline-flex min-w-0 shrink-0 items-center gap-1 text-xs font-medium whitespace-nowrap ${look.color} ${className}`}>
      <StateGlyph icon={look.icon} spin={look.state === 'work'} className="size-3.5" />
      <span className={iconOnly ? 'sr-only' : 'max-w-[9rem] truncate'}>{look.label}</span>
      {time && !iconOnly && look.state === 'work' && <Ago at={session.sessionState.since} className="font-normal tabular-nums" />}
    </span>
  );
}
