// Background task awareness.
//
// Why: a relay run is one-shot, so anything long (a video build, a render, an
// upload) is started detached and outlives the turn. A later turn then has to
// check on it, restart it or stop it — and that turn used to start blind: it
// did not know what was still running, guessed from `ps`, and reached for
// `pkill`. That went wrong in every way it can: a pattern kill that took out
// the agent's own run, a restart that killed a build's worker but left its
// wrapper to post an empty error, a script edited while a task was executing
// it, failures nobody noticed.
//
// `bin/bg` is the fix for the mechanics (see its header): named tasks, a
// record of each, stop/restart by recorded process group. This module is the
// other half — it reads that registry before each run and tells the agent
// what is running, so the first move is `bin/bg status <name>`, not a guess.
// Same shape as the host memory guard: facts into the prompt, never a block.
//
// It also carries one thing bin/notify cannot here: a task that reported to a
// group topic. Notices to the private chat are queued as context for the
// agent's next turn; targeted sends (--chat/--thread) are not, so without
// this note the agent in a topic would never learn how its own task ended.

import { readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const REPO_DIR = resolve(import.meta.dir, '..');
const BG_BIN = resolve(REPO_DIR, 'bin/bg');
/** Same resolution as bin/bg: next to the settings DB. */
const BG_DIR = resolve(dirname(Bun.env.RELAY_DB || resolve(REPO_DIR, 'data/app.db')), 'bg');

/** How long to wait for `bin/bg list --json` before running without the note. */
const LIST_TIMEOUT_MS = 5_000;
/** An outcome that never reached Telegram is repeated to the agent this long. */
const UNDELIVERED_WINDOW_SEC = 24 * 3600;
const MAX_LISTED = 8;

export type BgTaskState =
  | 'running'
  | 'stopping'
  | 'starting'
  | 'succeeded'
  | 'failed'
  | 'stopped'
  | 'lost';

/** One entry of `bin/bg list --json`. */
export type BgTask = {
  name: string;
  state: BgTaskState;
  command: string;
  /** Telegram chat the outcome is reported to; null = the linked private chat. */
  chat: string | null;
  /** Topic (message_thread_id) inside that chat, if any. */
  thread: string | null;
  /** Unix seconds. */
  started_at: number;
  ended_at: number | null;
  /** Run time so far, or total once ended. */
  seconds: number;
  exit_code: number | null;
  signal: string | null;
  /** bin/notify failed, so nobody was told how this task ended. */
  notify_failed: boolean;
  /** Shell scripts the task executes from the original file. */
  in_place: string[];
  /** Frozen scripts whose original was edited after the task started. */
  changed: string[];
};

const STATES: ReadonlySet<string> = new Set([
  'running', 'stopping', 'starting', 'succeeded', 'failed', 'stopped', 'lost',
]);

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

/** Parse `bin/bg list --json`. Tolerant: anything malformed is dropped, never thrown. */
export function parseTaskList(text: string): BgTask[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const tasks: BgTask[] = [];
  for (const t of raw) {
    if (!t || typeof t !== 'object') continue;
    const o = t as Record<string, unknown>;
    if (typeof o.name !== 'string' || typeof o.state !== 'string' || !STATES.has(o.state)) continue;
    if (typeof o.started_at !== 'number') continue;
    tasks.push({
      name: o.name,
      state: o.state as BgTaskState,
      command: typeof o.command === 'string' ? o.command : '',
      chat: typeof o.chat === 'string' && o.chat ? o.chat : null,
      thread: typeof o.thread === 'string' && o.thread ? o.thread : null,
      started_at: o.started_at,
      ended_at: typeof o.ended_at === 'number' ? o.ended_at : null,
      seconds: typeof o.seconds === 'number' ? o.seconds : 0,
      exit_code: typeof o.exit_code === 'number' ? o.exit_code : null,
      signal: typeof o.signal === 'string' ? o.signal : null,
      notify_failed: o.notify_failed === true,
      in_place: strings(o.in_place),
      changed: strings(o.changed),
    });
  }
  return tasks;
}

/** True when bin/bg has at least one task on record — lets the common case skip the spawn. */
function registryHasTasks(): boolean {
  try {
    return readdirSync(BG_DIR).some((name) => !name.startsWith('.'));
  } catch {
    return false;
  }
}

/**
 * The tasks bin/bg knows about, or [] when there are none or the tool did not
 * answer in time (a note that fails to appear must never hold up a run).
 * Listing also makes bin/bg notice tasks that died without a result.
 */
export async function listBackgroundTasks(): Promise<BgTask[]> {
  if (!registryHasTasks()) return [];
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([BG_BIN, 'list', '--json'], { stdout: 'pipe', stderr: 'ignore', stdin: 'ignore' });
  } catch {
    return [];
  }
  const timer = setTimeout(() => {
    try { proc.kill(9); } catch {}
  }, LIST_TIMEOUT_MS);
  try {
    const [out, code] = await Promise.all([
      new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
      proc.exited,
    ]);
    return code === 0 ? parseTaskList(out) : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function fmtDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s >= 86400) return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${s}s`;
}

const oneLine = (s: string, max: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

const isActive = (t: BgTask) => t.state === 'running' || t.state === 'stopping' || t.state === 'starting';

/** The conversation a run belongs to: a chat, and a topic inside it if any. */
export type Conversation = { chatId: string; threadId?: number | null };

/** True when the task reports to a chat/topic other than the default private chat. */
const isTargeted = (t: BgTask) => t.chat !== null || t.thread !== null;

function reportsHere(t: BgTask, here: Conversation): boolean {
  if (!isTargeted(t)) return false;
  const hereThread = here.threadId != null ? String(here.threadId) : null;
  return (t.chat ?? here.chatId) === here.chatId && t.thread === hereThread;
}

function describeTarget(t: BgTask, here: Conversation, hereIsPrivate: boolean): string {
  if (!isTargeted(t)) return hereIsPrivate ? 'this conversation' : 'the private chat';
  if (reportsHere(t, here)) return 'this conversation';
  return `${t.chat ? `chat ${t.chat}` : 'the linked chat'}${t.thread ? `, topic ${t.thread}` : ''}`;
}

/** Outcomes already shown to each conversation's agent (in-memory: a relay restart shows them once more). */
const shown = new Map<string, Set<string>>();

/**
 * Tasks that reported their outcome to THIS group/topic and that the agent
 * here has not been told about yet. Each is returned once per conversation
 * (`sessionKey`), and only while it is recent.
 */
export function takeNewOutcomes(
  tasks: BgTask[],
  here: Conversation,
  sessionKey: string,
  nowMs: number = Date.now()
): BgTask[] {
  const now = Math.floor(nowMs / 1000);
  const seen = shown.get(sessionKey) ?? new Set<string>();
  const fresh: BgTask[] = [];
  for (const t of tasks) {
    if (isActive(t) || t.ended_at === null || t.notify_failed) continue;
    if (t.state === 'stopped') continue; // the agent stopped it itself
    if (!reportsHere(t, here) || now - t.ended_at > UNDELIVERED_WINDOW_SEC) continue;
    const id = `${t.name}@${t.ended_at}`;
    if (seen.has(id)) continue;
    seen.add(id);
    fresh.push(t);
  }
  if (seen.size > 0) shown.set(sessionKey, seen);
  return fresh;
}

function describeOutcome(t: BgTask): string {
  if (t.state === 'failed') {
    return `FAILED${t.exit_code !== null ? ` (exit ${t.exit_code}${t.signal ? `, SIG${t.signal}` : ''})` : ''}`;
  }
  if (t.state === 'lost') return 'DIED without a result';
  return t.state;
}

/**
 * Plain-text preamble listing what the agent needs to know before it touches
 * background work: every task still running, any task whose outcome could
 * not be delivered to Telegram (so the user has not been told), and
 * `newOutcomes` — tasks that reported to this group/topic since the agent's
 * last turn here (see takeNewOutcomes). Other finished tasks are left out.
 * Returns null when there is nothing to say.
 */
export function formatBackgroundTasksContext(
  tasks: BgTask[],
  here: Conversation,
  hereIsPrivate: boolean,
  nowMs: number = Date.now(),
  newOutcomes: BgTask[] = []
): string | null {
  const now = Math.floor(nowMs / 1000);
  const active = tasks.filter(isActive);
  const undelivered = tasks.filter(
    (t) => !isActive(t) && t.notify_failed && now - (t.ended_at ?? t.started_at) <= UNDELIVERED_WINDOW_SEC
  );
  const total = active.length + undelivered.length + newOutcomes.length;
  if (total === 0) return null;

  const lines: string[] = [];
  const listed = [...active, ...undelivered, ...newOutcomes].slice(0, MAX_LISTED);
  for (const t of listed) {
    const cmd = oneLine(t.command, 90);
    const ago = fmtDuration(now - (t.ended_at ?? t.started_at));
    if (isActive(t)) {
      const what = t.state === 'running' ? `running for ${fmtDuration(t.seconds)}` : t.state;
      lines.push(
        `  - ${t.name} — ${what}, reports to ${describeTarget(t, here, hereIsPrivate)} when it ends — ${cmd}`
      );
      for (const p of t.in_place) {
        lines.push(`      executes ${p} from the original file: do not edit it while this task runs`);
      }
      for (const p of t.changed) {
        lines.push(
          `      ${p} was edited after it started; this run uses the copy it started with (restart to apply)`
        );
      }
    } else if (t.notify_failed) {
      lines.push(
        `  - ${t.name} — ${describeOutcome(t)} ${ago} ago, and that outcome could NOT be delivered to Telegram: ` +
          `tell the user (details: bin/bg status ${t.name}) — ${cmd}`
      );
    } else {
      lines.push(
        `  - ${t.name} — ${describeOutcome(t)} ${ago} ago (after ${fmtDuration(t.seconds)}); its report was ` +
          `posted to this conversation (details: bin/bg status ${t.name}) — ${cmd}`
      );
    }
  }
  const more = total - listed.length;
  if (more > 0) lines.push(`  …and ${more} more (bin/bg list)`);

  return (
    '(Background tasks on this host, started with bin/bg in earlier turns:\n' +
    `${lines.join('\n')}\n` +
    'Check, stop or restart them only through bin/bg (status | logs | stop | restart <name>; ' +
    '`bin/bg list` also shows finished and failed ones). Never use pkill/killall or a PID you ' +
    "found in ps on them: `bin/bg stop` ends the whole task and nothing else, and a stopped task " +
    'posts no failure message.)'
  );
}
