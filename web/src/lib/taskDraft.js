// The task that someone types for a new session, before there is a session to keep it. The first screen and the new session
// form share it, and it stays until a session takes it: through setup, a tab change and a reload.
const KEY = 'arigami.newTask';
export function getTaskDraft() {
  try { return sessionStorage.getItem(KEY) || ''; } catch { return ''; }
}
export function setTaskDraft(text) {
  try { if (text) sessionStorage.setItem(KEY, text); else sessionStorage.removeItem(KEY); } catch { /* storage is off */ }
}
/** A short name for a task: its first line, cut at a word. */
export function taskTitle(text, max = 48) {
  const line = String(text || '').trim().split('\n')[0].trim();
  if (line.length <= max) return line;
  return `${line.slice(0, max + 1).replace(/\s+\S*$/, '').slice(0, max)}…`;
}
