// A session whose engine has no working sign-in asks for it in its own chat, and continues the unanswered message after the sign-in.
import { canRenew, getAccount, getActiveId, onSignedIn, setActive } from './accounts.js';
import { getSession, setClaude } from './state.js';

export type Engine = 'claude' | 'codex' | 'gemini';

/** What a sign-in card stands for. `accountId` = the account whose sign-in stopped working, null when the engine has no account. */
export interface SignIn {
  engine: Engine;
  accountId: string | null;
  label: string | null;
  /** A new sign-in can replace the old one on the same account. */
  renewable: boolean;
}

const CODEX_SIGNED_OUT_RE = /\b401\b|unauthori[sz]ed|refresh token|(?:sign|log) ?in again/i;
const GEMINI_SIGNED_OUT_RE = /\b401\b|unauthenticated|invalid_grant|not signed in|\blog ?in\b|credential/i;
const RESUME_GAP_MS = 1500;

export const codexSignedOut = (text: string): boolean => CODEX_SIGNED_OUT_RE.test(text);
export const geminiSignedOut = (text: string): boolean => GEMINI_SIGNED_OUT_RE.test(text);

/** Thrown before a spawn. The message stays in the chat and the card asks for the sign-in. */
export const signedOutError = (message: string): Error => Object.assign(new Error(message), { signedOut: true });

function accountOf(id: string, engine: Engine) {
  const pinned = getAccount(getSession(id)?.claude?.accountId as string);
  return pinned?.provider === engine ? pinned : getAccount(getActiveId(engine) as string);
}

/** Opens the card in the session's chat, or keeps the one that is already open. `text` = what the engine said. */
export async function askToSignIn(id: string, { text = '' }: { text?: string } = {}): Promise<void> {
  const [api, caps] = await Promise.all([import('./api.js'), import('./capabilities.js')]);
  const s = getSession(id);
  if (!s) return;
  const engine = (s.engine || 'claude') as Engine;
  const cap = caps.getCapability(engine);
  if (!cap) return;
  const account = accountOf(id, engine);
  api.openSignInCard(id, cap, { engine, accountId: account?.id || null, label: account?.label || null, renewable: canRenew(account) }, text.slice(0, 300));
}

/** The last message a person or a schedule sent that got no answer. */
export function unansweredMessage(chat: any[]): { text: string; attachments: any[] } | null {
  for (let i = chat.length - 1; i >= 0; i--) {
    const e = chat[i];
    if (e.kind === 'engine-switch' || (e.kind === 'result' && !e.isError)) return null;
    if (e.kind === 'user') return { text: String(e.text || ''), attachments: e.attachments || [] };
  }
  return null;
}

/** Starts the session on its new sign-in and sends the unanswered message again. `accountId` = null for a sign-in without an account (an API key). */
export function resume(id: string, accountId: string | null, delayMs = 0): void {
  const t = setTimeout(() => { restartAndSend(id, accountId).catch((e) => console.error('[engine-signin]', id, (e as Error).message)); }, delayMs);
  t.unref?.();
}

async function restartAndSend(id: string, accountId: string | null): Promise<void> {
  const claude: any = await import('./claude.js');
  const s = getSession(id);
  // 'restarting': the token renewed itself for this very turn, and that recovery already sends the message again.
  if (!s || s.archived || ['working', 'restarting'].includes(String(s.claude?.state))) return;
  if (accountId && s.claude?.accountId && s.claude.accountId !== accountId) setClaude(id, { accountId });
  const message = unansweredMessage(claude.getChat(id, 0) || []);
  if (claude.isRunning(id)) claude.restart(id, { silent: true });
  if (!message) return;
  claude.appendChat(id, { kind: 'system', text: '⟳ connected — continuing with your last message' });
  const t = setTimeout(() => {
    try {
      claude.sendMessage(id, message.text, message.attachments, { saved: true, hidden: true });
    } catch (e) {
      claude.appendChat(id, { kind: 'error', text: (e as Error).message });
    }
  }, 900);
  t.unref?.();
}

/** Host start. A sign-in from any screen, or a token that renewed itself, answers every card that waits for that account. */
export async function watchSignIns(): Promise<void> {
  const api = await import('./api.js');
  onSignedIn((accountId: string) => {
    const account = getAccount(accountId);
    if (!account) return;
    const cards = api.openSignInCards().filter(({ signIn, createdAt }) =>
      signIn.engine === account.provider && (!signIn.accountId || signIn.accountId === accountId || Date.parse(account.addedAt) >= Date.parse(createdAt)));
    const active = getActiveId(account.provider);
    if (active !== accountId && cards.some(({ signIn }) => signIn.accountId === active)) setActive(accountId);
    cards.forEach(({ sessionId }, i) => {
      api.closeSignInCard(sessionId, 'done', account.label);
      resume(sessionId, accountId, i * RESUME_GAP_MS);
    });
  });
}
