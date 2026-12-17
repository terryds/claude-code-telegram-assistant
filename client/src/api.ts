async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message =
      (body && typeof body === 'object' && 'error' in body && String((body as any).error)) ||
      `HTTP ${res.status}`;
    throw new Error(message);
  }
  return body as T;
}

export type BotInfo = { id: number; username: string; first_name: string };

export type EngineId = 'claude';
export type EngineInfo = { id: EngineId; label: string };

export type AuthMethod = 'subscription' | 'apikey';
export type AuthProbe = {
  authed: boolean;
  method: AuthMethod;
  error?: string;
  checked_at: number;
};
export type AuthConfig = {
  method: AuthMethod;
  hasKey: boolean;
  last?: AuthProbe | null;
  /** When the host's subscription sign-in lapses (ms epoch); null/absent if
   *  unknown or not applicable (API key, legacy token). */
  login_expires_at?: number | null;
};
export type EngineAuth = {
  authed: boolean;
  method: AuthMethod;
  hasKey: boolean;
  error?: string;
  checked_at?: number;
  login_expires_at?: number | null;
};

export type PersonaInfo = {
  persona: string;
  custom: boolean;
  default_persona: string;
};

export type GroupCaptureMode = 'topic' | 'group';

export type GroupLink = {
  id: number;
  chat_id: string;
  topic_id: string | null; // null = the whole group
  chat_title: string | null;
  topic_name: string | null;
};

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export type Status = {
  onboarded: boolean;
  bot_token_set: boolean;
  chat_id: string | null;
  bot: BotInfo | null;
  /** Last characters of the stored bot token ("••••abcd") — the token itself is never sent. */
  token_hint: string | null;
  /** Telegram said no to the stored token: it was revoked in @BotFather. */
  token_rejected: boolean;
  /** Why `bot` is null, when Telegram could not be asked or said no. */
  bot_error: string | null;
  /** Known even when the token is rejected (read from the token / remembered). */
  bot_id: string | null;
  bot_username: string | null;
  /** Why incoming messages are not arriving although the token is accepted. */
  poll_error: string | null;
  relay_enabled: boolean;
  groups: GroupLink[];
  engine: EngineId;
  engines: EngineInfo[];
  model: string | null;
  effort: EffortLevel | null;
  auth: AuthConfig;
};

export type ReplaceTokenResult =
  /** A valid token of another bot — nothing changed; resend with allow_switch to go ahead. */
  | {
      applied: false;
      reason: 'different_bot';
      current: { id: string | null; username: string | null };
      bot: BotInfo;
    }
  | {
      applied: true;
      unchanged: boolean;
      switched: boolean;
      /** After a switch: could the new bot write to the linked chat? Null otherwise. */
      chat_reachable: boolean | null;
      bot: BotInfo;
    };

export type SkillInfo = {
  name: string;
  description: string;
  /** 'project' | 'personal' | 'plugin' */
  source: string;
  /** For plugin skills, the plugin's short name. */
  plugin?: string;
};

export type McpStatus = 'connected' | 'needs_auth' | 'failed' | 'pending' | 'unknown';
export type McpServer = {
  name: string;
  target: string;
  transport: string | null;
  status: McpStatus;
  statusText: string;
};
export type McpSnapshot = { servers: McpServer[]; checked_at: number; error?: string };

export type PluginInfo = {
  id: string;
  name: string;
  marketplace: string;
  version: string;
  scope: string;
  enabled: boolean;
  installedAt: string | null;
  lastUpdated: string | null;
  description: string | null;
  skills: number;
  agents: number;
  commands: number;
  hasMcp: boolean;
  hasHooks: boolean;
};

export type MemoryEntry = {
  id: string;
  name: string;
  description: string;
  type: string;
  body: string;
  modified: string | null;
  file: string;
};
export type MemoryProject = {
  slug: string;
  cwd: string | null;
  dir: string;
  index: string | null;
  memories: MemoryEntry[];
};
export type InstructionFile = {
  label: string;
  scope: 'project' | 'global';
  path: string;
  content: string;
  modified: string | null;
};
export type MemoriesReport = {
  cwd: string;
  current: MemoryProject | null;
  instructions: InstructionFile[];
  others: MemoryProject[];
};

export type RequiredSkill = { name: string; installed: boolean };

export type Capabilities = {
  skills: SkillInfo[];
  plugins: PluginInfo[];
  mcp: McpSnapshot | null;
  /** Skills the relay depends on (bin/install installs them). */
  required_skills: RequiredSkill[];
};

export type QrPairing = {
  pairing_id: string;
  suggested_username: string;
  deep_link: string;
  qr_payload: string;
  expires_at: string;
};

export type QrPollResult =
  | { status: 'waiting'; expires_at: string }
  | { status: 'ready'; bot: BotInfo; chat_id: string | null }
  | { status: 'expired' }
  | { status: 'claimed' }
  | { status: 'error'; error: string };

export type CommitInfo = { sha: string; subject: string; date?: string };

export type UpdateState = {
  phase: 'running' | 'failed' | 'success';
  step?: string;
  detail?: string;
  old?: string;
  new?: string;
  ts: number;
};

/** Most recent remote check — manual or the relay's own periodic one. */
export type UpdateCheckRecord = {
  behind: number;
  commits: CommitInfo[];
  head: string | null;
  checked_at: number;
  error?: string;
};

export type UpdateInfo = {
  current: CommitInfo | null;
  managed: boolean;
  running: boolean;
  state: UpdateState | null;
  check: UpdateCheckRecord | null;
};

export type UpdateCheck = {
  ok: true;
  behind: number;
  commits: CommitInfo[];
  head: string | null;
  checked_at: number;
};

export type AgentCheck = {
  installed: boolean;
  version?: string;
  path?: string;
  error?: string;
};
/** @deprecated use AgentCheck */
export type ClaudeCheck = AgentCheck;

export type Bookmark = {
  id: number;
  url: string;
  title: string;
  favicon: string | null; // data: URI, fetched server-side
  created_at: number;
  updated_at: number;
};

export type Job = {
  id: number;
  name: string;
  description: string;
  schedule: string; // 5-field cron expression, UTC
  script_path: string;
  enabled: number;
  created_at: number;
  updated_at: number;
  last_run_at: number | null;
  last_exit_code: number | null;
  last_output: string | null;
  consecutive_failures: number;
  next_run_at: number | null;
  running: boolean;
};

export type MessageLogEntry = {
  id: number;
  created_at: number;
  direction: 'in' | 'out';
  text: string;
  session_id: string | null;
  ok: boolean;
  error: string | null;
};

export type FeedEvent =
  | {
      etype: 'message';
      id: number;
      created_at: number;
      direction: 'in' | 'out';
      text: string;
      session_id: string | null;
      ok: boolean;
      error: string | null;
    }
  | {
      etype: 'step';
      id: number;
      created_at: number;
      session_id: string | null;
      kind: 'thinking' | 'tool_use' | 'tool_result';
      tool_name: string | null;
      tool_input: string | null;
      result_text: string | null;
    };

export const api = {
  status: () => request<Status>('/status'),
  agentCheck: (engine: EngineId) =>
    request<AgentCheck>(`/agent-check?engine=${engine}`),
  authCheck: (engine: EngineId) =>
    request<EngineAuth>(`/auth-check?engine=${engine}`),
  authConfig: (engine: EngineId) =>
    request<AuthConfig>(`/auth-config?engine=${engine}`),
  setAuthConfig: (
    engine: EngineId,
    body: { method?: AuthMethod; apiKey?: string }
  ) =>
    request<{ ok: true } & AuthConfig>('/auth-config', {
      method: 'POST',
      body: JSON.stringify({ engine, ...body }),
    }),
  claudeLoginStart: () =>
    request<{ url: string }>('/auth/claude-login/start', { method: 'POST' }),
  claudeLoginCode: (code: string) =>
    request<{ ok: true }>('/auth/claude-login/code', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  claudeLoginStatus: () =>
    request<{ state: 'idle' | 'awaiting' | 'done' | 'error'; error?: string }>(
      '/auth/claude-login/status'
    ),
  claudeLoginCancel: () =>
    request<{ ok: true }>('/auth/claude-login/cancel', { method: 'POST' }),
  setEngine: (engine: EngineId) =>
    request<{ ok: true; engine: EngineId }>('/engine', {
      method: 'POST',
      body: JSON.stringify({ engine }),
    }),
  capabilities: () => request<Capabilities>('/capabilities'),
  refreshMcp: () => request<McpSnapshot>('/capabilities/mcp/refresh', { method: 'POST' }),
  memories: () => request<MemoriesReport>('/memories'),
  stepCleanup: () => request<{ seconds: number }>('/step-cleanup'),
  setStepCleanup: (seconds: number) =>
    request<{ ok: true; seconds: number }>('/step-cleanup', {
      method: 'POST',
      body: JSON.stringify({ seconds }),
    }),
  modelConfig: () =>
    request<{
      model: string | null;
      effort: EffortLevel | null;
      model_aliases: string[];
      effort_levels: EffortLevel[];
    }>('/model'),
  setModelConfig: (body: { model?: string; effort?: string }) =>
    request<{
      ok: true;
      model: string | null;
      effort: EffortLevel | null;
      settings_error: string | null;
    }>('/model', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  persona: () => request<PersonaInfo>('/persona'),
  setPersona: (persona: string) =>
    request<{ ok: true; persona: string; custom: boolean }>('/persona', {
      method: 'POST',
      body: JSON.stringify({ persona }),
    }),
  saveToken: (token: string) =>
    request<{ ok: true; bot: BotInfo }>('/onboarding/save-token', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),
  replaceToken: (token: string, allowSwitch = false) =>
    request<ReplaceTokenResult>('/telegram/token', {
      method: 'POST',
      body: JSON.stringify({ token, allow_switch: allowSwitch }),
    }),
  qrStart: () => request<QrPairing>('/onboarding/qr/start', { method: 'POST' }),
  qrPoll: (id: string) => request<QrPollResult>(`/onboarding/qr/${id}`),
  qrCancel: (id: string) =>
    request<{ ok: true }>(`/onboarding/qr/${id}/cancel`, { method: 'POST' }),
  startCapture: () =>
    request<{ ok: true }>('/onboarding/start-capture', { method: 'POST' }),
  cancelCapture: () =>
    request<{ ok: true }>('/onboarding/cancel-capture', { method: 'POST' }),
  captured: () => request<{ chat_id: string | null }>('/onboarding/captured'),
  groupStartCapture: (mode: GroupCaptureMode) =>
    request<{ ok: true; mode: GroupCaptureMode }>('/group/start-capture', {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }),
  groupCancelCapture: () =>
    request<{ ok: true }>('/group/cancel-capture', { method: 'POST' }),
  groupStatus: () =>
    request<{ capturing: boolean; mode: GroupCaptureMode | null; groups: GroupLink[] }>(
      '/group/status'
    ),
  groupUnlink: (id: number) =>
    request<{ ok: true }>('/group/unlink', {
      method: 'POST',
      body: JSON.stringify({ id }),
    }),
  setRelay: (enabled: boolean) =>
    request<{ ok: true; enabled: boolean }>('/relay', {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),
  bookmarks: () => request<{ bookmarks: Bookmark[] }>('/bookmarks'),
  addBookmark: (body: { url: string; title?: string }) =>
    request<{ ok: true; bookmark: Bookmark }>('/bookmarks', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateBookmark: (id: number, body: { url?: string; title?: string }) =>
    request<{ ok: true; bookmark: Bookmark }>(`/bookmarks/${id}`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteBookmark: (id: number) =>
    request<{ ok: true }>(`/bookmarks/${id}`, { method: 'DELETE' }),
  refreshBookmark: (id: number) =>
    request<{ ok: true; bookmark: Bookmark; reachable: boolean }>(
      `/bookmarks/${id}/refresh`,
      { method: 'POST' }
    ),
  jobs: () => request<{ jobs: Job[] }>('/jobs'),
  updateJob: (
    id: number,
    body: { description?: string; schedule?: string; enabled?: boolean }
  ) =>
    request<{ ok: true; job: Job }>(`/jobs/${id}`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteJob: (id: number) =>
    request<{ ok: true }>(`/jobs/${id}`, { method: 'DELETE' }),
  runJob: (id: number) =>
    request<{ ok: true; exit_code: number; output: string; sent: boolean }>(
      `/jobs/${id}/run`,
      { method: 'POST' }
    ),
  updateInfo: () => request<UpdateInfo>('/update/info'),
  updateCheck: () => request<UpdateCheck>('/update/check', { method: 'POST' }),
  updateRun: () => request<{ ok: true }>('/update/run', { method: 'POST' }),
  resetSession: () => request<{ ok: true }>('/reset-session', { method: 'POST' }),
  messages: (limit = 50) =>
    request<{ messages: MessageLogEntry[] }>(`/messages?limit=${limit}`),
  feed: (limit = 300) =>
    request<{ events: FeedEvent[] }>(`/feed?limit=${limit}`),
  reset: () => request<{ ok: true }>('/reset', { method: 'POST' }),
};
