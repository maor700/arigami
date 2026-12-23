// Whether a tool call can have changed something on GitHub. A wrong yes costs one read, a wrong no shows an old status until
// the next look, so a command that only reads counts too.
const SHELL = /(?:^|[\s;&|()`'"/=$])gh(?:\.exe)?\s|\bgit\b[^\n;&|]*\spush\b|\bapi\.github\.com\b/;

export const canChangeGithub = (tool: string, command?: string): boolean => (command === undefined ? /^mcp__.*github/i.test(tool) : SHELL.test(command));
