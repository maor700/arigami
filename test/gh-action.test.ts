// Which tool calls of an agent make the host read GitHub again.
import { test, expect } from 'bun:test';
import { canChangeGithub } from '../server/lib/gh-action.ts';

const shell = (command: unknown) => canChangeGithub('Bash', { command });

test('a shell command with gh, git push or the GitHub API, in every form that an engine writes it', () => {
  for (const c of [
    'gh pr create --fill', 'cd x && gh pr merge 3', "/bin/bash -lc 'gh pr ready'", 'x=$(gh api user)', '/usr/bin/gh pr close 3', 'GH_TOKEN=x gh pr edit', 'a\ngh pr view',
    'git push', 'git -C /w push origin HEAD', "/bin/bash -lc 'git add . && git push -u origin x'", 'curl -X POST https://api.github.com/repos/a/b/pulls', ['bash', '-lc', 'gh pr create'],
  ]) expect([c, shell(c)]).toEqual([c, true]);
});

test('other commands and tools do not count', () => {
  for (const c of ['git status', 'git log; echo push', 'cat gh.txt', 'ls high gh-pages', 'bun test test/gh-action.test.ts', 'git commit -m fix', '', undefined, 7]) expect([c, shell(c)]).toEqual([c, false]);
  expect(canChangeGithub('Read', { file_path: '/x/gh ' })).toBe(false);
  expect(canChangeGithub('mcp__linear__save_issue', {})).toBe(false);
  expect(canChangeGithub('Bash', null)).toBe(false);
});

test('a tool of a GitHub MCP server, by the name of the server or of the tool', () => {
  for (const n of ['mcp__github__create_pull_request', 'mcp__plugin_github_github__merge', 'mcp__composio-mcp__GITHUB_CREATE_A_PULL_REQUEST']) expect(canChangeGithub(n, {})).toBe(true);
});
