import { describe, expect, test } from 'bun:test';
import {
  formatBackgroundTasksContext,
  parseTaskList,
  takeNewOutcomes,
  type BgTask,
} from './background-tasks.ts';

const NOW = 1_800_000_000_000;
const nowSec = NOW / 1000;

const PRIVATE = { chatId: '42' };
const TOPIC = { chatId: '-100555', threadId: 7 };

function t(over: Partial<BgTask>): BgTask {
  return {
    name: 'render',
    state: 'running',
    command: 'bash render.sh ep12',
    chat: null,
    thread: null,
    started_at: nowSec - 840,
    ended_at: null,
    seconds: 840,
    exit_code: null,
    signal: null,
    notify_failed: false,
    in_place: [],
    changed: [],
    ...over,
  };
}

describe('parseTaskList', () => {
  test('reads bin/bg list --json', () => {
    const tasks = parseTaskList(
      JSON.stringify([
        {
          name: 'render', state: 'running', pid: 4242, command: 'bash render.sh', cwd: '/srv/video',
          chat: '-100555', thread: '7', quiet: false, started_at: 1700000000, ended_at: null, seconds: 12,
          exit_code: null, signal: null, note: null, notify_failed: false,
          in_place: ['/srv/video/render.sh'], frozen: [], changed: [], log: '/x/log',
        },
      ])
    );
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      name: 'render', state: 'running', chat: '-100555', thread: '7', in_place: ['/srv/video/render.sh'],
    });
  });

  test('drops malformed entries instead of throwing', () => {
    expect(parseTaskList('not json')).toEqual([]);
    expect(parseTaskList('{"name":"x"}')).toEqual([]);
    expect(
      parseTaskList(JSON.stringify([null, 3, { name: 'a' }, { name: 'b', state: 'exploded', started_at: 1 }, { name: 'c', state: 'failed', started_at: 1 }]))
        .map((x) => x.name)
    ).toEqual(['c']);
  });
});

describe('formatBackgroundTasksContext', () => {
  test('says nothing when nothing is running and every outcome was delivered', () => {
    expect(formatBackgroundTasksContext([], PRIVATE, true, NOW)).toBeNull();
    expect(
      formatBackgroundTasksContext(
        [
          t({ state: 'succeeded', ended_at: nowSec - 60 }),
          t({ name: 'old', state: 'failed', exit_code: 2, ended_at: nowSec - 60 }),
          t({ name: 'gone', state: 'stopped', ended_at: nowSec - 60 }),
        ],
        PRIVATE,
        true,
        NOW
      )
    ).toBeNull();
  });

  test('lists running tasks with age, destination and command, and how to manage them', () => {
    const c = formatBackgroundTasksContext(
      [t({}), t({ name: 'upload', chat: '-100555', thread: '7', seconds: 75, command: 'rclone copy out remote:' })],
      TOPIC,
      false,
      NOW
    )!;
    expect(c.startsWith('(Background tasks on this host')).toBe(true);
    expect(c.endsWith(')')).toBe(true);
    expect(c).toContain('  - render — running for 14m 0s, reports to the private chat when it ends — bash render.sh ep12');
    expect(c).toContain('  - upload — running for 1m 15s, reports to this conversation when it ends — rclone copy out remote:');
    expect(c).toContain('bin/bg (status | logs | stop | restart <name>');
    expect(c).toContain('Never use pkill/killall');
  });

  test('an untargeted task reports to "this conversation" only when seen from the private chat', () => {
    expect(formatBackgroundTasksContext([t({})], PRIVATE, true, NOW)).toContain('reports to this conversation');
    expect(formatBackgroundTasksContext([t({})], TOPIC, false, NOW)).toContain('reports to the private chat');
  });

  test('names another chat or topic by id', () => {
    const other = t({ chat: '-100555', thread: '9' });
    expect(formatBackgroundTasksContext([other], TOPIC, false, NOW)).toContain('reports to chat -100555, topic 9');
    expect(formatBackgroundTasksContext([t({ chat: '-100777' })], TOPIC, false, NOW)).toContain('reports to chat -100777 when');
    // A whole linked group (no topic) is its own conversation.
    expect(formatBackgroundTasksContext([t({ chat: '-100777' })], { chatId: '-100777' }, false, NOW)).toContain(
      'reports to this conversation'
    );
  });

  test('warns about a script that runs in place, and about an edited frozen one', () => {
    const c = formatBackgroundTasksContext(
      [t({ in_place: ['/srv/video/render.sh'], changed: ['/srv/video/lib.sh'] })],
      PRIVATE,
      true,
      NOW
    )!;
    expect(c).toContain('executes /srv/video/render.sh from the original file: do not edit it while this task runs');
    expect(c).toContain('/srv/video/lib.sh was edited after it started');
  });

  test('surfaces an outcome that never reached Telegram, for a day', () => {
    const failed = t({ name: 'nightly', state: 'failed', exit_code: 137, signal: 'KILL', ended_at: nowSec - 3 * 3600, notify_failed: true });
    const c = formatBackgroundTasksContext([failed], PRIVATE, true, NOW)!;
    expect(c).toContain('nightly — FAILED (exit 137, SIGKILL) 3h 0m ago, and that outcome could NOT be delivered to Telegram');
    expect(c).toContain('bin/bg status nightly');

    const lost = t({ name: 'ghost', state: 'lost', ended_at: nowSec - 60, notify_failed: true });
    expect(formatBackgroundTasksContext([lost], PRIVATE, true, NOW)).toContain('ghost — DIED without a result');

    const stale = { ...failed, ended_at: nowSec - 25 * 3600 };
    expect(formatBackgroundTasksContext([stale], PRIVATE, true, NOW)).toBeNull();
  });

  test('caps the list and keeps the command on one line', () => {
    const many = Array.from({ length: 11 }, (_, i) => t({ name: `task-${i}`, command: `echo a\necho ${'x'.repeat(200)}` }));
    const c = formatBackgroundTasksContext(many, PRIVATE, true, NOW)!;
    expect(c).toContain('task-7');
    expect(c).not.toContain('task-8');
    expect(c).toContain('…and 3 more (bin/bg list)');
    const line = c.split('\n').find((l) => l.includes('task-0'))!;
    expect(line).toContain('echo a echo x');
    expect(line.length).toBeLessThan(200);
  });
});

// bin/notify queues a notice as agent context only when it goes to the
// private chat. A task that reported to a group topic reaches that topic's
// agent through the relay note instead — once.
describe('takeNewOutcomes', () => {
  const here = { chat: '-100555', thread: '7' };
  const done = t({ name: 'encode', ...here, state: 'succeeded', exit_code: 0, ended_at: nowSec - 180, seconds: 252 });

  test('returns a finished task that reported to this topic, once per conversation', () => {
    const fresh = takeNewOutcomes([done], TOPIC, 'conv-a', NOW);
    expect(fresh).toEqual([done]);
    const c = formatBackgroundTasksContext([done], TOPIC, false, NOW, fresh)!;
    expect(c).toContain('encode — succeeded 3m 0s ago (after 4m 12s); its report was posted to this conversation');
    expect(c).toContain('bin/bg status encode');

    expect(takeNewOutcomes([done], TOPIC, 'conv-a', NOW)).toEqual([]);
    // A re-run of the same name is a new outcome.
    const rerun = { ...done, state: 'failed' as const, exit_code: 2, ended_at: nowSec - 10 };
    expect(takeNewOutcomes([rerun], TOPIC, 'conv-a', NOW)).toEqual([rerun]);
  });

  test('leaves out what the agent already knows or must not be told here', () => {
    const cases: BgTask[] = [
      t({ name: 'running', ...here }), // still going: listed as running instead
      t({ name: 'private', state: 'failed', ended_at: nowSec - 60 }), // private chat: bin/notify queued it
      t({ name: 'elsewhere', chat: '-100555', thread: '9', state: 'failed', ended_at: nowSec - 60 }),
      t({ name: 'stopped', ...here, state: 'stopped', ended_at: nowSec - 60 }), // the agent did that itself
      t({ name: 'undelivered', ...here, state: 'failed', ended_at: nowSec - 60, notify_failed: true }), // has its own line
      t({ name: 'ancient', ...here, state: 'failed', ended_at: nowSec - 25 * 3600 }),
    ];
    expect(takeNewOutcomes(cases, TOPIC, 'conv-b', NOW)).toEqual([]);
  });
});
