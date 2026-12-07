/**
 * Replacing the Telegram bot token after onboarding — the dashboard's
 * "Replace token".
 *
 * Two different things happen under that one button, and telling them apart
 * is the point of this module:
 *
 *  - **Same bot, new token** (the token was revoked in @BotFather). Only the
 *    token changes. The chat link, group links, every conversation and the
 *    position in the bot's update queue stay exactly as they were.
 *  - **A different bot.** The linked chat id is the *user's* id and group ids
 *    belong to the groups, so both stay valid, as do the conversations. What
 *    belongs to the old bot is its update queue: the stored offset is replaced
 *    by the new bot's, placed after everything already waiting there —
 *    messages sent to that bot before it was this relay's must not run as
 *    prompts. This only happens when the caller says so (`allowSwitch`):
 *    pasting another bot's token by mistake must not quietly move the relay.
 *
 * The token is validated with Telegram before anything is written, and it is
 * never returned or logged — callers get a hint (last 4 characters) only.
 *
 * No imports from db.ts / telegram.ts: everything it touches comes in through
 * `deps`, so the tests run it against a plain Map and a fake Telegram.
 */

export type BotInfo = { id: number; username: string; first_name: string };

/**
 * The bot's user id, read from the token itself: a bot token is
 * `<bot id>:<secret>`. This works without a network call — and for a token
 * Telegram no longer accepts, which is exactly the token we hold after a
 * revoke.
 */
export function botIdFromToken(token: string): string | null {
  const m = token.trim().match(/^(\d{3,20}):[A-Za-z0-9_-]+$/);
  return m ? m[1] : null;
}

/** What the dashboard may show of a token: enough to tell two apart, no more. */
export function tokenHint(token: string): string {
  const t = token.trim();
  return t.length >= 24 ? `••••${t.slice(-4)}` : '••••';
}

/**
 * Strip what people paste along with a token: quotes, and the `bot` prefix
 * it carries inside an API URL (`…/bot123456:ABC…/getMe`).
 */
export function cleanToken(raw: string): string {
  return raw
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/^bot(?=\d+:)/i, '')
    .trim();
}

export type TokenLookup =
  | { ok: true; bot: BotInfo }
  /** `rejected`: Telegram answered and said no — as opposed to not answering. */
  | { ok: false; error: string; rejected: boolean };

export type ReplaceDeps = {
  get(key: string): string | null;
  set(key: string, value: string): void;
  del(key: string): void;
  /** Ask Telegram who a token belongs to. */
  lookup(token: string): Promise<TokenLookup>;
  /**
   * Where to start reading a bot's update queue so that everything already
   * waiting in it is skipped: the update offset to store, or null when the
   * queue is empty. Fails when the queue cannot be read (another program is
   * polling the bot, a webhook is set).
   */
  queueEnd(token: string): Promise<{ ok: true; offset: number | null } | { ok: false; error: string }>;
  /**
   * Say hello from the new bot in the linked chat. False when Telegram
   * refuses — a bot cannot write to a user who has not pressed Start.
   */
  greet(token: string, chatId: string): Promise<boolean>;
};

export type ReplaceResult =
  | { ok: false; status: 400 | 502; error: string }
  /** A valid token of another bot, and the caller did not allow a switch. Nothing was written. */
  | {
      ok: true;
      applied: false;
      reason: 'different_bot';
      current: { id: string | null; username: string | null };
      bot: BotInfo;
    }
  | {
      ok: true;
      applied: true;
      /** The token pasted is the one already stored. */
      unchanged: boolean;
      /** The relay now runs as a different bot than before. */
      switched: boolean;
      /**
       * After a switch: whether the new bot could write to the linked chat.
       * False means the user still has to press Start on it. Null otherwise.
       */
      chat_reachable: boolean | null;
      bot: BotInfo;
    };

export const TOKEN_KEY = 'telegram_bot_token';
export const USERNAME_KEY = 'telegram_bot_username';
export const OFFSET_KEY = 'telegram_update_offset';
export const CHAT_KEY = 'telegram_chat_id';

export async function replaceBotToken(
  raw: string,
  opts: { allowSwitch: boolean },
  deps: ReplaceDeps
): Promise<ReplaceResult> {
  const token = cleanToken(raw);
  if (!token) return { ok: false, status: 400, error: 'Paste the bot token first.' };
  if (/\s/.test(token)) {
    return { ok: false, status: 400, error: 'That is not a bot token — a token has no spaces or line breaks.' };
  }

  const look = await deps.lookup(token);
  if (!look.ok) {
    return look.rejected
      ? {
          ok: false,
          status: 400,
          error:
            'Telegram rejected this token. Copy it again from @BotFather (/mybots → your bot → API Token) — nothing was changed.',
        }
      : {
          ok: false,
          status: 502,
          error: `Could not reach Telegram to check the token (${look.error}) — nothing was changed. Try again.`,
        };
  }

  const current = deps.get(TOKEN_KEY);
  const currentId = current ? botIdFromToken(current) : null;
  const same = currentId !== null && currentId === String(look.bot.id);

  if (!same && !opts.allowSwitch) {
    return {
      ok: true,
      applied: false,
      reason: 'different_bot',
      current: { id: currentId, username: deps.get(USERNAME_KEY) },
      bot: look.bot,
    };
  }

  if (same) {
    deps.set(TOKEN_KEY, token);
    deps.set(USERNAME_KEY, look.bot.username);
    return {
      ok: true,
      applied: true,
      unchanged: token === current,
      switched: false,
      chat_reachable: null,
      bot: look.bot,
    };
  }

  // A different bot. Read its queue before writing anything: if that fails,
  // the relay stays on the bot it has.
  const end = await deps.queueEnd(token);
  if (!end.ok) {
    return {
      ok: false,
      status: 502,
      error:
        `Could not read @${look.bot.username}'s incoming messages (${end.error}) — nothing was changed. ` +
        'If another program is running this bot, stop it first.',
    };
  }

  // No await between these writes: the listener must never see the new token
  // next to the old bot's offset.
  deps.set(TOKEN_KEY, token);
  deps.set(USERNAME_KEY, look.bot.username);
  if (end.offset === null) deps.del(OFFSET_KEY);
  else deps.set(OFFSET_KEY, String(end.offset));

  const chatId = deps.get(CHAT_KEY);
  const reachable = chatId ? await deps.greet(token, chatId) : false;

  return {
    ok: true,
    applied: true,
    unchanged: false,
    switched: true,
    chat_reachable: reachable,
    bot: look.bot,
  };
}
