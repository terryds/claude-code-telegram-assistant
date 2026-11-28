// End-to-end tests for bin/bg: they run the real script against a throwaway
// registry and real processes, because every bug this tool exists to prevent
// was a process-level one (the wrong thing got signalled, or only part of a
// task did). Telegram is replaced by a stub notifier that records each notice.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { formatBackgroundTasksContext, parseTaskList, takeNewOutcomes, type BgTask } from './background-tasks.ts';

const BG = resolve(import.meta.dir, '../bin/bg');

let root: string;
let work: string;
let env: Record<string, string>;

beforeEach(() => {
  // realpath: bin/bg reports physical paths, and macOS's tmpdir is a symlink.
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bg-test-')));
  work = join(root, 'work');
  mkdirSync(work);
  mkdirSync(join(root, 'data'));
  mkdirSync(join(root, 'notices'));
  // Stands in for bin/notify: one file per call — first line the arguments,
  // the rest the message. Written aside and renamed in, so a test never
  // reads half a notice.
  writeFileSync(
    join(root, 'notify-stub'),
    `#!/usr/bin/env bash\nf="$(date +%s)-$$"\n{ printf '%s\\n' "$*"; cat; } > "${root}/$f.tmp" && mv "${root}/$f.tmp" "${root}/notices/$f"\n`
  );
  chmodSync(join(root, 'notify-stub'), 0o755);
  writeFileSync(join(root, 'notify-broken'), '#!/usr/bin/env bash\ncat >/dev/null\nexit 1\n');
  chmodSync(join(root, 'notify-broken'), 0o755);
  env = {
    ...(process.env as Record<string, string>),
    RELAY_DB: join(root, 'data', 'app.db'),
    BG_NOTIFY: join(root, 'notify-stub'),
    BG_STOP_GRACE: '2',
  };
});

afterEach(() => {
  // Nothing a test started may outlive it.
  for (const t of list()) {
    if (t.state === 'running' || t.state === 'stopping') bg(['stop', t.name]);
  }
  for (const pid of strays) kill9(pid);
  strays.length = 0;
  rmSync(root, { recursive: true, force: true });
});

/** PIDs a test knowingly orphaned (see the "lost" test). */
const strays: number[] = [];

function bg(args: string[], extraEnv: Record<string, string> = {}) {
  const r = Bun.spawnSync([BG, ...args], { cwd: work, env: { ...env, ...extraEnv }, stdout: 'pipe', stderr: 'pipe' });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

function list(): BgTask[] {
  return parseTaskList(bg(['list', '--json']).out);
}

function task(name: string): BgTask & { note?: string | null } {
  const raw = JSON.parse(bg(['list', '--json']).out) as Array<BgTask & { note?: string | null }>;
  const t = raw.find((x) => x.name === name);
  if (!t) throw new Error(`no task ${name}`);
  return t;
}

function notices(): Array<{ args: string; text: string }> {
  return readdirSync(join(root, 'notices'))
    .sort()
    .map((f) => {
      const body = readFileSync(join(root, 'notices', f), 'utf8');
      const nl = body.indexOf('\n');
      return { args: body.slice(0, nl), text: body.slice(nl + 1) };
    });
}

const taskLog = (name: string) => readFileSync(join(root, 'data', 'bg', name, 'log'), 'utf8');
const supervisorPid = (name: string) =>
  Number(readFileSync(join(root, 'data', 'bg', name, 'pid'), 'utf8').split(' ')[0]);

/** Alive and not a zombie. */
function alive(pid: number): boolean {
  const r = Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(pid)], { stdout: 'pipe', stderr: 'ignore' });
  const stat = r.stdout.toString().trim();
  return r.exitCode === 0 && stat !== '' && !stat.startsWith('Z');
}

function kill9(pid: number): void {
  try { process.kill(pid, 'SIGKILL'); } catch {}
}

async function waitFor<T>(what: string, fn: () => T | false | null | undefined, ms = 8000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

const ended = (name: string) => () => {
  const t = task(name);
  return t.state !== 'running' && t.state !== 'starting' && t.state !== 'stopping' ? t : false;
};

/**
 * A build the way agents write them: a wrapper that starts a worker, waits
 * for it, and reports failure itself if the worker dies. Prints both PIDs.
 */
function writeBuildScript(): string {
  const p = join(work, 'build.sh');
  writeFileSync(
    p,
    [
      '#!/usr/bin/env bash',
      'echo "wrapper $$"',
      'sleep 300 &',
      'echo "worker $!"',
      'wait $!',
      'echo "worker gone — the rest of the job carried on"',
      '"$BG_NOTIFY" "build failed:" < /dev/null',
      '',
    ].join('\n')
  );
  chmodSync(p, 0o755);
  return p;
}

const pidFromLog = (name: string, label: string) => () => {
  const m = new RegExp(`^${label} (\\d+)$`, 'm').exec(taskLog(name));
  return m ? Number(m[1]) : false;
};

describe('bin/bg start', () => {
  test('runs detached in its own process group and reports success to the task topic', async () => {
    const r = bg(['start', 'Hello World', '--chat', '-1001234', '--thread', '42', '--', 'echo hi; sleep 1.2; echo all done']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('started hello-world');
    expect(r.out).toContain('chat -1001234, topic 42');

    // `bg start` has exited; the task is still running, in a group of its own.
    const pid = supervisorPid('hello-world');
    expect(alive(pid)).toBe(true);
    const pgid = (p: number | string) =>
      Bun.spawnSync(['ps', '-o', 'pgid=', '-p', String(p)], { stdout: 'pipe' }).stdout.toString().trim();
    expect(pgid(pid)).toBe(String(pid));
    expect(pgid(process.pid)).not.toBe(String(pid));
    expect(task('hello-world').state).toBe('running');

    const t = await waitFor('the task to end', ended('hello-world'));
    expect(t.state).toBe('succeeded');
    expect(t.exit_code).toBe(0);

    const [n] = await waitFor('the success notice', () => (notices().length ? notices() : false));
    expect(n.args).toBe('--md --chat -1001234 --thread 42');
    expect(n.text).toContain('✅ **Background task `hello-world` finished**');
    expect(n.text).toContain('all done');
    expect(notices()).toHaveLength(1);
  }, 20_000);

  test('a later failure is reported with its exit code and last output', async () => {
    expect(bg(['start', 'render', '--', 'echo frame 1; sleep 1.2; echo "encoder: no space left" >&2; exit 7']).code).toBe(0);
    const t = await waitFor('the task to fail', ended('render'));
    expect(t.state).toBe('failed');
    expect(t.exit_code).toBe(7);

    const [n] = await waitFor('the failure notice', () => (notices().length ? notices() : false));
    expect(n.args).toBe('--md'); // no target → bin/notify's default, the linked private chat
    expect(n.text).toContain('❌ **Background task `render` failed**');
    expect(n.text).toContain('exit code 7');
    expect(n.text).toContain('encoder: no space left');
    expect(n.text).toContain('bin/bg logs render');
    expect(bg(['list']).out).toContain('FAILED exit 7');
  }, 20_000);

  test('a command that dies at once fails the start call itself, and says an empty log is empty', async () => {
    const r = bg(['start', 'typo', '--', 'exit 3']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('FAILED immediately');
    expect(r.err).toContain('exit code 3');
    const [n] = await waitFor('the failure notice', () => (notices().length ? notices() : false));
    expect(n.text).toContain('exit code 3');
    expect(n.text).toContain('It produced no output.');
  }, 20_000);

  test('--quiet drops the success message but never a failure', async () => {
    bg(['start', 'timer', '--quiet', '--', 'true']);
    await waitFor('timer to end', ended('timer'));
    bg(['start', 'broken', '--quiet', '--', 'exit 2']);
    await waitFor('broken to end', ended('broken'));
    const all = await waitFor('the failure notice', () => (notices().length ? notices() : false));
    expect(all).toHaveLength(1);
    expect(all[0].text).toContain('`broken` failed');
  }, 20_000);

  test('refuses a second task under a running name instead of starting a twin', () => {
    expect(bg(['start', 'build', '--', 'sleep', '300']).code).toBe(0);
    const pid = supervisorPid('build');
    const r = bg(['start', 'build', '--', 'sleep', '300']);
    expect(r.code).toBe(2);
    expect(r.err).toContain("already running");
    expect(r.err).toContain('bin/bg restart build');
    expect(supervisorPid('build')).toBe(pid);
    expect(alive(pid)).toBe(true);
  }, 20_000);

  test('simultaneous starts of one name produce exactly one task', async () => {
    const runs = await Promise.all(
      Array.from({ length: 6 }, () =>
        Bun.spawn([BG, 'start', 'race', '--', 'sleep', '300'], { cwd: work, env, stdout: 'ignore', stderr: 'ignore' }).exited
      )
    );
    expect(runs.filter((c) => c === 0)).toHaveLength(1);
    expect(runs.filter((c) => c === 2)).toHaveLength(5);
    const supervisors = Bun.spawnSync(['ps', '-A', '-o', 'command='], { stdout: 'pipe' })
      .stdout.toString()
      .split('\n')
      .filter((l) => l.includes(`__supervise ${join(root, 'data', 'bg', 'race')}`));
    expect(supervisors).toHaveLength(1);
    expect(readdirSync(join(root, 'data', 'bg'))).toEqual(['race']); // no lock left behind
  }, 30_000);

  test('rejects shell syntax that was split into words, with the fix', () => {
    const r = bg(['start', 'web', '--', 'cd', 'app']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('ONE quoted string');
    expect(list()).toHaveLength(0);
    const e = bg(['start', 'web', '--', 'NODE_ENV=production', 'bun', 'run', 'build']);
    expect(e.code).toBe(1);
    expect(e.err).toContain('ONE quoted string');
  });

  test('remembers when the outcome could not be delivered', async () => {
    bg(['start', 'nightly', '--', 'exit 2'], { BG_NOTIFY: join(root, 'notify-broken') });
    const t = await waitFor('the undelivered flag', () => (task('nightly').notify_failed ? task('nightly') : false));
    expect(t.state).toBe('failed');
    expect(bg(['list']).out).toContain('NOT delivered');
    // …and the relay turns that into a line for the next agent turn.
    expect(formatBackgroundTasksContext(list(), { chatId: '1' }, true)).toContain('could NOT be delivered to Telegram');
  }, 20_000);
});

describe('bin/bg stop / restart', () => {
  test('stop ends the whole tree — wrapper and worker — and posts nothing', async () => {
    writeBuildScript();
    expect(bg(['start', 'build', '--', './build.sh']).code).toBe(0);
    const worker = await waitFor('the worker pid', pidFromLog('build', 'worker'));
    const wrapper = await waitFor('the wrapper pid', pidFromLog('build', 'wrapper'));
    const sup = supervisorPid('build');
    expect(alive(worker)).toBe(true);

    const r = bg(['stop', 'build']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('stopped build');

    // When `stop` returns, nothing of the task is left.
    expect(alive(worker)).toBe(false);
    expect(alive(wrapper)).toBe(false);
    expect(alive(sup)).toBe(false);
    expect(task('build').state).toBe('stopped');

    // The wrapper never got to "carry on" and report a failure of its own,
    // and bin/bg does not report a stop as a failure.
    await Bun.sleep(400);
    expect(taskLog('build')).not.toContain('carried on');
    expect(notices()).toHaveLength(0);

    // Stopping again is a no-op, not an error.
    const again = bg(['stop', 'build']);
    expect(again.code).toBe(0);
    expect(again.out).toContain('not running');
  }, 20_000);

  test('stop falls back to SIGKILL for a task that ignores SIGTERM', async () => {
    bg(['start', 'stubborn', '--', "trap '' TERM; echo up; while :; do sleep 1; done"]);
    await waitFor('the task to be up', () => taskLog('stubborn').includes('up'));
    const sup = supervisorPid('stubborn');
    const group = () =>
      Bun.spawnSync(['ps', '-A', '-o', 'pid=,pgid=,stat='], { stdout: 'pipe' })
        .stdout.toString()
        .split('\n')
        .map((l) => l.trim().split(/\s+/))
        .filter((c) => c[1] === String(sup) && !c[2]?.startsWith('Z'));
    expect(group().length).toBeGreaterThan(1);

    const r = bg(['stop', 'stubborn']);
    expect(r.code).toBe(0);
    expect(group()).toHaveLength(0);
    expect(task('stubborn').state).toBe('stopped');
    expect(notices()).toHaveLength(0);
  }, 20_000);

  test('stop also ends a descendant that moved to a process group of its own', async () => {
    // Job control inside the task puts the worker in a new group, the way a
    // nested tool or `setsid` would — a plain group kill would miss it.
    bg(['start', 'nested', '--', 'set -m; sleep 300 & echo "escaped $!"; set +m; wait']);
    const escaped = await waitFor('the escaped pid', pidFromLog('nested', 'escaped'));
    const pgid = Bun.spawnSync(['ps', '-o', 'pgid=', '-p', String(escaped)], { stdout: 'pipe' }).stdout.toString().trim();
    expect(pgid).not.toBe(String(supervisorPid('nested')));
    expect(alive(escaped)).toBe(true);

    expect(bg(['stop', 'nested']).code).toBe(0);
    expect(alive(escaped)).toBe(false);
    expect(task('nested').state).toBe('stopped');
  }, 20_000);

  test('restart replaces the whole old task: no surviving worker, no failure message from the old run', async () => {
    writeBuildScript();
    bg(['start', 'build', '--chat', '-77', '--thread', '5', '--', './build.sh']);
    const oldWorker = await waitFor('the worker pid', pidFromLog('build', 'worker'));
    const oldSup = supervisorPid('build');

    const r = bg(['restart', 'build']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('stopped the running build');
    expect(r.out).toContain('started build');

    expect(alive(oldWorker)).toBe(false);
    expect(alive(oldSup)).toBe(false);
    const newWorker = await waitFor('the new worker pid', pidFromLog('build', 'worker'));
    expect(newWorker).not.toBe(oldWorker);
    expect(alive(newWorker)).toBe(true);

    const t = task('build');
    expect(t.state).toBe('running');
    expect([t.chat, t.thread]).toEqual(['-77', '5']); // same command, cwd and destination as before
    // The old run's output is kept one round.
    expect(bg(['logs', 'build', '--prev']).out).toContain(`worker ${oldWorker}`);

    await Bun.sleep(400);
    expect(notices()).toHaveLength(0);
  }, 20_000);

  test('refuses to stop or restart a task from inside that task (it would kill the caller)', async () => {
    // What an agent turn launched *by* a task would do if it tried to manage
    // the task it is running in.
    bg(['start', 'selfie', '--', `sleep 0.3; "${BG}" stop selfie; echo "stop-rc=$?"; "${BG}" restart selfie; echo "restart-rc=$?"; echo survived`]);
    const t = await waitFor('the task to end', ended('selfie'));
    const out = taskLog('selfie');
    expect(out).toContain('REFUSED');
    expect(out).toContain('stop-rc=2');
    expect(out).toContain('restart-rc=2');
    expect(out).toContain('survived');
    expect(t.state).toBe('succeeded');
  }, 20_000);
});

describe('bin/bg and scripts', () => {
  test('runs a frozen copy of a shell script, so editing the script mid-run cannot change the run', async () => {
    const script = join(work, 'render.sh');
    writeFileSync(script, '#!/usr/bin/env bash\necho "v1 start"\nsleep 1.5\necho "v1 end"\n');
    chmodSync(script, 0o755);

    const r = bg(['start', 'render', '--', 'bash', 'render.sh']);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`frozen copy of ${script}`);
    await waitFor('the script to start', () => taskLog('render').includes('v1 start'));

    // Overwrite the original in place (same inode) while it is "running".
    writeFileSync(script, '#!/usr/bin/env bash\necho "HIJACKED BY AN EDIT"\necho "HIJACKED BY AN EDIT"\necho "HIJACKED BY AN EDIT"\n');
    expect(bg(['status', 'render']).out).toContain('CHANGED');
    expect(task('render').changed).toEqual([script]);

    const t = await waitFor('the task to end', ended('render'));
    expect(t.state).toBe('succeeded');
    expect(taskLog('render')).toBe('v1 start\nv1 end\n');

    // A restart picks up the edited script.
    bg(['restart', 'render']);
    await waitFor('the restarted task to end', ended('render'));
    expect(taskLog('render')).toContain('HIJACKED BY AN EDIT');
  }, 20_000);

  test('a script that looks up its own location runs in place, and says so everywhere', async () => {
    const script = join(work, 'deploy.sh');
    writeFileSync(script, '#!/usr/bin/env bash\ncd "$(dirname "$0")"\necho "here: $(pwd -P)"\nsleep 300\n');
    chmodSync(script, 0o755);

    const r = bg(['start', 'deploy', '--', './deploy.sh']);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`IN PLACE: ${script}`);
    expect(r.out).not.toContain('frozen copy');
    // It really did run from its own directory, not from a copy elsewhere.
    await waitFor('the script output', () => taskLog('deploy').includes('here: '));
    expect(taskLog('deploy')).toContain(`here: ${work}`);

    expect(task('deploy').in_place).toEqual([script]);
    expect(bg(['list']).out).toContain('runs in place (do not edit while running)');
    expect(formatBackgroundTasksContext(list(), { chatId: '1' }, true)).toContain(`executes ${script} from the original file`);
  }, 20_000);
});

describe('bin/bg list / gc', () => {
  test('a task whose supervisor was killed is reported as lost, not left looking alive', async () => {
    bg(['start', 'ghost', '--chat', '-9', '--', 'sleep', '300']);
    const sup = supervisorPid('ghost');
    // The command the supervisor was running; it outlives a SIGKILLed supervisor.
    const child = await waitFor('the command to be running', () => {
      const rows = Bun.spawnSync(['ps', '-A', '-o', 'pid=,ppid='], { stdout: 'pipe' }).stdout.toString().split('\n');
      const row = rows.map((l) => l.trim().split(/\s+/)).find((c) => c[1] === String(sup));
      return row ? Number(row[0]) : false;
    });
    strays.push(child);
    kill9(sup);
    await waitFor('the supervisor to be gone', () => !alive(sup));

    const t = task('ghost'); // any bin/bg call notices
    expect(t.state).toBe('lost');
    expect(t.note).toContain(`pids: ${child}`);
    const [n] = await waitFor('the lost notice', () => (notices().length ? notices() : false));
    expect(n.args).toBe('--md --chat -9');
    expect(n.text).toContain('died without finishing');
    // Noticed once, reported once.
    bg(['list']);
    expect(notices()).toHaveLength(1);
  }, 20_000);

  test('list --json feeds the relay note: running tasks, addressed to the conversation', async () => {
    bg(['start', 'upload', '--chat', '-555', '--thread', '7', '--', 'sleep', '300']);
    const tasks = list();
    expect(tasks.map((t) => t.name)).toEqual(['upload']);
    const note = formatBackgroundTasksContext(tasks, { chatId: '-555', threadId: 7 }, false)!;
    expect(note).toContain('upload — running for');
    expect(note).toContain('reports to this conversation');
    expect(note).toContain('bin/bg');
    // Seen from the private chat, or from another topic of the same group.
    expect(formatBackgroundTasksContext(tasks, { chatId: '42' }, true)).toContain('reports to chat -555, topic 7');
    expect(formatBackgroundTasksContext(tasks, { chatId: '-555', threadId: 8 }, false)).toContain('reports to chat -555, topic 7');
  }, 20_000);

  test('a task that reported to a group topic is told to that topic\'s agent once', async () => {
    bg(['start', 'encode', '--chat', '-555', '--thread', '7', '--', 'echo boom; exit 4']);
    await waitFor('the task to end', ended('encode'));
    const here = { chatId: '-555', threadId: 7 };
    const fresh = takeNewOutcomes(list(), here, 'topic-session');
    expect(fresh.map((t) => t.name)).toEqual(['encode']);
    const note = formatBackgroundTasksContext(list(), here, false, Date.now(), fresh)!;
    expect(note).toContain('encode — FAILED (exit 4)');
    expect(note).toContain('its report was posted to this conversation');
    // Next turn in the same topic: nothing new. Another topic: never.
    expect(takeNewOutcomes(list(), here, 'topic-session')).toEqual([]);
    expect(takeNewOutcomes(list(), { chatId: '-555', threadId: 8 }, 'other-topic')).toEqual([]);
  }, 20_000);

  test('gc forgets finished tasks and never a running one', async () => {
    bg(['start', 'done-one', '--quiet', '--', 'true']);
    await waitFor('done-one to end', ended('done-one'));
    bg(['start', 'still-going', '--', 'sleep', '300']);

    expect(bg(['gc']).out).toContain('removed 0'); // younger than BG_KEEP
    const r = bg(['gc', '--all']);
    expect(r.out).toContain('removed done-one');
    expect(list().map((t) => t.name)).toEqual(['still-going']);
    expect(existsSync(join(root, 'data', 'bg', 'done-one'))).toBe(false);
  }, 20_000);
});
