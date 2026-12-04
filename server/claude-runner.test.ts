import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeArgs, runClaudeHeadless } from './claude-runner.ts';

describe('claudeArgs', () => {
  test('never carries the prompt', () => {
    expect(claudeArgs(null)).toEqual(['-p', '--permission-mode', 'bypassPermissions', '--output-format', 'json']);
    expect(claudeArgs('sess-1')).toEqual([
      '-p', '--permission-mode', 'bypassPermissions', '--output-format', 'json', '--resume', 'sess-1',
    ]);
  });

  test('passes the chosen model and effort, and neither flag when unset', () => {
    expect(claudeArgs('sess-1', 'opus', 'high')).toEqual([
      '-p', '--permission-mode', 'bypassPermissions', '--output-format', 'json',
      '--resume', 'sess-1', '--model', 'opus', '--effort', 'high',
    ]);
    expect(claudeArgs(null, 'claude-fable-5-2', null)).toEqual([
      '-p', '--permission-mode', 'bypassPermissions', '--output-format', 'json',
      '--model', 'claude-fable-5-2',
    ]);
    const bare = claudeArgs(null, null, null);
    expect(bare).not.toContain('--model');
    expect(bare).not.toContain('--effort');
  });
});

// Runs the real spawn path against a stand-in `claude` on PATH.
describe('runClaudeHeadless', () => {
  let dir: string;
  let savedPath: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fake-claude-'));
    mkdirSync(join(dir, 'bin'));
    // Records its arguments and stdin, and asks the question `pkill -f` asks:
    // which processes have this pattern on their command line?
    writeFileSync(
      join(dir, 'bin', 'claude'),
      [
        '#!/usr/bin/env bash',
        `printf '%s\\n' "$@" > "${dir}/argv"`,
        `cat > "${dir}/stdin"`,
        `pgrep -f "$FAKE_CLAUDE_PATTERN" > "${dir}/matches" || true`,
        `echo $$ > "${dir}/pid"`,
        `echo '{"result":"pong","session_id":"sess-9","is_error":false}'`,
        '',
      ].join('\n')
    );
    chmodSync(join(dir, 'bin', 'claude'), 0o755);
    savedPath = process.env.PATH;
    process.env.PATH = `${join(dir, 'bin')}:${savedPath}`;
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    delete process.env.FAKE_CLAUDE_PATTERN;
    rmSync(dir, { recursive: true, force: true });
  });

  test('delivers the prompt on stdin, so no word of it is on the process command line', async () => {
    const word = `render-${crypto.randomUUID()}`;
    const prompt = `-p please stop the ${word} build\nand tell me "why" it's slow`;
    process.env.FAKE_CLAUDE_PATTERN = word;

    const result = await runClaudeHeadless(prompt, 'sess-9');
    expect(result).toMatchObject({ ok: true, text: 'pong', session_id: 'sess-9' });

    expect(readFileSync(join(dir, 'stdin'), 'utf8')).toBe(prompt);
    const argv = readFileSync(join(dir, 'argv'), 'utf8');
    expect(argv).not.toContain(word);
    expect(argv.split('\n').slice(0, 5)).toEqual(['-p', '--permission-mode', 'bypassPermissions', '--output-format', 'json']);
    expect(argv).toContain('--resume\nsess-9');

    // `pkill -f <word from the user's message>` would have nothing to hit:
    // not the agent's own run, not anything else.
    const pid = readFileSync(join(dir, 'pid'), 'utf8').trim();
    const matches = readFileSync(join(dir, 'matches'), 'utf8').split('\n').filter(Boolean);
    expect(matches).not.toContain(pid);
    expect(matches).toEqual([]);
  });
});
