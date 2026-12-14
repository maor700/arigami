// The cards an agent keeps beside the chat (MCP panel_card). They live on the session, so they survive a restart and go with it.
export const MAX_PANEL_CARDS = 3;
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const DISMISSED_KEPT = 50;

export interface PanelCard {
  id: string;
  title: string;
  ui: string; // OpenUI Lang, the same as a render_ui card
  at: string;
}
export interface PanelCards {
  panelCards?: PanelCard[];
  /** What the owner closed for good. */
  panelDismissed?: { id: string; title: string }[];
}

export type CardWrite = { patch: PanelCards } | { error: string; status: 400 | 409 };

const sameTitle = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Adds the card, or replaces the one with this id in its place. */
export function putCard(s: PanelCards, card: { id: string; title: string; ui: string }, at: string): CardWrite {
  const cards = s.panelCards || [];
  if (!ID.test(card.id)) return { status: 400, error: 'id must be a short slug: a-z, 0-9 and "-"' };
  // The title counts too: the same card under a new id is what the owner already refused.
  if ((s.panelDismissed || []).some((d) => d.id === card.id || sameTitle(d.title, card.title)))
    return { status: 409, error: `the owner closed the card "${card.title}" for good. Do not show it again, not under another id either` };
  const next = { ...card, at };
  if (cards.some((c) => c.id === card.id)) return { patch: { panelCards: cards.map((c) => (c.id === card.id ? next : c)) } };
  if (cards.length >= MAX_PANEL_CARDS)
    return { status: 409, error: `a session has ${MAX_PANEL_CARDS} cards at most. Update one of ${cards.map((c) => c.id).join(', ')}, or remove one first` };
  return { patch: { panelCards: [...cards, next] } };
}

/** `forGood`: the owner closed it. Without it the agent took its own card down, and may show it again. */
export function dropCard(s: PanelCards, id: string, forGood: boolean): PanelCards | null {
  const card = (s.panelCards || []).find((c) => c.id === id);
  if (!card) return null;
  return {
    panelCards: s.panelCards!.filter((c) => c !== card),
    ...(forGood ? { panelDismissed: [...(s.panelDismissed || []), { id: card.id, title: card.title }].slice(-DISMISSED_KEPT) } : {}),
  };
}
