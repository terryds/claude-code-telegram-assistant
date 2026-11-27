/**
 * Drives Claude Code's subscription sign-in (`claude auth login`) from the
 * dashboard, so the operator never has to open a terminal.
 *
 * Unlike the old `setup-token` flow (which minted a token we stored in the DB
 * and injected per-run), `auth login` writes real credentials to the host
 * (~/.claude / keychain) — so plain `claude` works machine-wide afterwards,
 * not just relay-spawned runs.
 *
 * The login is a raw-mode TUI (Ink): it crashes on a plain pipe and needs a
 * real PTY (see pty-bridge.py). We:
 *   1. read its output and scrape the OAuth authorize URL,
 *   2. hand the URL to the UI (the user authorizes in their own browser; the
 *      CLI polls the OAuth server and usually finishes on its own),
 *   3. optionally write a pasted code back into the PTY (fallback path —
 *      the redirect page shows one),
 *   4. watch for the CLI's "Login successful." to mark completion.
 *
 * Only one login runs at a time.
 */
import { homedir } from 'node:os';
import { getAuthConfig, saveAuthProbe, setOauthToken } from './engine.ts';
import { claudeAuthStatus } from './claude-runner.ts';
import { invalidateCredentialCache } from './claude-credentials.ts';

/**
 * Env for the interactive CLI. pm2 runs the relay with a stripped environment
 * (often no TERM, sometimes no HOME), and the raw-mode TUI silently exits 0 with
 * no output when TERM is missing on Linux — so backfill sane defaults.
 */
function loginEnv(): Record<string, string | undefined> {
  return {
    ...process.env,
    HOME: process.env.HOME || homedir(),
    TERM: process.env.TERM || 'xterm-256color',
  };
}

type Subproc = Bun.Subprocess<'pipe', 'pipe', 'pipe'>;

export type LoginState = 'awaiting' | 'done' | 'error';

type LoginSession = {
  proc: Subproc;
  buf: string;
  url: string | null;
  state: LoginState;
  error: string | null;
};

let session: LoginSession | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Strip ANSI/OSC escapes and stray control chars, keeping \n \r \t. */
function stripAnsi(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC … BEL/ST
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '') // CSI
    .replace(/\x1b[=>]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
}

/**
 * Replace anything that looks like an OAuth authorize URL (complete or still
 * partially flushed). Its query is a live sign-in secret (state / PKCE
 * challenge, or an opaque token) — it must never reach error messages or logs.
 */
export function redactAuthUrls(text: string): string {
  return text.replace(/https?:\/\/\S*oauth\/authorize\S*/gi, '[authorization URL redacted]');
}

/** A human-readable tail of CLI output for error messages (auth URLs redacted). */
function tidyTail(raw: string, max = 500): string {
  const clean = redactAuthUrls(stripAnsi(raw))
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
  return clean.slice(-max);
}

// Where Claude Code sends the browser to authorize, across CLI versions.
const OAUTH_HOSTS = new Set([
  'claude.ai',
  'claude.com',
  'platform.claude.com',
  'console.anthropic.com',
]);
const OAUTH_PATH = /^\/(?:cai\/)?oauth\/authorize$/;

/** HTTPS, a known Claude OAuth host + authorize path, and a non-empty query. */
function isClaudeAuthorizeUrl(candidate: string): boolean {
  let u: URL;
  try {
    u = new URL(candidate);
  } catch {
    return false;
  }
  return (
    u.protocol === 'https:' &&
    !u.username &&
    !u.password &&
    u.port === '' &&
    OAUTH_HOSTS.has(u.hostname) &&
    OAUTH_PATH.test(u.pathname) &&
    u.search.length > 1
  );
}

/**
 * Extract the authorize URL from PTY output. `auth login` prints it on one
 * line (the bridge sets a 1000-col window, so no wrapping), prefixed with
 * "If the browser didn't open, visit: ". Requiring the trailing newline
 * guarantees we never return a partially-flushed URL.
 *
 * The query is treated as opaque: older CLIs print the classic
 * `?client_id=…&state=…` form, newer ones a single opaque token
 * (`?abc-Opaque_123`) with no `state=` at all. The URL is returned exactly as
 * printed — never re-serialized — so whatever the CLI signed stays intact.
 */
export function extractAuthorizeUrl(raw: string): string | null {
  const clean = stripAnsi(raw);
  for (const m of clean.matchAll(/(https?:\/\/\S+)[ \t]*[\r\n]/gi)) {
    if (isClaudeAuthorizeUrl(m[1])) return m[1];
  }
  return null;
}

/** Accept a bare code, or extract it from a pasted callback URL. */
function normalizePastedCode(raw: string): string {
  const s = raw.trim();
  if (/[?&]code=/.test(s)) {
    try {
      const u = new URL(s);
      const code = u.searchParams.get('code') ?? '';
      const state = u.searchParams.get('state');
      // Claude's manual exchange expects `code#state`.
      if (code) return state ? `${code}#${state}` : code;
    } catch {
      // not a URL — fall through
    }
  }
  return s;
}

// Run the login inside a real PTY via our Python bridge (the server has no
// controlling tty of its own, and the raw-mode TUI requires one).
const BRIDGE = new URL('./pty-bridge.py', import.meta.url).pathname;
function ptyCommand(): string[] {
  return ['python3', BRIDGE, 'claude', 'auth', 'login'];
}

/**
 * Kill one attempt's CLI and release the session slot — but only if that slot
 * still belongs to this attempt. A canceled or superseded attempt finishing
 * late must never take down the login that replaced it.
 */
function endSession(s: LoginSession): void {
  try {
    s.proc.kill();
  } catch {
    // ignore
  }
  if (session === s) session = null;
}

export function cancelClaudeLogin(): void {
  if (session) endSession(session);
}

/** True if Claude reports a logged-in subscription (cheap, no billed request). */
export async function isClaudeLoggedIn(): Promise<boolean> {
  const status = await claudeAuthStatus();
  return status?.loggedIn === true;
}

/**
 * Start `claude auth login` in a PTY and return the authorize URL to show the
 * user. Replaces any in-progress login.
 */
export async function startClaudeLogin(
  cmd: string[] = ptyCommand() // overridable so tests never run a real login
): Promise<{ url: string }> {
  cancelClaudeLogin();

  let proc: Subproc;
  try {
    proc = Bun.spawn(cmd, {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: loginEnv(),
    });
  } catch (err) {
    throw new Error(
      `Couldn't start the login process (is python3 installed?): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  const s: LoginSession = {
    proc,
    buf: '',
    url: null,
    state: 'awaiting',
    error: null,
  };
  session = s;
  console.error(`[claude-login] started pid=${proc.pid} cmd=${cmd.join(' ')}`);

  // Continuously drain stdout (so the PTY doesn't block) and watch for both the
  // authorize URL and completion. The CLI polls the OAuth server, so "Login
  // successful." usually appears on its own once the user authorizes — with a
  // pasted code (the fallback path) or without one.
  const drained = (async () => {
    try {
      const reader = proc.stdout.getReader();
      const dec = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        s.buf += dec.decode(value, { stream: true });
        if (!s.url) s.url = extractAuthorizeUrl(s.buf);
        if (s.state === 'awaiting') {
          const clean = stripAnsi(s.buf);
          if (/Login successful/i.test(clean)) {
            // Credentials now live on the host (~/.claude / keychain). Clear
            // any legacy setup-token from the DB so runs and auth probes stop
            // overriding the machine-wide login.
            setOauthToken('claude', '');
            // A fresh login is proof of auth: flip the cached status now (even
            // if nobody is looking at the dashboard) and re-read the new expiry.
            saveAuthProbe('claude', { authed: true, ...getAuthConfig('claude') });
            invalidateCredentialCache();
            s.state = 'done';
          } else if (
            /OAuth error:|Invalid code|expired|Press Enter to retry|Login failed/i.test(clean)
          ) {
            // The CLI rejected the code (wrong/truncated/expired). Surface it
            // and stop, rather than leaving the user staring at a spinner.
            const line = clean.match(/OAuth error:[^\n\r]*/i)?.[0];
            s.error = (line || 'Sign-in failed — the code may be wrong or expired.')
              .replace(/\s+/g, ' ')
              .trim();
            s.state = 'error';
            try {
              s.proc.kill();
            } catch {
              // ignore
            }
          }
        }
      }
    } catch {
      // process ended / killed
    }
    // The process has exited. If we never saw success, it's a failure.
    const exitCode = await proc.exited.catch(() => -1);
    if (s.state === 'awaiting') {
      s.state = 'error';
      const tail = tidyTail(s.buf, 600);
      s.error =
        tail || `Sign-in ended before completing (CLI exited code ${exitCode}, no output).`;
      console.error(
        `[claude-login] auth login exited code=${exitCode} bufLen=${s.buf.length} tail=${JSON.stringify(
          tidyTail(s.buf, 400)
        )}`
      );
    }
  })();
  // Drain stderr too.
  (async () => {
    try {
      // Await first, then append: `s.buf += await …` would capture the buffer
      // as it was at spawn and wipe all stdout read in the meantime.
      const errText = await new Response(proc.stderr).text();
      s.buf += errText;
    } catch {
      // ignore
    }
  })();

  // Wait up to 25s for the URL to appear (or the process to die early).
  const deadline = Date.now() + 25_000;
  let exitedEarly = false;
  proc.exited.then(() => {
    exitedEarly = true;
  });
  while (!s.url && session === s && Date.now() < deadline && !exitedEarly) {
    await sleep(200);
  }

  // A CLI that dies right away can exit before its last output is read; let
  // the drain loop finish so the error below quotes what it actually said.
  if (exitedEarly) await Promise.race([drained, sleep(1000)]);

  // Canceled, or replaced by a newer start, while we were waiting: this
  // attempt's CLI is already dead and the session slot is no longer ours, so
  // leave it alone (a newer login may be in it) and just bow out.
  if (session !== s) {
    endSession(s);
    throw new Error('This sign-in attempt was canceled or replaced by a newer one.');
  }

  if (!s.url) {
    const tail = tidyTail(s.buf);
    endSession(s);
    throw new Error(
      tail
        ? `Couldn't read a sign-in URL from the CLI. Output:\n${tail}`
        : 'Timed out waiting for a sign-in URL from the CLI.'
    );
  }
  return { url: s.url };
}

/**
 * Feed the code the user pasted into the waiting CLI (the fallback path when
 * the CLI's own polling doesn't complete). Completion is observed
 * asynchronously by the drain loop, so callers poll `claudeLoginStatus`.
 */
export async function submitClaudeLoginCode(
  raw: string
): Promise<{ ok: boolean; error?: string }> {
  const s = session;
  if (!s) return { ok: false, error: 'No sign-in is in progress — start again.' };
  if (s.state === 'done') return { ok: true };
  if (s.state === 'error') {
    return { ok: false, error: s.error || 'Sign-in already failed — start again.' };
  }

  const code = normalizePastedCode(raw);
  if (!code) return { ok: false, error: 'Paste the code from the sign-in page.' };

  try {
    // The CLI's paste prompt is a raw-mode Ink input. Send the code, then send
    // Enter (\r — NOT \n) as a SEPARATE write: if the \r rides in the same chunk
    // as the code, Ink treats it as pasted text and never submits.
    s.proc.stdin.write(code);
    await s.proc.stdin.flush();
    await sleep(250);
    s.proc.stdin.write('\r');
    await s.proc.stdin.flush();
  } catch (err) {
    return {
      ok: false,
      error: `Couldn't send the code to the CLI: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
  return { ok: true };
}

/** Poll the in-progress sign-in. `done` means the host is now signed in. */
export function claudeLoginStatus(): { state: 'idle' | LoginState; error?: string } {
  if (!session) return { state: 'idle' };
  return { state: session.state, error: session.error ?? undefined };
}
