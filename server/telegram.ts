import { getSetting } from './db.ts';
import { getDashboardUrl } from './dashboard-url.ts';

export type TelegramConfig = {
  botToken: string | null;
  chatId: string | null;
};

export type BotInfo = {
  id: number;
  username: string;
  first_name: string;
};

export type ChatInfo = {
  id: number;
  type: string;
  title: string | null;
  username: string | null;
  first_name: string | null;
  last_message_at: number | null;
};

export type TelegramChat = {
  id: number;
  type: string;
  title?: string;
  username?: string;
  first_name?: string;
};

export type TelegramPhotoSize = {
  file_id: string;
  file_unique_id: string;
  file_size?: number;
  width: number;
  height: number;
};

export type TelegramVideo = {
  file_id: string;
  file_unique_id: string;
  width: number;
  height: number;
  duration: number;
  mime_type?: string;
  file_name?: string;
  file_size?: number;
};

// Round "video note" messages carry the same fields we care about, so they
// reuse the video shape (no width/height, but file_id + duration + size).
export type TelegramVideoNote = {
  file_id: string;
  file_unique_id: string;
  length?: number;
  duration: number;
  file_size?: number;
};

export type TelegramDocument = {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
};

// Voice notes (OGG/opus) and audio files (mp3, m4a, …) share the fields we use.
export type TelegramVoice = {
  file_id: string;
  file_unique_id: string;
  duration: number;
  mime_type?: string;
  file_size?: number;
};

export type TelegramAudio = {
  file_id: string;
  file_unique_id: string;
  duration: number;
  performer?: string;
  title?: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
};

export type TelegramMessage = {
  message_id: number;
  date: number;
  text?: string;
  caption?: string;
  photo?: TelegramPhotoSize[];
  video?: TelegramVideo;
  video_note?: TelegramVideoNote;
  animation?: TelegramVideo;
  voice?: TelegramVoice;
  audio?: TelegramAudio;
  document?: TelegramDocument;
  chat: TelegramChat;
  // Forum-topic messages: thread id of the topic + a flag distinguishing them
  // from plain reply threads. Messages in a topic quote the topic-created
  // service message, which carries the topic's name.
  message_thread_id?: number;
  is_topic_message?: boolean;
  reply_to_message?: { forum_topic_created?: { name?: string } };
};

/** Where to send a message: a chat, optionally inside a forum topic. */
export type SendTarget = {
  chatId: string;
  threadId?: number | null;
};

export type TelegramUpdate = {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  channel_post?: TelegramMessage;
  my_chat_member?: { date: number; chat: TelegramChat };
};

export function getTelegramConfig(): TelegramConfig {
  return {
    botToken: getSetting('telegram_bot_token'),
    chatId: getSetting('telegram_chat_id'),
  };
}

// TELEGRAM_API points the Bot API at a stand-in server (trying the dashboard
// without a real bot). Unset in production.
const TG_API = (process.env.TELEGRAM_API || 'https://api.telegram.org').replace(/\/+$/, '');

type Ok<T> = { ok: true } & T;
/** `status`: the HTTP status, when Telegram answered at all (401 = revoked token). */
type Err = { ok: false; error: string; status?: number };

/**
 * Telegram said no to the token itself: 401 for one that was revoked, 404 for
 * one that never existed. Anything else (network, 5xx, 429) says nothing
 * about the token.
 */
export function isTokenRejected(r: { ok: boolean; status?: number }): boolean {
  return !r.ok && (r.status === 401 || r.status === 404);
}

async function call<T>(token: string, path: string): Promise<Ok<{ result: T }> | Err> {
  try {
    const res = await fetch(`${TG_API}/bot${token}${path}`, {
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json()) as { ok: boolean; result?: T; description?: string };
    if (!data.ok || data.result === undefined) {
      return {
        ok: false,
        error: data.description || `Telegram HTTP ${res.status}`,
        status: res.status,
      };
    }
    return { ok: true, result: data.result };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function getBotInfo(token: string): Promise<Ok<{ bot: BotInfo }> | Err> {
  const r = await call<BotInfo>(token, '/getMe');
  if (!r.ok) return r;
  const { id, username, first_name } = r.result;
  return { ok: true, bot: { id, username, first_name } };
}

export async function getRecentChats(token: string): Promise<Ok<{ chats: ChatInfo[] }> | Err> {
  const r = await call<TelegramUpdate[]>(token, '/getUpdates');
  if (!r.ok) return r;
  const seen = new Map<number, ChatInfo>();
  for (const upd of r.result) {
    const entry = upd.message || upd.edited_message || upd.channel_post || upd.my_chat_member;
    if (!entry) continue;
    const { chat, date } = entry;
    if (typeof chat?.id !== 'number') continue;
    const existing = seen.get(chat.id);
    if (existing && existing.last_message_at && existing.last_message_at >= date) continue;
    seen.set(chat.id, {
      id: chat.id,
      type: chat.type,
      title: chat.title ?? null,
      username: chat.username ?? null,
      first_name: chat.first_name ?? null,
      last_message_at: date,
    });
  }
  const chats = Array.from(seen.values()).sort(
    (a, b) => (b.last_message_at ?? 0) - (a.last_message_at ?? 0)
  );
  return { ok: true, chats };
}

// The example first prompt suggested right after onboarding. Self-contained —
// the agent run it spawns sees only this text — and must stay under the
// 256-char cap of the copy_text button that carries it.
export const ONBOARDING_EXAMPLE_PROMPT =
  "Deploy filebrowser from https://github.com/filebrowser/filebrowser so I can browse this computer's files from my phone, like Windows Explorer / Finder. Set it up and send me the URL when it's ready.";

/**
 * Point the bot's profile at the dashboard: the short description (shown on
 * the profile page) and the full description (shown while the chat is empty)
 * both carry the dashboard URL. Returns true when a reachable URL was known
 * and Telegram accepted the profile-page one — the caller can then truthfully
 * tell the user to look at the bot's profile.
 */
export async function applyBotDescription(): Promise<boolean> {
  const url = getDashboardUrl();
  const { botToken } = getTelegramConfig();
  if (!url || !botToken) return false;
  const call = async (method: string, body: object): Promise<boolean> => {
    try {
      const res = await fetch(`${TG_API}/bot${botToken}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = (await res.json()) as { ok: boolean };
      return data.ok;
    } catch {
      return false;
    }
  };
  const short = `Dashboard: ${url}`;
  const shortOk =
    short.length <= 120 // Telegram's short_description cap
      ? await call('setMyShortDescription', { short_description: short })
      : false;
  await call('setMyDescription', {
    description: `Relay to a coding agent running on this machine. Dashboard (message logs, bookmarks, settings): ${url}`,
  });
  return shortOk;
}

// Onboarding-complete greeting, used by both chat capture and QR pairing.
// Two bubbles: the greeting, then the example prompt as a tap-to-copy code
// block with a copy_text button — the user pastes and sends it themselves, so
// it reaches the agent as an ordinary self-contained message from them.
export async function sendOnboardingDone(): Promise<void> {
  const inProfile = await applyBotDescription();
  const dashboardUrl = getDashboardUrl();
  await sendTelegram(
    [
      "✅ You're all set." +
        (inProfile
          ? " I've also put the dashboard link in my bot profile, so it's always one tap away — that's where you can see message logs, bookmarks, settings, and more:"
          : ''),
      ...(inProfile && dashboardUrl ? ['', dashboardUrl] : []),
      '',
      'What can I help you with?',
      '',
      "For starters: if you'd like a Windows Explorer / Finder-style file browser for this computer, copy the prompt below and send it to me.",
    ].join('\n')
  );
  const promptBubble = `<pre>${ONBOARDING_EXAMPLE_PROMPT}</pre>`;
  const sent = await sendTelegram(promptBubble, {
    replyMarkup: {
      inline_keyboard: [
        [{ text: '📋 Tap to copy', copy_text: { text: ONBOARDING_EXAMPLE_PROMPT } }],
      ],
    },
  });
  // copy_text needs Bot API ≥ 7.11; an older server rejects the whole send.
  // Resend without the button — the <pre> block still copies on tap.
  if (!sent.ok) await sendTelegram(promptBubble);
}

export async function sendTelegram(
  text: string,
  options: { html?: boolean; target?: SendTarget; replyMarkup?: object } = {}
): Promise<{ ok: boolean; error?: string; chatId?: string; messageId?: number }> {
  const { botToken, chatId } = getTelegramConfig();
  const target = options.target ?? (chatId ? { chatId } : null);
  if (!botToken || !target) return { ok: false, error: 'Telegram not configured' };
  const html = options.html ?? true;
  try {
    const res = await fetch(`${TG_API}/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: target.chatId,
        ...(target.threadId ? { message_thread_id: target.threadId } : {}),
        text,
        ...(html ? { parse_mode: 'HTML' } : {}),
        ...(options.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
        disable_web_page_preview: true,
      }),
    });
    if (!res.ok) {
      const body = await res.text();
      return { ok: false, error: `Telegram ${res.status}: ${body}` };
    }
    const data = (await res.json().catch(() => null)) as {
      result?: { message_id?: number };
    } | null;
    return { ok: true, chatId: target.chatId, messageId: data?.result?.message_id };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Delete a message the bot sent earlier. Telegram only allows this within
 * 48 hours of sending; a failure (too old, already deleted) is not an error
 * worth surfacing — callers treat it as best-effort.
 */
export async function deleteTelegramMessage(
  chatId: string,
  messageId: number
): Promise<{ ok: boolean; error?: string }> {
  const { botToken } = getTelegramConfig();
  if (!botToken) return { ok: false, error: 'Telegram not configured' };
  try {
    const res = await fetch(`${TG_API}/bot${botToken}/deleteMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
    });
    if (!res.ok) {
      const body = await res.text();
      return { ok: false, error: `Telegram ${res.status}: ${body}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const MAX_TG_MESSAGE = 4000;

export async function sendTelegramPlain(
  text: string,
  target?: SendTarget
): Promise<{ ok: boolean; error?: string }> {
  if (text.length <= MAX_TG_MESSAGE) return sendTelegram(text, { html: false, target });
  for (let i = 0; i < text.length; i += MAX_TG_MESSAGE) {
    const chunk = text.slice(i, i + MAX_TG_MESSAGE);
    const r = await sendTelegram(chunk, { html: false, target });
    if (!r.ok) return r;
  }
  return { ok: true };
}

// Rich messages (Bot API 10.1+) allow up to 32768 UTF-8 characters; stay
// comfortably under since we measure UTF-16 units and emoji count double.
const MAX_TG_RICH = 30000;

/** Split markdown near `max`, preferring paragraph then line boundaries. */
function splitMarkdown(text: string, max: number): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n\n', max);
    if (cut < max / 2) cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = max;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest) chunks.push(rest);
  return chunks;
}

const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/;
const TABLE_DELIM_RE = /^\s{0,3}\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

function isTableRow(line: string): boolean {
  return /^\s{0,3}\S/.test(line) && line.includes('|');
}

/**
 * Telegram's GFM parser is stricter than GitHub's in one way that bites
 * agent output constantly: a table cannot interrupt a paragraph. GitHub
 * renders `**Heading**\n| a | b |\n|---|---|` as a table; Telegram renders
 * the whole thing as one paragraph of literal pipes. Insert the blank line
 * the parser needs before (and after) every table block, outside code fences.
 */
export function normalizeMarkdownForTelegram(markdown: string): string {
  const lines = markdown.split('\n');
  const out: string[] = [];
  let inFence = false;
  let fence = '';
  let inTable = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(FENCE_RE);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fence = marker[0];
      } else if (marker[0] === fence && marker.length >= fence.length) {
        inFence = false;
      }
    }
    if (inFence) {
      inTable = false;
      out.push(line);
      continue;
    }
    if (!inTable) {
      const next = lines[i + 1];
      const startsTable =
        isTableRow(line) &&
        next !== undefined &&
        TABLE_DELIM_RE.test(next) &&
        next.includes('|');
      if (startsTable) {
        inTable = true;
        const prev = out[out.length - 1];
        if (prev !== undefined && prev.trim() !== '') out.push('');
      }
      out.push(line);
      continue;
    }
    // Inside a table: it ends at the first line that isn't a row.
    if (isTableRow(line)) {
      out.push(line);
      continue;
    }
    inTable = false;
    if (line.trim() !== '') out.push('');
    out.push(line);
  }
  return out.join('\n');
}

/**
 * Send GitHub-Flavored Markdown as a Telegram rich message (Bot API 10.1+).
 * If the API rejects the rich send (older Bot API, pathological markdown),
 * falls back to the plain-text path so delivery never regresses.
 */
export async function sendTelegramRich(
  markdown: string,
  target?: SendTarget
): Promise<{ ok: boolean; error?: string }> {
  const { botToken, chatId } = getTelegramConfig();
  const dest = target ?? (chatId ? { chatId } : null);
  if (!botToken || !dest) return { ok: false, error: 'Telegram not configured' };
  for (const chunk of splitMarkdown(normalizeMarkdownForTelegram(markdown), MAX_TG_RICH)) {
    let rejection: string;
    try {
      const res = await fetch(`${TG_API}/bot${botToken}/sendRichMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: dest.chatId,
          ...(dest.threadId ? { message_thread_id: dest.threadId } : {}),
          rich_message: { markdown: chunk },
        }),
      });
      const data = (await res.json()) as { ok: boolean; description?: string };
      if (data.ok) continue;
      rejection = data.description || `Telegram HTTP ${res.status}`;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    console.warn(`[telegram] sendRichMessage rejected (${rejection}); sending as plain text`);
    const r = await sendTelegramPlain(chunk, dest);
    if (!r.ok) return r;
  }
  return { ok: true };
}

export async function sendChatAction(action: string, target?: SendTarget): Promise<void> {
  const { botToken, chatId } = getTelegramConfig();
  const dest = target ?? (chatId ? { chatId } : null);
  if (!botToken || !dest) return;
  try {
    await fetch(`${TG_API}/bot${botToken}/sendChatAction`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: dest.chatId,
        ...(dest.threadId ? { message_thread_id: dest.threadId } : {}),
        action,
      }),
    });
  } catch {
    // non-critical
  }
}

/**
 * Send a plain message as the bot a given token belongs to — not the stored
 * one. Used to say hello from a bot the relay has just switched to; false
 * when Telegram refuses (the user has not pressed Start on that bot yet).
 */
export async function sendAs(token: string, chatId: string, text: string): Promise<boolean> {
  try {
    const res = await fetch(`${TG_API}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json().catch(() => null)) as { ok?: boolean } | null;
    return data?.ok === true;
  } catch {
    return false;
  }
}

/**
 * Where a bot's update queue ends: the offset that skips everything already
 * waiting in it, or null when it is empty. `offset=-1` asks for the last
 * update only (and drops the ones before it), so this costs one small reply
 * however long the queue is. Takes the token explicitly — it is asked about a
 * bot before the relay switches to it.
 */
export async function getQueueEnd(
  token: string
): Promise<{ ok: true; offset: number | null } | Err> {
  const r = await call<TelegramUpdate[]>(token, '/getUpdates?offset=-1&timeout=0');
  if (!r.ok) return r;
  const last = r.result[r.result.length - 1];
  return { ok: true, offset: last ? last.update_id + 1 : null };
}

/** `signal` cuts a long poll short (the token was replaced under it). */
export async function getUpdatesRaw(
  offset: number,
  timeoutSeconds = 25,
  signal?: AbortSignal
): Promise<{ ok: true; updates: TelegramUpdate[] } | { ok: false; error: string }> {
  const { botToken } = getTelegramConfig();
  if (!botToken) return { ok: false, error: 'Bot token not set' };
  try {
    const deadline = AbortSignal.timeout((timeoutSeconds + 5) * 1000);
    const res = await fetch(
      `${TG_API}/bot${botToken}/getUpdates?offset=${offset}&timeout=${timeoutSeconds}`,
      { signal: signal ? AbortSignal.any([deadline, signal]) : deadline }
    );
    const data = (await res.json()) as {
      ok: boolean;
      result?: TelegramUpdate[];
      description?: string;
    };
    if (!data.ok || !data.result) {
      return { ok: false, error: data.description || `HTTP ${res.status}` };
    }
    return { ok: true, updates: data.result };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function setMyCommands(
  commands: Array<{ command: string; description: string }>
): Promise<{ ok: boolean; error?: string }> {
  const { botToken } = getTelegramConfig();
  if (!botToken) return { ok: false, error: 'Bot token not set' };
  try {
    const res = await fetch(`${TG_API}/bot${botToken}/setMyCommands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commands }),
    });
    const data = (await res.json()) as { ok: boolean; description?: string };
    if (!data.ok) return { ok: false, error: data.description || `HTTP ${res.status}` };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function downloadTelegramFile(
  fileId: string,
  destPath: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const { botToken } = getTelegramConfig();
  if (!botToken) return { ok: false, error: 'Bot token not set' };
  try {
    const metaRes = await fetch(
      `${TG_API}/bot${botToken}/getFile?file_id=${encodeURIComponent(fileId)}`
    );
    const meta = (await metaRes.json()) as {
      ok: boolean;
      result?: { file_path?: string };
      description?: string;
    };
    if (!meta.ok || !meta.result?.file_path) {
      return { ok: false, error: meta.description || `getFile HTTP ${metaRes.status}` };
    }
    const fileRes = await fetch(
      `${TG_API}/file/bot${botToken}/${meta.result.file_path}`
    );
    if (!fileRes.ok) return { ok: false, error: `download HTTP ${fileRes.status}` };
    const buf = await fileRes.arrayBuffer();
    await Bun.write(destPath, buf);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
