/**
 * Shared types and selection logic for pluggable coding-agent engines.
 *
 * The relay drives Claude Code. Engines follow one model: spawn a CLI once per
 * Telegram message, stream intermediate steps (thinking, tool calls, results)
 * back live, and return a final result. Conversations are continued by
 * resuming a session id. A single global engine is active at a time (stored in
 * settings); the user switches it via the dashboard or the `/engine` Telegram
 * command. (Codex was supported until the `codex-support` branch.)
 */
import { writeClaudeModel, type SettingsSync } from './claude-settings.ts';
import { getSetting, setSetting, deleteSetting } from './db.ts';

export type EngineId = 'claude';

export const ENGINE_IDS: EngineId[] = ['claude'];

export const ENGINE_LABELS: Record<EngineId, string> = {
  claude: 'Claude Code',
};

export function isEngineId(v: string): v is EngineId {
  return v === 'claude';
}

// ── Streamed steps ──────────────────────────────────────────────────

export type StepKind = 'thinking' | 'tool_use' | 'tool_result' | 'text';

export type EngineStep = {
  kind: StepKind;
  ts: string; // HH:MM:SS
  toolName?: string; // for tool_use
  toolInput?: string; // truncated input
  resultText?: string; // for tool_result
  text?: string; // for text blocks
};

export type OnStep = (step: EngineStep) => void | Promise<void>;

// ── Results ─────────────────────────────────────────────────────────

export type AskQuestionOption = { label: string; description?: string };
export type AskQuestion = {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: AskQuestionOption[];
};

export type EngineResult =
  | { ok: true; text: string; session_id: string | null; questions?: AskQuestion[] }
  | { ok: false; error: string; aborted?: boolean; staleSession?: boolean };

export type EngineCheck = {
  installed: boolean;
  version?: string;
  path?: string;
  error?: string;
};

// ── Auth ────────────────────────────────────────────────────────────

export type AuthMethod = 'subscription' | 'apikey';

/** Result of a live auth probe (a real one-shot run against the CLI). */
export type EngineAuth = {
  /** The probe completed a turn successfully — the CLI is usable. */
  authed: boolean;
  /** The configured auth method for this engine. */
  method: AuthMethod;
  /** Whether an API key is saved (only meaningful when method === 'apikey'). */
  hasKey: boolean;
  /** Explanation surfaced when not authed (the CLI's error, or a hint). */
  error?: string;
};

/** Persisted auth setup for an engine, without running a probe. */
export type AuthConfig = { method: AuthMethod; hasKey: boolean };

/** One pluggable coding agent. */
export interface Engine {
  id: EngineId;
  label: string;
  /** Verify the CLI is installed and usable. */
  check(): Promise<EngineCheck>;
  /**
   * Live-probe whether the CLI is authenticated, using the engine's configured
   * auth method (subscription login, or an injected saved API key). Runs a
   * tiny one-shot turn, so it is slow and consumes one request.
   */
  checkAuth(): Promise<EngineAuth>;
  /**
   * Run one turn. Streams steps via `onStep` while working, honours `signal`
   * for user-initiated stops, and resolves with the final result. `sessionId`
   * is null for a fresh conversation, otherwise the id to resume.
   */
  run(
    prompt: string,
    sessionId: string | null,
    signal: AbortSignal | undefined,
    onStep: OnStep
  ): Promise<EngineResult>;
}

// ── Selection ───────────────────────────────────────────────────────

const ENGINE_KEY = 'engine';

export function getEngineId(): EngineId {
  const v = getSetting(ENGINE_KEY);
  return v && isEngineId(v) ? v : 'claude';
}

export function setEngineId(id: EngineId): void {
  setSetting(ENGINE_KEY, id);
}

// ── Auth config (per-engine, persisted) ─────────────────────────────

/** Env var each CLI reads its API key from when using API-key auth. */
export const API_KEY_ENV: Record<EngineId, string> = {
  claude: 'ANTHROPIC_API_KEY',
};

export function isAuthMethod(v: string): v is AuthMethod {
  return v === 'subscription' || v === 'apikey';
}

const authMethodKey = (id: EngineId) => `auth_method_${id}`;
const apiKeyKey = (id: EngineId) => `api_key_${id}`;
const oauthTokenKey = (id: EngineId) => `oauth_token_${id}`;

export function getAuthMethod(id: EngineId): AuthMethod {
  const v = getSetting(authMethodKey(id));
  return v && isAuthMethod(v) ? v : 'subscription';
}

export function setAuthMethod(id: EngineId, method: AuthMethod): void {
  setSetting(authMethodKey(id), method);
}

export function getApiKey(id: EngineId): string | null {
  return getSetting(apiKeyKey(id));
}

/** Save (or, with an empty string, clear) the API key for an engine. */
export function setApiKey(id: EngineId, key: string): void {
  const k = key.trim();
  if (k) setSetting(apiKeyKey(id), k);
  else deleteSetting(apiKeyKey(id));
}

/**
 * Legacy long-lived subscription OAuth token (the old `claude setup-token`
 * onboarding stored one here). New sign-ins use `claude auth login`, which
 * writes credentials to the host itself and clears this. While a token is
 * still present (installs that haven't re-signed-in), it's injected as
 * CLAUDE_CODE_OAUTH_TOKEN so they keep working. Only Claude uses it.
 */
export function getOauthToken(id: EngineId): string | null {
  return getSetting(oauthTokenKey(id));
}

export function setOauthToken(id: EngineId, token: string): void {
  const t = token.trim();
  if (t) setSetting(oauthTokenKey(id), t);
  else deleteSetting(oauthTokenKey(id));
}

export function getAuthConfig(id: EngineId): AuthConfig {
  return { method: getAuthMethod(id), hasKey: Boolean(getApiKey(id)) };
}

/**
 * True when runs depend on the host CLI's own subscription sign-in (as opposed
 * to an injected API key or legacy setup-token) — i.e. when that login's
 * expiry is what decides whether the relay works.
 */
export function usesHostLogin(id: EngineId): boolean {
  return getAuthMethod(id) === 'subscription' && !getOauthToken(id);
}

/**
 * Run errors that mean the CLI's credentials are dead, not that the turn
 * itself failed. Covers the CLI's sign-out wording across versions:
 * "Not logged in · Please run /login", "Failed to authenticate: OAuth session
 * expired and could not be refreshed", 401s, bad API keys.
 */
export const AUTH_ERROR_RE =
  /not logged in|please run \/login|invalid api key|token .{0,30}(expired|revoked)|authentication[_ ]?error|401 unauthorized|oauth session expired|could not be refreshed|failed to authenticate|oauth_no_inference_scope/i;

export function isAuthError(error: string): boolean {
  return AUTH_ERROR_RE.test(error);
}

// ── Cached auth probe ───────────────────────────────────────────────
//
// A live probe is slow and consumes a real request, so the dashboard shouldn't
// re-probe on every load. Persist the last probe's outcome and serve that
// instantly; it's invalidated whenever the auth setup changes.

export type AuthProbeRecord = {
  authed: boolean;
  method: AuthMethod;
  error?: string;
  checked_at: number;
};

const authProbeKey = (id: EngineId) => `auth_probe_${id}`;

export function getLastAuthProbe(id: EngineId): AuthProbeRecord | null {
  const raw = getSetting(authProbeKey(id));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as AuthProbeRecord;
  } catch {
    return null;
  }
}

export function saveAuthProbe(id: EngineId, probe: EngineAuth): AuthProbeRecord {
  const rec: AuthProbeRecord = {
    authed: probe.authed,
    method: probe.method,
    ...(probe.error ? { error: probe.error } : {}),
    checked_at: Date.now(),
  };
  setSetting(authProbeKey(id), JSON.stringify(rec));
  return rec;
}

export function clearAuthProbe(id: EngineId): void {
  deleteSetting(authProbeKey(id));
}

/**
 * Env overrides to apply when spawning the CLI:
 *  - API-key auth: inject the saved key under the var the CLI reads.
 *  - Subscription auth: nothing — the CLI uses the host's own login — unless a
 *    legacy setup-token is still stored (Claude), in which case inject it.
 */
export function authEnv(id: EngineId): Record<string, string> {
  if (getAuthMethod(id) === 'apikey') {
    const key = getApiKey(id);
    return key ? { [API_KEY_ENV[id]]: key } : {};
  }
  if (id === 'claude') {
    const token = getOauthToken('claude');
    if (token) return { CLAUDE_CODE_OAUTH_TOKEN: token };
  }
  return {};
}

// ── Model & effort selection ────────────────────────────────────────
//
// Global settings passed to `claude -p` as --model / --effort. Empty/absent
// means "let the CLI use its own default". Changing them does NOT reset
// sessions — the next turn just runs with the new flags.
//
// The model is also written to Claude Code's own settings file, for the runs on
// this host the relay does not start (see claude-settings.ts). --model is still
// passed: a resumed session keeps the model it started with otherwise.

const MODEL_KEY = 'claude_model';
const EFFORT_KEY = 'claude_effort';

/** Common aliases offered in the dashboard; any full model id is also valid. */
export const MODEL_ALIASES = ['fable', 'opus', 'sonnet', 'haiku'] as const;

export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export function isEffortLevel(v: string): v is EffortLevel {
  return (EFFORT_LEVELS as readonly string[]).includes(v);
}

/**
 * A model alias or id as the CLI takes it: one word, not starting with "-"
 * (which the CLI would read as another flag). Covers aliases (`opus`,
 * `opus[1m]`), full ids, and Bedrock/Vertex ids and ARNs. Anything else is a
 * typo ("/model opus please") that would make every following run fail.
 */
export function isModelName(v: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]*$/.test(v) && v.length <= 200;
}

export function getModel(): string | null {
  const v = getSetting(MODEL_KEY)?.trim();
  return v && isModelName(v) ? v : null;
}

/** Empty clears. The relay's own setting is saved even if the file write fails. */
export function setModel(model: string): SettingsSync {
  const m = model.trim();
  const valid = m && isModelName(m) ? m : null;
  if (valid) setSetting(MODEL_KEY, valid);
  else deleteSetting(MODEL_KEY);
  return writeClaudeModel(valid);
}

export function getEffort(): EffortLevel | null {
  const v = getSetting(EFFORT_KEY);
  return v && isEffortLevel(v) ? v : null;
}

export function setEffort(effort: string): void {
  const e = effort.trim();
  if (e && isEffortLevel(e)) setSetting(EFFORT_KEY, e);
  else deleteSetting(EFFORT_KEY);
}

/** Current HH:MM:SS, for steps whose source events carry no timestamp. */
export function nowTs(): string {
  return new Date().toISOString().slice(11, 19);
}

export function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + '…' : s;
}
