// Whether a tool call of an agent can have changed something on GitHub. A wrong yes costs one read, a wrong no shows an old
// status until the next look, so a command that only reads counts too.
const SHELL = /(?:^|[\s;&|()`'"/=$])gh(?:\.exe)?\s|\bgit\b[^\n;&|]*\spush\b|\bapi\.github\.com\b/;

export function canChangeGithub(name: unknown, input: any): boolean {
  if (/^mcp__.*github/i.test(String(name))) return true;
  const command = Array.isArray(input?.command) ? input.command.join(' ') : input?.command;
  return typeof command === 'string' && SHELL.test(command);
}
