// Strings the HOST writes (health details, card outcomes, CLI errors) are English and developer-shaped.
// The few that a first-run person actually meets are recognised here and shown through the locale files, so
// they follow the UI language; anything unknown is shown as written.
import { t } from './i18n.js';

const RULES = [
  [/^(?:claude|codex|gemini|agy) exited \d+:.*(?:not logged in|\/login|unauthori[sz]ed|auth)/i, 'server.engineNotSignedIn'],
  [/not logged in|please run \/login|^not signed in$/i, 'server.engineNotSignedIn'],
  [/^display :?\d+ not reachable/i, 'server.desktopDown'],
  [/^screen disabled/i, 'server.desktopOff'],
  [/skipped by the human/i, 'server.skippedByHuman'],
  [/invalid_grant/i, 'server.badCode'],
  [/state mismatch/i, 'server.stateMismatch'],
  [/^no pairing code issued/i, 'server.noPairingCode'],
  [/^wrong pairing code/i, 'server.wrongPairingCode'],
  [/^too many attempts . locked/i, 'server.pairingLocked'],
  [/^the token has a space in it/i, 'server.tokenSpace'],
  [/^that token is too short/i, 'server.tokenShort'],
  [/^GitHub refused this token/i, 'server.githubRefused'],
  [/^that does not look like a GitHub token/i, 'server.githubToken'],
  [/^invalid OAuth token/i, 'server.claudeToken'],
  [/^Tailscale is not installed/i, 'server.noTailscale'],
  [/^the name "[^"]+" is already used for /i, 'server.repoNameTaken'],
  [/^The host restarted in the middle of this answer/, 'server.interrupted'],
  [/paste the address your browser landed on/i, 'server.pasteAddress'],
];

// A chat error comes from an engine or a tool, so only the lines about the session itself may be replaced there.
const IN_CHAT = new Set(['server.engineNotSignedIn', 'server.desktopDown', 'server.desktopOff', 'server.interrupted']);
export function chatErrorText(s) {
  const text = String(s ?? '');
  const rule = RULES.find(([re, key]) => IN_CHAT.has(key) && re.test(text));
  return rule ? t(rule[1]) : text;
}

/** The localized line for a known host message, else the message itself. */
export function serverText(s) {
  const text = String(s ?? '');
  for (const [re, key] of RULES) if (re.test(text)) return t(key);
  return text;
}
