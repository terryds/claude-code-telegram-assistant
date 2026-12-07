// Replacing the bot token from the dashboard: what is kept, what is replaced,
// and that nothing is written unless Telegram vouched for the token.

import { describe, expect, test } from 'bun:test';
import {
  botIdFromToken,
  cleanToken,
  replaceBotToken,
  tokenHint,
  type ReplaceDeps,
  type TokenLookup,
} from './telegram-token.ts';

const OLD_BOT = 7111111111;
const NEW_BOT = 7222222222;
const OWNER = '999999999';

/** A token shaped like Telegram's: <bot id>:<35 characters> — fake. */
const tokenFor = (botId: number, secret: string) => `${botId}:${secret.padEnd(35, 'x')}`;

const STORED = tokenFor(OLD_BOT, 'AAstored-secret_aaaa');
const ROTATED = tokenFor(OLD_BOT, 'AArotated-secret_bbbb');
const OTHER = tokenFor(NEW_BOT, 'AAother-bot-secret_cccc');

const oldBot = { id: OLD_BOT, username: 'old_bot', first_name: 'Old' };
const newBot = { id: NEW_BOT, username: 'new_bot', first_name: 'New' };

function setup(overrides: Partial<Record<string, string>> = {}) {
  const store = new Map<string, string>(
    Object.entries({
      telegram_bot_token: STORED,
      telegram_bot_username: 'old_bot',
      telegram_chat_id: OWNER,
      telegram_update_offset: '5000',
      claude_session_id: 'session-private',
      'claude_session_id:group:-100123:42': 'session-topic',
      relay_enabled: '1',
      ...overrides,
    }).filter((e): e is [string, string] => e[1] !== undefined)
  );
  /** What Telegram says about each token. Anything else is rejected. */
  const telegram = new Map<string, TokenLookup>([
    [ROTATED, { ok: true, bot: oldBot }],
    [STORED, { ok: true, bot: oldBot }],
    [OTHER, { ok: true, bot: newBot }],
  ]);
  const greeted: Array<{ token: string; chatId: string }> = [];
  const queueReads: string[] = [];
  let queue: Awaited<ReturnType<ReplaceDeps['queueEnd']>> = { ok: true, offset: 81 };
  let started = true;
  const deps: ReplaceDeps = {
    get: (k) => store.get(k) ?? null,
    set: (k, v) => void store.set(k, v),
    del: (k) => void store.delete(k),
    lookup: async (t) => telegram.get(t) ?? { ok: false, error: 'Unauthorized', rejected: true },
    queueEnd: async (t) => {
      queueReads.push(t);
      return queue;
    },
    greet: async (token, chatId) => {
      greeted.push({ token, chatId });
      return started;
    },
  };
  return {
    store,
    telegram,
    greeted,
    queueReads,
    deps,
    snapshot: () => Object.fromEntries(store),
    queueIs: (q: typeof queue) => void (queue = q),
    userHasNotPressedStart: () => void (started = false),
  };
}

describe('botIdFromToken', () => {
  test('reads the bot id out of the token', () => {
    expect(botIdFromToken(STORED)).toBe(String(OLD_BOT));
    expect(botIdFromToken(`  ${OTHER}\n`)).toBe(String(NEW_BOT));
  });

  test('is null for anything that is not a bot token', () => {
    expect(botIdFromToken('')).toBeNull();
    expect(botIdFromToken('hello world')).toBeNull();
    expect(botIdFromToken('abc:def')).toBeNull();
    expect(botIdFromToken('12345')).toBeNull();
  });
});

test('tokenHint shows the last four characters and never a short token', () => {
  expect(tokenHint(STORED)).toBe(`••••${STORED.slice(-4)}`);
  expect(tokenHint('abcd')).toBe('••••');
});

test('cleanToken strips what gets pasted along', () => {
  expect(cleanToken(`  "${STORED}"\n`)).toBe(STORED);
  expect(cleanToken(`bot${STORED}`)).toBe(STORED); // copied out of an API URL
  expect(cleanToken('botany')).toBe('botany'); // only a prefix in front of an id
});

describe('same bot, new token (revoked in @BotFather)', () => {
  test('only the token changes', async () => {
    const t = setup();
    const before = t.snapshot();
    const r = await replaceBotToken(ROTATED, { allowSwitch: false }, t.deps);

    expect(r).toEqual({
      ok: true,
      applied: true,
      unchanged: false,
      switched: false,
      chat_reachable: null,
      bot: oldBot,
    });
    expect(t.snapshot()).toEqual({ ...before, telegram_bot_token: ROTATED });
    // Its own update queue: the offset stays, and nobody is greeted.
    expect(t.queueReads).toEqual([]);
    expect(t.greeted).toEqual([]);
  });

  test('works when the stored token is already dead — its bot id comes from the token itself', async () => {
    const t = setup({ telegram_bot_username: undefined });
    t.telegram.delete(STORED); // Telegram no longer knows the old token
    const r = await replaceBotToken(ROTATED, { allowSwitch: false }, t.deps);

    expect(r).toMatchObject({ applied: true, switched: false });
    expect(t.store.get('telegram_bot_token')).toBe(ROTATED);
    expect(t.store.get('telegram_bot_username')).toBe('old_bot');
    expect(t.store.get('telegram_update_offset')).toBe('5000');
  });

  test('pasting the token already stored is reported as unchanged', async () => {
    const t = setup();
    const before = t.snapshot();
    const r = await replaceBotToken(`"${STORED}"`, { allowSwitch: false }, t.deps);

    expect(r).toMatchObject({ applied: true, unchanged: true, switched: false });
    expect(t.snapshot()).toEqual(before);
  });

  test('allowing a switch changes nothing about a same-bot replacement', async () => {
    const t = setup();
    const r = await replaceBotToken(ROTATED, { allowSwitch: true }, t.deps);

    expect(r).toMatchObject({ applied: true, switched: false });
    expect(t.store.get('telegram_update_offset')).toBe('5000');
    expect(t.greeted).toEqual([]);
  });
});

describe('a different bot', () => {
  test('is held back until the switch is confirmed — nothing is written', async () => {
    const t = setup();
    const before = t.snapshot();
    const r = await replaceBotToken(OTHER, { allowSwitch: false }, t.deps);

    expect(r).toEqual({
      ok: true,
      applied: false,
      reason: 'different_bot',
      current: { id: String(OLD_BOT), username: 'old_bot' },
      bot: newBot,
    });
    expect(t.snapshot()).toEqual(before);
    // Not even its queue is touched: reading it drops what was waiting there.
    expect(t.queueReads).toEqual([]);
    expect(t.greeted).toEqual([]);
  });

  test('once confirmed: token and queue position move, chat link and conversations stay', async () => {
    const t = setup();
    const before = t.snapshot();
    const r = await replaceBotToken(OTHER, { allowSwitch: true }, t.deps);

    expect(r).toEqual({
      ok: true,
      applied: true,
      unchanged: false,
      switched: true,
      chat_reachable: true,
      bot: newBot,
    });
    expect(t.snapshot()).toEqual({
      ...before,
      telegram_bot_token: OTHER,
      telegram_bot_username: 'new_bot',
      // The new bot's queue, after everything that was already waiting in it.
      telegram_update_offset: '81',
    });
    expect(t.queueReads).toEqual([OTHER]);
    expect(t.greeted).toEqual([{ token: OTHER, chatId: OWNER }]);
  });

  test('an empty queue clears the old bot\'s offset', async () => {
    const t = setup();
    t.queueIs({ ok: true, offset: null });
    await replaceBotToken(OTHER, { allowSwitch: true }, t.deps);

    expect(t.store.has('telegram_update_offset')).toBe(false);
  });

  test('a queue that cannot be read stops the switch — nothing is written', async () => {
    const t = setup();
    t.queueIs({ ok: false, error: 'Conflict: terminated by other getUpdates request' });
    const before = t.snapshot();
    const r = await replaceBotToken(OTHER, { allowSwitch: true }, t.deps);

    expect(r).toMatchObject({ ok: false, status: 502 });
    expect((r as { error: string }).error).toContain('Conflict');
    expect((r as { error: string }).error).toContain('nothing was changed');
    expect(t.snapshot()).toEqual(before);
    expect(t.greeted).toEqual([]);
  });

  test('reports when the new bot cannot write to the chat yet (Start not pressed)', async () => {
    const t = setup();
    t.userHasNotPressedStart();
    const r = await replaceBotToken(OTHER, { allowSwitch: true }, t.deps);

    // The switch still happened; the dashboard tells the user to press Start.
    expect(r).toMatchObject({ applied: true, switched: true, chat_reachable: false });
    expect(t.store.get('telegram_bot_token')).toBe(OTHER);
    expect(t.store.get('telegram_chat_id')).toBe(OWNER);
  });

  test('a stored token that does not parse counts as a different bot', async () => {
    const t = setup({ telegram_bot_token: 'garbage' });
    const r = await replaceBotToken(ROTATED, { allowSwitch: false }, t.deps);

    expect(r).toMatchObject({ applied: false, reason: 'different_bot', current: { id: null } });
    expect(t.store.get('telegram_bot_token')).toBe('garbage');
  });
});

describe('a token that is not accepted', () => {
  test('rejected by Telegram: nothing is written', async () => {
    const t = setup();
    const before = t.snapshot();
    const r = await replaceBotToken(tokenFor(OLD_BOT, 'never-issued'), { allowSwitch: true }, t.deps);

    expect(r).toMatchObject({ ok: false, status: 400 });
    expect((r as { error: string }).error).toContain('Telegram rejected this token');
    expect(t.snapshot()).toEqual(before);
  });

  test('Telegram unreachable: nothing is written, and the error says so', async () => {
    const t = setup();
    t.deps.lookup = async () => ({ ok: false, error: 'fetch failed', rejected: false });
    const before = t.snapshot();
    const r = await replaceBotToken(ROTATED, { allowSwitch: false }, t.deps);

    expect(r).toMatchObject({ ok: false, status: 502 });
    expect((r as { error: string }).error).toContain('Could not reach Telegram');
    expect(t.snapshot()).toEqual(before);
  });

  test('empty input and text that is not a token are refused before asking Telegram', async () => {
    const t = setup();
    let asked = 0;
    t.deps.lookup = async () => {
      asked++;
      return { ok: false, error: 'x', rejected: true };
    };

    expect(await replaceBotToken('   ', { allowSwitch: false }, t.deps)).toMatchObject({ ok: false, status: 400 });
    expect(await replaceBotToken('my token is\n123', { allowSwitch: false }, t.deps)).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(asked).toBe(0);
  });
});

test('no result ever contains a token', async () => {
  const t = setup();
  const results = [
    await replaceBotToken(ROTATED, { allowSwitch: false }, t.deps),
    await replaceBotToken(OTHER, { allowSwitch: false }, t.deps),
    await replaceBotToken(OTHER, { allowSwitch: true }, t.deps),
    await replaceBotToken(tokenFor(NEW_BOT, 'never-issued'), { allowSwitch: true }, t.deps),
  ];
  const out = JSON.stringify(results);
  for (const secret of [STORED, ROTATED, OTHER, 'never-issued']) {
    expect(out).not.toContain(secret.split(':')[1] ?? secret);
  }
});
