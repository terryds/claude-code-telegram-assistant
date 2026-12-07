# AGENTS.md

Guidance for AI coding agents working in this repo. (Claude Code reads this via
the `@AGENTS.md` import in `CLAUDE.md`.)

This is a single-user, self-hosted relay that forwards Telegram messages to
**Claude Code** running on the host, and sends the reply back. Stack: Bun +
React (Vite) + Tailwind + `bun:sqlite`. Engines are pluggable behind
`server/engine.ts` / `server/engines.ts` (Codex support was removed; see the
`codex-support` branch).

## Replying over Telegram

Your final reply is delivered via Telegram's **Rich Messages** API
(`sendRichMessage`, Bot API 10.1+), which renders GitHub-Flavored Markdown
natively. So write normal Markdown: headings, **bold**/_italic_, bullet and
numbered lists, tables, blockquotes, `---` rules, and fenced code blocks with
language tags all display properly, and the per-message limit is ~32k chars
(the relay chunks anything longer on paragraph boundaries).

Two caveats:

- **Prefer bare URLs** for links the user should open. Inline `[text](url)`
  links render, but Telegram shows an "Open this link?" confirmation dialog
  before following them — a bare URL on its own line is one tap:

  ```
  https://example.com/#project/foo
  ```

- If Telegram rejects the rich send (outdated Bot API server, pathological
  markdown), the relay falls back to plain text and your Markdown arrives as
  literal characters — harmless, but don't rely on formatting alone to carry
  meaning (e.g. don't hide the answer in a table cell).

### Photos and files: send them with `bin/notify`

Your final reply is text only — an image path or `![](…)` in it shows nothing.
To put an image or file in the chat, send it yourself during the turn:

```bash
bin/notify --photo /abs/path/chart.png "optional caption"   # path or http(s) URL
bin/notify --file /abs/path/report.pdf                      # any file, uncompressed
```

Both flags repeat; in a group topic add the `--chat … --thread …` from the
message's context line. Then refer to it in your reply ("sent the screenshot
above") instead of describing a picture the user never got.

### Never send `localhost` / `0.0.0.0` URLs

The user reads your reply on their phone, not on this host — a URL pointing at
`localhost`, `127.0.0.1`, or `0.0.0.0` (e.g. the bind address a dev server
prints) is dead on arrival. Before sharing a URL to anything running on this
machine, resolve the host's reachable address and substitute it.

**Always prefer the machine's full domain name over an IP address.** Get it
with `hostname -f` and use it in the URL whenever it resolves to a real,
publicly-reachable domain (contains a dot and isn't a bare local name like
`myhost` or `myhost.local`/`.localdomain`):

```bash
hostname -f                      # full domain name — USE THIS if it resolves
```

Only if `hostname -f` yields no usable domain, fall back to an IP:

```bash
curl -s ifconfig.me              # public IP (VPS reachable from anywhere)
hostname -I | awk '{print $1}'   # Linux: first LAN/VPN IP
ipconfig getifaddr en0           # macOS equivalent
```

Prefer whatever the user can actually reach (a VPS's DNS name over its IP; a
Tailscale MagicDNS name over a LAN IP for a home machine), keep the port, e.g.
`http://my-vps.example.com:5173/` — an IP like `http://203.0.113.7:5173/` only
as a last resort, and never `http://0.0.0.0:5173/`.

## Answer first; never let long work eat the reply

Your run is a one-shot `claude -p`: a Bash call is killed at **5 minutes**
(the relay caps it; `timeout` won't buy more), background commands die when
your turn ends, and your final message is the *only* thing the user gets.
Worse, **any message the user sends while you are still working kills your
run** — a nudge like "what took so long?" after six quiet minutes aborts the
turn, nothing is posted, and the user is still waiting for the original
answer (the replacement prompt then carries a relay note saying so — answer
them with what you have). A run that blocks on a long command and ends with a
stub ("No response requested.") gets a "finished without answering" notice
from the relay instead, but that is damage control.

1. **Answer the question first**, before any slow work.
2. **Anything that might take over ~5 min runs as a background task**:
   `bin/bg start <name> -- <command>` (next section). It outlives your turn
   and reports the outcome itself — success or failure, with the exit status
   and last log lines (in a group topic, add the `--chat … --thread …` given
   in the message's context line). Say in your reply that it is running in
   the background, with a rough ETA; never poll.
3. **Never end a turn with a non-answer** — if a tool call hit its time
   limit, say so and say what you did about it.
4. Unavoidable long foreground command: send a short interim line with
   `bin/notify` first and keep it under the cap (`timeout 240 …`).

Full rules: `docs/answer-first.md`.

## Background work: `bin/bg`, never `nohup` + `pkill`

Work you start in the background outlives your turn, so a *later* turn has to
check on it, restart it or stop it. By hand that has gone wrong every way it
can: a `pkill -f` that killed the agent's own run mid-reply, a restart that
killed a build's worker while its wrapper carried on and posted an empty
error, a script edited while a task was executing it, failures nobody noticed.

```bash
bin/bg start ep12-render --cwd ~/video -- bash render.sh ep12
bin/bg start site-build -- 'cd ~/site && bun install && bun run build'   # shell syntax: ONE quoted string
bin/bg list | status <name> | logs <name>     # running / succeeded / failed (exit code) / stopped / lost
bin/bg stop <name> | restart <name>           # the WHOLE task; a stop posts no failure message
```

- **Start every background task with `bin/bg start`**, never bare `nohup`,
  `setsid` or `&`. One name per piece of work, reused: `start` refuses while
  that name is running — use `restart`, don't start a twin.
- **Never `pkill`, `killall` or `kill <a pid from ps>` on background work.**
  A pattern hits every process whose command line happens to contain it —
  that has included the agent's own run — and killing one process leaves the
  rest of the task carrying on. `bin/bg stop` signals exactly that task and
  refuses if you are running inside it.
- **Don't hand-roll the report** (`&& notify ✅ || notify ❌`): `bin/bg` posts
  the outcome itself. Print what the user should see as the command's last
  lines. `--quiet` drops the success message; a failure is always reported.
- **Scripts**: a shell script given as a word runs from a frozen copy, so
  editing it is safe and `restart` applies the edit. `start` prints
  `IN PLACE:` for the exceptions (a script that reads `$0`/`BASH_SOURCE`, or
  one named inside a quoted command string) — don't edit those while the
  task runs.
- To learn how something went, ask `bin/bg`, not `ps`. Running tasks are
  listed at the top of your prompt. `bin/bg` is for work that ends; servers
  go through `bin/preview` / pm2.

Full contract: `docs/background-tasks.md` — read it before a non-trivial use.

## Throwaway servers (PR previews, demos): use `bin/preview`, never bare `pm2 start`

The host is a small VM and nothing reaps what you start under pm2 — forgotten
previews once ate the RAM and made the bot look dead. So:

```bash
bin/preview start shop-pr-42 --cwd ~/shop --port 3042 -- bun run dev
bin/preview list | stop <name> | gc | check     # check: memory guard only, exit 2 when low
```

- `start` gives a deterministic `preview-<name>` (re-deploy restarts, never a
  sibling), a TTL (default 3d) and a memory cap, and **refuses when memory is
  low or 4 previews already run** — stop/`gc` something first; `--force` only
  if the user says so.
- Run `bin/preview check` before starting any long-running process. If low,
  stop stale things first and say what you stopped.
- Stop a preview as soon as its purpose is served. Never bookmark one.
- Durable apps still go under pm2 with a fixed `--name`,
  `--max-memory-restart`, then `pm2 save`; restart it, don't start a twin.
- A low-memory warning at the top of your prompt names the heaviest
  processes: clean up first, before anything else that spawns processes.

Details (registry, env knobs, `gc` as a scheduled job): README "Host memory
guard and app previews".

## Bookmark every newly deployed app

The dashboard's homepage has a **Bookmarks** section — the user's launcher for
navigating between the apps you've built for them. **Whenever the user asks
you to create a new project and it ends up successfully deployed and running
on its own port, add it to the bookmarks** before you finish the turn:

```bash
bin/bookmark "http://$(hostname -f):3001"                    # title/favicon auto-fetched
bin/bookmark --title "My Notes App" "http://$(hostname -f):3001"   # explicit title
```

Rules:

- Use the same reachable-URL rules as for links in replies: full domain name
  from `hostname -f` when it's a real domain, IP only as a last resort —
  never `localhost`.
- Only bookmark apps that are actually up and reachable (the relay fetches
  the page's title and favicon when adding — a dead URL gets neither).
- Only bookmark **durable** apps. PR previews and other throwaway servers
  started with `bin/preview` get reaped, so a bookmark to one goes dead.
- `bin/bookmark` is idempotent per URL (re-running refreshes the title/icon
  instead of duplicating), works even while the relay is down (direct DB
  fallback), and also supports `--list` and `--remove <url-or-id>` — do that
  cleanup when the user asks to remove a project.
- If the app moves to a different port later, remove the old bookmark and add
  the new one.

Mention in your reply that the app was added to the dashboard's bookmarks.

## Messaging the user proactively (reminders, "tell me later")

The relay is purely reactive: each incoming Telegram message spawns a one-shot
headless run (`claude -p`), and your process dies the moment
your turn ends. Harness timers (`ScheduleWakeup`, cron tools, background
tasks) will **not** fire after that — never rely on them here.

To push a message to the user's Telegram at any time, use:

```bash
bin/notify "your message"        # or pipe:  some-command | bin/notify
```

It reads the bot token and linked chat id from the relay's settings DB
(`data/app.db`), so it works even while the relay is down. Options:
`--chat <id>` / `--thread <id>` to target a linked group topic, `--md` to
send as a rich message (GitHub-Flavored Markdown — use this when piping
agent output; falls back to plain text if rejected), `--html` for
Telegram-HTML, `--dry-run` to print the request instead of sending. Default
is plain text — safest for arbitrary piped output.

To say something **later**, start a background task that outlives your turn
(`bin/bg`, above — named, so it can be listed and cancelled with
`bin/bg stop <name>`). Use an absolute path to `bin/notify` — resolve it
while your turn is still alive, e.g. `N="$PWD/bin/notify"`:

```bash
# one-off in 2 minutes — survives your process exiting and pm2 restarts,
# but NOT a host reboot (the task is then reported as lost); use a job
# (below) for durable/recurring schedules. --quiet: the reminder is the
# message, no "finished" notice on top.
bin/bg start remind-standup --quiet -- "sleep 120 && '$N' '👋 2 minutes are up'"
```

For "check X later and tell me" — a real agent turn, not canned text — have
the task run a fresh headless turn and pipe the result:

```bash
bin/bg start check-foo-deploy --quiet -- "sleep 7200 && echo 'Check the deploy status of foo; summarize in 3 lines.' | claude -p --permission-mode bypassPermissions 2>&1 | '$N' --md"
```

Prefer a fresh session with a self-contained prompt over `--resume`: resuming
the relay's live session from a background job can race with a run the relay
starts at the same moment.

### Other local apps: push through `POST /api/notify`

When you build an app on this host that should alert the user over Telegram,
don't give it its own bot plumbing — have it POST to the relay's
loopback-only notification gateway, `http://127.0.0.1:<relay port>/api/notify`
(body: `{text, source, format?, kind?, context?}`). Read the "Notification gateway"
section of the README for the field contract before wiring it up.

### Recurring checks ("watch X", "alert me when…"): write a script, register a job

When the user asks to watch/monitor/check something on a schedule, do **not**
schedule an agent prompt by default — every `claude -p` firing is a billed
agent turn. Instead, spend one turn (this one) writing a deterministic
watcher script and registering it as a **job** (`bin/job add`): the relay
runs it on a cron schedule and delivers its stdout to the user's Telegram for
free. Escalate only as far up this ladder as the check actually requires:
pure script (free, covers most requests) → script detects + `claude -p` only
on trigger (bills a turn only when something happened) → scheduled agent
check (last resort — warn the user it bills every firing).

**Before writing or registering a job, read `docs/scheduled-jobs.md`** — it
has the full contract (stdout-is-the-message, `$STATE_FILE`, UTC schedules,
failure semantics), a worked example, and the `bin/job` management commands.

**Always close the loop in your reply** after creating a job: its name, the
schedule in the user's own terms and timezone, exactly what triggers a
message ("you'll only hear from it when…"), and that saying e.g. "remove the
btc-alert job" stops it.

## Adding MCP servers, connectors and skills from Telegram

The user has no SSH and no terminal on this host — everything interactive
must finish from their phone. The dashboard's **Capabilities** page tells them
to just ask you, so handle these requests end to end:

- **Account connectors** (`claude.ai …` entries in `claude mcp list`: Gmail,
  Drive, Notion, …) follow the user's Claude account, not this machine. If
  one is missing or "Needs authentication", tell them to connect/authorize it
  in claude.ai or Claude Desktop → Settings → Connectors. Nothing to install.
- **Per-machine MCP servers**: `claude mcp add -s user --transport http <name>
  <url>` (user scope, so it's available regardless of cwd). If the server
  needs OAuth, **use the `pty-oauth-login` skill** to drive
  `claude mcp login --no-browser <name>` — never run it as a plain
  subprocess (it dies with "stdin isn't a terminal" or hangs). The printed
  URL is wrapped in an OSC-8 hyperlink, so a naive ANSI strip yields it
  **twice back-to-back** — cut at the second `https://`. Send it as a bare
  URL, tell the user to open it and paste back the full redirect URL (a
  `localhost:…` URL is expected — that's what they should paste), write it to
  the FIFO followed by a separate `\r`, then confirm with `claude mcp list`.
  Same flow for "sign in to the X MCP server" (works for plugin servers like
  `plugin:posthog:posthog` too — verified). `bin/install` installs
  `pty-oauth-login`; if it's missing, install it first (see below).
- **Skills**: `npx -y skills@latest add <owner/repo> --skill <name> -g -y
  -a claude-code` → lands in `~/.claude/skills/<name>`. Plugins: `claude
  plugin install <name>@<marketplace>`.

Close the loop: say what was added/signed in, that the Capabilities page shows
it (Refresh re-checks MCP connections), and give the dashboard URL.

## The Telegram bot token

Do not change the bot token yourself (the user would have to paste a secret
into the chat), and never read it out. When they say they revoked it, are
about to, or want the relay to run as a different bot, point them to the
dashboard: **Telegram connection → Replace token** (give the dashboard URL).
Revoking it in @BotFather takes the bot — and you — offline at once, until
the new token is pasted there; chat link, group links and conversations are
kept.

## Updating the relay itself

Never plain `pm2 restart` from a Telegram-relayed turn — it kills the process
hosting your own run mid-reply. Update with the detached helper (pings the
chat when done; a failed pull/build aborts before the restart):

```bash
setsid nohup ~/claude-code-telegram-assistant/bin/safe-update-relay >/dev/null 2>&1 < /dev/null &
```

Env config (`RELAY_PROCESS_NAME`, `RELAY_REPO_DIR`), setup/install steps
(`bin/doctor` / `bin/install`), and legacy-name migration notes are in the
README ("VPS setup" and "Updating").
