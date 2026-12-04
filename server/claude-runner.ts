import type {
  AskQuestion,
  Engine,
  EngineAuth,
  EngineCheck,
  EngineResult,
  OnStep,
} from './engine.ts';
import {
  ENGINE_LABELS,
  authEnv,
  getApiKey,
  getAuthMethod,
  getEffort,
  getModel,
  usesHostLogin,
} from './engine.ts';
import { describeDeadline, readClaudeCredential } from './claude-credentials.ts';
import { watchSession } from './claude-stream.ts';

// Kept as aliases for back-compat with existing imports across the server.
export type {
  AskQuestion,
  AskQuestionOption,
} from './engine.ts';
export type ClaudeResult = EngineResult;
export type ClaudeCheck = EngineCheck;

const CLAUDE_TIMEOUT_MS = Number(Bun.env.CLAUDE_TIMEOUT_MS || '0');

/**
 * Cap on a single Bash tool call inside a relay run. Claude Code's own cap is
 * 10 minutes, which is long enough for an agent to sink a whole turn into one
 * foreground command while the user waits with no reply. Five minutes matches
 * the AGENTS.md rule ("anything that may exceed ~5 minutes runs detached") and
 * hands the model a timeout error while it still has the context to detach the
 * work and answer. RELAY_BASH_TIMEOUT_MS overrides; 0 disables the cap.
 */
const BASH_TIMEOUT_MS = Number(Bun.env.RELAY_BASH_TIMEOUT_MS ?? String(5 * 60_000));

/** Env the CLI reads for its Bash tool limits; the host env wins if it sets them. */
export function bashTimeoutEnv(): Record<string, string> {
  if (!(BASH_TIMEOUT_MS > 0)) return {};
  const ms = String(Math.round(BASH_TIMEOUT_MS));
  return {
    BASH_DEFAULT_TIMEOUT_MS: process.env.BASH_DEFAULT_TIMEOUT_MS ?? ms,
    BASH_MAX_TIMEOUT_MS: process.env.BASH_MAX_TIMEOUT_MS ?? ms,
  };
}

/**
 * Arguments for one headless turn. The prompt is deliberately NOT among them:
 * it is written to the CLI's stdin instead.
 *
 * A process's arguments are its command line, and the command line is what
 * `pkill -f <pattern>` / `pgrep -f` match against. With the prompt in argv,
 * every word of the user's message (and of the notes the relay prepends,
 * which name background tasks) was part of the `claude` process's command
 * line — so an agent running `pkill -f render` to stop a render it was asked
 * about matched, and killed, the very run it was executing in. Keeping the
 * prompt out of argv removes that match for every agent, whatever it types.
 * (It also lifts the kernel's argument-size limit off long prompts, and a
 * prompt beginning with "-" can no longer be read as a flag.)
 */
export function claudeArgs(
  sessionId: string | null,
  model: string | null = null,
  effort: string | null = null
): string[] {
  const args = ['-p', '--permission-mode', 'bypassPermissions', '--output-format', 'json'];
  if (sessionId) args.push('--resume', sessionId);
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  return args;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function runClaudeHeadless(
  prompt: string,
  sessionId: string | null,
  signal?: AbortSignal
): Promise<ClaudeResult> {
  // Caller already aborted before we even spawned.
  if (signal?.aborted) {
    return { ok: false, error: 'Stopped before starting.', aborted: true };
  }

  const args = claudeArgs(sessionId, getModel(), getEffort());

  let proc;
  try {
    proc = Bun.spawn(['claude', ...args], {
      // The prompt goes in on stdin, never as an argument — see claudeArgs.
      stdin: new Blob([prompt]),
      stdout: 'pipe',
      stderr: 'pipe',
      // Inject the saved API key when configured for API-key auth; otherwise
      // inherit the host env unchanged (subscription login lives in ~/.claude).
      env: { ...process.env, ...bashTimeoutEnv(), ...authEnv('claude') },
    });
  } catch (err) {
    return {
      ok: false,
      error: `Failed to spawn claude CLI: ${err instanceof Error ? err.message : String(err)}. Is it installed and on PATH?`,
    };
  }

  // SIGTERM the process, then SIGKILL after 3s if it ignores us. Shared by
  // both the timeout guard and the user-initiated abort below.
  const spawned = proc;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  const killProc = (reason: string): void => {
    console.log(`[claude-runner] killing claude (PID ${spawned.pid}): ${reason}`);
    try { spawned.kill(); } catch {}
    forceKillTimer = setTimeout(() => {
      try { spawned.kill(9); } catch {}
    }, 3_000);
  };

  // Optional guard against Claude finishing work but the process never exiting.
  // Disabled by default; set CLAUDE_TIMEOUT_MS to a positive value to enable it.
  let timedOut = false;
  const timer = CLAUDE_TIMEOUT_MS > 0
    ? setTimeout(() => {
        timedOut = true;
        killProc(`${CLAUDE_TIMEOUT_MS / 1000}s timeout`);
      }, CLAUDE_TIMEOUT_MS)
    : undefined;

  // User-initiated stop (or replacement by a newer prompt).
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    killProc('aborted by caller');
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  let stdout: string;
  let stderr: string;
  try {
    [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
  } catch (err) {
    return {
      ok: false,
      error: `claude process error: ${err instanceof Error ? err.message : String(err)}`,
      aborted,
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (forceKillTimer) clearTimeout(forceKillTimer);
    signal?.removeEventListener('abort', onAbort);
  }

  if (aborted) {
    return { ok: false, error: 'Stopped by user.', aborted: true };
  }

  if (timedOut) {
    // Process was killed, but stdout may still contain a valid JSON result
    // (Claude writes it before the process hangs)
    const parsed = tryParseOutput(stdout);
    if (parsed.ok) {
      console.log('[claude-runner] recovered output from timed-out process');
      return parsed;
    }
    return {
      ok: false,
      error: `Claude timed out after ${CLAUDE_TIMEOUT_MS / 60_000} minutes. Partial output: ${stdout.slice(0, 300)}`,
    };
  }

  return tryParseOutput(stdout, stderr);
}

/**
 * In headless mode the CLI auto-denies AskUserQuestion (there's no interactive
 * UI), but the structured question is preserved in `permission_denials`. Pull
 * any out so the caller can render them as text for the user to answer.
 */
function extractQuestions(
  denials?: Array<{ tool_name?: string; tool_input?: any }>,
): AskQuestion[] | undefined {
  if (!Array.isArray(denials)) return undefined;
  const questions: AskQuestion[] = [];
  for (const d of denials) {
    if (d?.tool_name !== 'AskUserQuestion') continue;
    const qs = d.tool_input?.questions;
    if (!Array.isArray(qs)) continue;
    for (const q of qs) {
      if (!q || typeof q.question !== 'string') continue;
      const options = Array.isArray(q.options)
        ? q.options
            .filter((o: any) => o && typeof o.label === 'string')
            .map((o: any) => ({ label: o.label, description: o.description }))
        : [];
      questions.push({
        question: q.question,
        header: typeof q.header === 'string' ? q.header : undefined,
        multiSelect: Boolean(q.multiSelect),
        options,
      });
    }
  }
  return questions.length > 0 ? questions : undefined;
}

function tryParseOutput(
  stdout: string,
  stderr?: string,
): ClaudeResult {
  // A resumed session whose JSONL no longer exists (e.g. the working dir was
  // renamed, or ~/.claude was cleaned) makes claude exit with this on stderr
  // and nothing on stdout. Flag it so the caller can drop the stale id and
  // restart fresh instead of surfacing a scary parse error.
  if (/No conversation found with session ID/i.test(`${stdout}\n${stderr ?? ''}`)) {
    return {
      ok: false,
      error: 'Saved session no longer exists.',
      staleSession: true,
    };
  }
  try {
    const parsed = JSON.parse(stdout) as {
      result?: string;
      session_id?: string;
      is_error?: boolean;
      permission_denials?: Array<{ tool_name?: string; tool_input?: any }>;
    };
    if (parsed.is_error) {
      return { ok: false, error: parsed.result || 'claude reported an error' };
    }
    return {
      ok: true,
      text: (parsed.result ?? '').trim(),
      session_id: parsed.session_id ?? null,
      questions: extractQuestions(parsed.permission_denials),
    };
  } catch (err) {
    return {
      ok: false,
      error: `Failed to parse claude JSON output: ${err instanceof Error ? err.message : String(err)}. Raw: ${stdout.slice(0, 300)}${stderr ? ` Stderr: ${stderr.slice(0, 200)}` : ''}`,
    };
  }
}

export type ClaudeAuthStatus = { loggedIn: boolean; authMethod?: string };

/**
 * Read the CLI's auth status cheaply via `claude auth status --json` (no billed
 * request). Injects the engine's configured auth env so a saved API key / OAuth
 * token is reflected. Note: this reports whether a credential is *configured*,
 * not that it is still valid — a present-but-bad key, or an OAuth login whose
 * refresh token has lapsed, still reads as logged in. `checkClaudeAuth` layers
 * the credential's own expiry on top; real run outcomes (tg-listener) are the
 * final word.
 */
export async function claudeAuthStatus(): Promise<ClaudeAuthStatus | null> {
  try {
    const proc = Bun.spawn(['claude', 'auth', 'status', '--json'], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, ...authEnv('claude') },
    });
    const [out] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const j = JSON.parse(out) as { loggedIn?: boolean; authMethod?: string };
    return {
      loggedIn: j?.loggedIn === true,
      authMethod: typeof j?.authMethod === 'string' ? j.authMethod : undefined,
    };
  } catch {
    return null;
  }
}

export async function checkClaudeAuth(): Promise<EngineAuth> {
  const method = getAuthMethod('claude');
  const hasKey = Boolean(getApiKey('claude'));
  if (method === 'apikey' && !hasKey) {
    return { authed: false, method, hasKey, error: 'No API key saved yet.' };
  }

  const status = await claudeAuthStatus();
  if (!status) {
    return { authed: false, method, hasKey, error: "Couldn't read `claude auth status`." };
  }
  if (status.loggedIn) {
    // `auth status` can't see that the OAuth refresh token has lapsed — but the
    // credential records when it does, and past that point every run fails.
    if (usesHostLogin('claude')) {
      const cred = await readClaudeCredential(true);
      if (cred?.loginExpiresAt && cred.loginExpiresAt <= Date.now()) {
        return {
          authed: false,
          method,
          hasKey,
          error: `Sign-in expired on ${describeDeadline(cred.loginExpiresAt)}: the OAuth refresh token lapsed, so the CLI can no longer renew its session. Sign in again below.`,
        };
      }
    }
    return { authed: true, method, hasKey };
  }
  return {
    authed: false,
    method,
    hasKey,
    error:
      method === 'apikey'
        ? 'Saved API key not detected by the CLI.'
        : 'Not signed in yet.',
  };
}

export async function checkClaudeInstalled(): Promise<ClaudeCheck> {
  let versionProc;
  try {
    versionProc = Bun.spawn(['claude', '--version'], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
  } catch (err) {
    return {
      installed: false,
      error: `Could not spawn claude: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const [vOut, vErr, vCode] = await Promise.all([
    new Response(versionProc.stdout).text(),
    new Response(versionProc.stderr).text(),
    versionProc.exited,
  ]);

  if (vCode !== 0) {
    return {
      installed: false,
      error: vErr.trim() || vOut.trim() || `claude --version exited ${vCode}`,
    };
  }

  let pathStr: string | undefined;
  try {
    const which = Bun.spawn(['which', 'claude'], { stdout: 'pipe', stderr: 'pipe' });
    const [out, , code] = await Promise.all([
      new Response(which.stdout).text(),
      new Response(which.stderr).text(),
      which.exited,
    ]);
    if (code === 0) pathStr = out.trim() || undefined;
  } catch {
    // best-effort
  }

  return {
    installed: true,
    version: vOut.trim() || vErr.trim(),
    path: pathStr,
  };
}

/**
 * Claude Code engine. Live steps come from tailing the JSONL session file
 * Claude writes to ~/.claude/projects/… (see claude-stream), which runs
 * alongside the headless `claude -p` invocation.
 */
export const claudeEngine: Engine = {
  id: 'claude',
  label: ENGINE_LABELS.claude,
  check: checkClaudeInstalled,
  checkAuth: checkClaudeAuth,
  async run(prompt, sessionId, signal, onStep: OnStep): Promise<EngineResult> {
    // The JSONL file is named after the session id. On a brand-new session we
    // don't know it yet, so live streaming only kicks in once a session exists
    // (same limitation as before this was an engine).
    const sid = sessionId ?? 'unknown';
    const stopWatch = await watchSession(sid, onStep);
    let watchStopped = false;
    const stop = () => {
      if (watchStopped) return;
      watchStopped = true;
      stopWatch();
    };
    // Stop the watcher synchronously the moment we're aborted, so a replacement
    // run can't end up with two watchers tailing the same file.
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });

    try {
      const result = await runClaudeHeadless(prompt, sessionId, signal);
      // Give the watcher a beat to flush final writes — but not when aborted,
      // since a replacement run may already be watching the same file.
      if (!signal?.aborted) await sleep(1000);
      return result;
    } finally {
      stop();
    }
  },
};
