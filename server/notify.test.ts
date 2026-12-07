// End-to-end tests for bin/notify's attachment sends: the real script, run
// against a fake Bot API and a throwaway settings DB.
//
// The fake parses each upload the way a server does (a multipart form),
// because the bugs here are on the wire: `curl -F` cuts a value at `;` and
// reads a leading `@` as a file to upload.
//
// Only attachment sends with a short caption are tested: those go straight
// to the Bot API (TELEGRAM_API). A text-only send first tries the relay on
// this machine's usual ports, and a test must never reach a real relay.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const NOTIFY = resolve(import.meta.dir, '../bin/notify');
const CHAT = '999000111';

type Sent = { method: string; fields: Record<string, string>; file: { name: string; text: string } | null };

let root: string;
let server: ReturnType<typeof Bun.serve>;
let sent: Sent[];
/** When set, the fake refuses every send with this description. */
let refuse: string | null;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'notify-test-')));
  mkdirSync(join(root, 'data'));
  sent = [];
  refuse = null;

  const db = new Database(join(root, 'data', 'app.db'));
  db.run('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.run(`CREATE TABLE message_log (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL,
    direction TEXT NOT NULL, text TEXT NOT NULL, session_id TEXT, ok INTEGER NOT NULL DEFAULT 1, error TEXT)`);
  db.run("INSERT INTO settings VALUES ('telegram_bot_token', '1234:test-token'), ('telegram_chat_id', ?)", [CHAT]);
  db.close();

  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const m = new URL(req.url).pathname.match(/^\/bot1234:test-token\/(\w+)$/);
      if (!m) return Response.json({ ok: false, error_code: 404, description: 'Not Found' }, { status: 404 });
      if (refuse) return Response.json({ ok: false, error_code: 400, description: refuse }, { status: 400 });
      const form = await req.formData();
      const fields: Record<string, string> = {};
      let file: Sent['file'] = null;
      for (const [key, value] of form) {
        if (typeof value === 'string') fields[key] = value;
        else file = { name: value.name, text: await value.text() };
      }
      sent.push({ method: m[1], fields, file });
      return Response.json({ ok: true, result: { message_id: sent.length } });
    },
  });
});

afterEach(() => {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

// Not spawnSync: that would block this process, and the fake API the script
// talks to runs in it.
async function notify(...args: string[]) {
  const p = Bun.spawn([NOTIFY, ...args], {
    env: {
      ...(process.env as Record<string, string>),
      RELAY_DB: join(root, 'data', 'app.db'),
      TELEGRAM_API: `http://127.0.0.1:${server.port}`,
    },
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'pipe',
  });
  const err = await new Response(p.stderr).text();
  return { code: await p.exited, err };
}

function file(name: string, body = 'file body'): string {
  const path = join(root, name);
  writeFileSync(path, body);
  return path;
}

const logged = () => {
  const db = new Database(join(root, 'data', 'app.db'), { readonly: true });
  const rows = db.query('SELECT text FROM message_log ORDER BY id').all() as Array<{ text: string }>;
  db.close();
  return rows.map((r) => r.text);
};

test('a caption and a file name full of curl syntax arrive character for character', async () => {
  const caption = `Episode 12 is rendered; 2:31 long, "final" cut — type=x <ok> $HOME \`id\``;
  const path = file('final cut; v2, "director\'s".txt', 'rendered');
  const r = await notify('--file', path, caption);

  expect(r).toEqual({ code: 0, err: '' });
  expect(sent).toHaveLength(1);
  expect(sent[0].method).toBe('sendDocument');
  expect(sent[0].fields).toEqual({ chat_id: CHAT, caption });
  expect(sent[0].file?.text).toBe('rendered');
});

test('a caption that starts with @ or < is text, not a file to read', async () => {
  expect((await notify('--file', file('a.txt'), '@terry look at this')).code).toBe(0);
  expect((await notify('--file', file('b.txt'), '</etc/hostname')).code).toBe(0);
  expect(sent.map((s) => s.fields.caption)).toEqual(['@terry look at this', '</etc/hostname']);
});

test('a URL with ; and , in it is passed on whole', async () => {
  const url = 'https://example.com/img;v=2.png?size=10,20;type=image/gif';
  const r = await notify('--photo', url, 'chart');

  expect(r.code).toBe(0);
  expect(sent).toHaveLength(1);
  expect(sent[0].method).toBe('sendPhoto');
  expect(sent[0].fields).toEqual({ chat_id: CHAT, photo: url, caption: 'chart' });
  expect(sent[0].file).toBeNull();
});

test('--chat @channelname is a chat, not a file to upload', async () => {
  const r = await notify('--chat', '@my_channel', '--thread', '42', '--file', file('report.txt'));

  expect(r).toEqual({ code: 0, err: '' });
  expect(sent[0].fields).toEqual({ chat_id: '@my_channel', message_thread_id: '42' });
  expect(sent[0].file).toEqual({ name: 'report.txt', text: 'file body' });
});

test("a caption with ' in it is recorded for the dashboard and the agent", async () => {
  const r = await notify('--file', file('notes.txt'), "it's done; here's the file");

  expect(r.code).toBe(0);
  // The bookkeeping is best-effort and silent: broken SQL quoting showed up
  // as nothing but a missing row.
  expect(logged()).toHaveLength(1);
  expect(logged()[0]).toEndWith("it's done; here's the file");
});

test('a send Telegram refuses exits 1 and says why', async () => {
  refuse = 'Bad Request: file must be non-empty';
  const r = await notify('--file', file('empty.txt', ''), 'caption');

  expect(r.code).toBe(1);
  expect(r.err).toContain('file must be non-empty');
  expect(sent).toHaveLength(0);
  expect(logged()).toEqual([]);
});

test('a missing file is refused before anything is sent', async () => {
  const r = await notify('--file', file('ok.txt'), '--file', join(root, 'nope.txt'), 'two files');

  expect(r.code).toBe(1);
  expect(r.err).toContain('no such file');
  expect(sent).toHaveLength(0);
});
