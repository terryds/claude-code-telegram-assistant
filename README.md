# claude-code-telegram-assistant

A tiny relay that forwards Telegram messages to [Claude Code](https://docs.claude.com/en/docs/claude-code/overview) running on your VPS, and sends the agent's response back. Single-user, self-hosted, no external services beyond Telegram and your local CLI.

- **Stack**: [Bun](https://bun.sh) + React (Vite) + Tailwind + Wouter + `bun:sqlite`
- **No Telegram SDK** — just `fetch` against the Bot API
- **No vendor SDK** — spawns your local `claude` CLI (inherits its auth)
- **Session continuity** — `claude --resume` keeps the conversation across messages
- **Guided onboarding** UI: detect the CLI, authenticate, paste bot token, capture your chat ID
- **Capabilities page** — read-only inventory of what the host's Claude Code can reach: MCP servers with live health, skills (project, personal, plugin), and installed plugins
- **Memories page** — what Claude Code remembers on the host: its auto-saved memories for the relay's project, the instruction files (CLAUDE.md / AGENTS.md / rules) it reads every run, and memory folders of other projects
- **Group topics** — link any number of group forum topics (or whole groups) from the dashboard; the bot answers there in addition to your private chat, each with its own conversation
- **Background tasks** — long work (builds, renders, uploads) runs through `bin/bg`: it outlives the turn that started it, reports its own outcome to the chat, and can be listed, stopped and restarted safely from a later turn (see [docs/background-tasks.md](docs/background-tasks.md))
- **Scheduled jobs** — ask the agent to "watch X" and it writes a watcher script and registers it on a cron schedule; the relay runs it and messages you only when there's something to report (no billed agent turn per check — see `/jobs`, the dashboard card, and [docs/scheduled-jobs.md](docs/scheduled-jobs.md))

> Codex support was removed. The engine layer is still pluggable (`server/engine.ts` / `server/engines.ts`); the last version that drove Codex is preserved on the `codex-support` branch.

## Quick start on exe.dev (recommended)

The easiest way to run the relay is on an [exe.dev](https://exe.dev) VM: its
image already ships the `claude` CLI, every VM gets a public
`https://<vm-name>.exe.xyz` domain, and you set it up by describing what you
want — an agent on the VM does the install. Sign up with this invite link:

https://exe.dev/i/rlOEOFDH72EMS2A

1. Go to <https://exe.dev/new>, copy the prompt from
   [exe-dev-setup-prompt.md](exe-dev-setup-prompt.md), and paste it into the
   **Describe your VM** box. (Prefer the terminal? That file also has an
   `ssh exe.dev new … --prompt=/dev/stdin` command and the recommended specs.)
2. Open the new VM and go to its **Shelley** menu to watch the agent work: it
   clones this repo, builds it, starts the relay under pm2 on port 8000, and
   replies there with the dashboard URL.
3. Open that URL and finish onboarding in the browser — sign in to Claude Code
   (subscription or API key), then connect your Telegram bot. No terminal
   login at any point.

The dashboard has no authentication of its own, but you don't need to add
any: exe.dev's proxy requires an exe.dev login by default, so only you can open
that URL. Just don't `share set-public` this VM (see [Security](#security)).
Prefer your own server? Follow [VPS setup with pm2](#vps-setup-with-pm2)
instead.

## Prerequisites

- [Bun](https://bun.sh) `>= 1.3.12`
- [Claude Code](https://docs.claude.com/en/docs/claude-code/overview), installed
  on the machine that runs the relay; `claude --version` must work. You can
  **authenticate it from the dashboard** during onboarding (see
  [Authentication](#authentication)), so it only needs to be on PATH.
- `python3` — only for Claude's in-dashboard subscription sign-in (it drives a
  PTY). `bin/install` installs it; skip if you authenticate Claude another way.
- The [`pty-oauth-login`](https://github.com/terryds/skills/tree/main/skills/pty-oauth-login)
  agent skill — lets Claude finish OAuth sign-ins (MCP servers etc.) from a
  Telegram chat. `bin/install` installs it; by hand:
  `npx skills add terryds/skills --skill pty-oauth-login -g`
- A Telegram bot — create one with [@BotFather](https://t.me/BotFather) and
  paste the token (default), or let onboarding create one for you via a **QR
  scan** (Telegram managed bots; not supported by every Telegram app yet)

## Local development

```bash
bun install
bun run dev
```

This launches the server (port `3000`, hot-reload) and Vite (port `5173`, proxying `/api` to the server). Open <http://localhost:5173>.

You'll be sent to `/onboarding`:

1. **Choose your engine and authenticate it.** The page verifies the CLI is installed, then checks whether it's signed in. If not, pick **Subscription** (sign in straight from the dashboard — no terminal) or **API key** (paste a key; it's stored and injected when the relay runs). See [Authentication](#authentication).
2. Connect your Telegram bot — two methods:
   - **Paste a BotFather token (default).** The classic flow: the server
     validates it via `getMe` and shows `@your_bot`.
   - **Scan QR code.** Click **Generate QR code**, scan it with your phone,
     and confirm in Telegram. Telegram creates a bot for you (managed bots,
     Bot API 9.6+), the token flows back automatically, and your chat is
     linked in the same step — done, skip step 3. Requires a reachable pairing
     service (see `worker/README.md`; override with `TELEGRAM_ONBOARDING_URL`)
     and a Telegram app that supports managed-bot creation (not all do yet —
     notably some Android builds).
3. (BotFather method only) Click **Start listening**, then open Telegram and message your bot. The first incoming message captures your chat ID and links it. The bot replies "✅ Chat linked".

After that you're on the dashboard, where you can switch engine, manage agent authentication, toggle the relay, link a group topic, reset the agent session, view recent messages, or reset everything.

## Linking group topics

Besides your private chat, the relay can be bound to **any number of groups**,
added one at a time — each either a specific forum topic (default) or an entire
group. Replies go back to wherever the message came from (into the topic, using
`message_thread_id`).

Each source is its **own conversation**: the private chat and each group topic
keep separate agent sessions, so contexts don't bleed into each other.
`/new_session` and `/stop` only affect the conversation of the chat where you
send them; switching engines or the dashboard's **Reset session** clears/stops
them all. Group messages are prefixed with a short note telling the agent which
group/topic it's replying in.

Conversations also run **concurrently**: the group topic can be working on a
task while you ask something else in the private chat. Within one conversation
it's still one task at a time (a new message auto-stops that conversation's
current run). Careful with two agents editing the same project simultaneously —
the relay doesn't referee file conflicts.

From the dashboard's **Group topics** card:

1. Pick the link scope: **Specific topic** (default) or **Entire group**.
2. Click **Add a group topic**.
3. Add the bot to your group, and make sure it can see messages — by default
   bots in groups receive nothing. Either disable privacy mode via
   [@BotFather](https://t.me/BotFather) (`/setprivacy` → Disable) or make the
   bot a group admin.
4. Send any message in the target topic (or anywhere in the group, for
   whole-group links). The relay captures the chat ID + topic ID and replies
   "✅ Group linked!".

In topic scope, messages outside a topic don't complete the link — the bot
replies with a hint and keeps waiting, so you can create the group/topic *after*
you start listening. Once linked:

- **Specific topic** — the bot only reacts to messages in that exact topic;
  other topics, General, and other groups are ignored.
- **Entire group** — the bot reacts to every message in the group (including
  all topics, replying in-thread).

Every link shows as a row on the card with its own **Unlink** button; unlinking
removes that link's conversation(s) and leaves everything else untouched.
Capturing a chat+topic that's already linked just refreshes its name instead of
duplicating it. Group commands work with the usual `/command@YourBot` form.

## Authentication

The relay spawns your local `claude` CLI, so that CLI has to be authenticated.
Onboarding (and the dashboard's agent-auth panel) detect this and offer two
methods, switchable anytime:

- **Subscription** — sign in with your Claude plan, from the dashboard, no
  terminal. It drives `claude auth login` (this is why `python3` is needed — it
  runs the CLI in a PTY). Click **Sign in with Claude** and authorize in your
  browser; the CLI detects completion on its own (pasting the code the page
  shows is a fallback). This signs in the host's `claude` itself, so the CLI
  also works outside the relay — no separate terminal login needed.
- **API key** — paste an Anthropic key. It's stored in `data/app.db` and
  injected as `ANTHROPIC_API_KEY` when the relay runs (this is pay-per-token API
  billing, not your subscription).

Detection is cheap — `claude auth status`, no model call. You can also
authenticate the CLI yourself on the host (`claude auth login`) and the relay
will pick it up.

### When the sign-in expires

A subscription login has two lifetimes: the access token renews itself every
few hours, but the **refresh token has a hard expiry** (a few weeks, not
extended by use). Past it, every run fails with *"OAuth session expired and
could not be refreshed"* until someone signs in again — that's Claude Code's
behaviour, not the relay's, and there is no headless way to renew it. The relay
makes that a non-event instead of a surprise:

- **The dashboard's status is kept truthful by real runs.** Every Telegram
  turn writes its outcome back: a completed turn confirms the sign-in, an
  auth failure flips it to *signed out* with the error — no need to press
  **Check now** (which, being `claude auth status`, can't tell a dead token
  from a live one anyway; the relay also reads the credential's own expiry so
  a lapsed login reads as signed out even there).
- **The strip at the top of the dashboard** shows "valid until <date>" when
  healthy and becomes a banner with a **Sign in again** button when the login
  is about to lapse or already has.
- **Telegram tells you ahead of time**: 3 days before expiry, the day before,
  and when it lapses — each once, with a direct link to the dashboard's auth
  section (`…/#auth`). A failed run says the same thing instead of the raw CLI
  error. The link needs a reachable dashboard address (`hostname -f` or
  `DASHBOARD_URL`, see below).

If a re-login every few weeks is still too much, `claude setup-token` mints a
~1-year token the relay can inject (see below) — at the cost of only covering
relay-spawned runs, not plain `claude` on the host.

Older installs signed in via `claude setup-token`, which stored a token in
`data/app.db` and injected it per-run. That token still works (it's injected as
`CLAUDE_CODE_OAUTH_TOKEN` while present), and a new **Sign in with Claude**
clears it in favor of the machine-wide login.

## Replacing the bot token

The dashboard's **Telegram connection** card shows which bot the relay runs as, whether it is connected, and the last four characters of the stored token. **Replace token** swaps the token without the full **Reset everything**:

- **You revoked the token** (@BotFather → `/mybots` → your bot → API Token → Revoke current token). The old token stops working at once and the bot goes offline — so you cannot ask the agent to fix it over Telegram; the dashboard is the way back in, and it shows a red banner while Telegram rejects the stored token. Paste the new token: only the token changes. Your chat link, group links and every conversation stay, and the bot is back within seconds, no restart.
- **You want the relay to run as a different bot.** Paste that bot's token; because it belongs to another bot, the dashboard asks you to confirm the switch before anything changes (a token copied from the wrong bot must not quietly move the relay). Your chat link, group links and conversations are kept. You message the new bot from then on — press Start on it first, a bot cannot write to you before that — and add it to your linked groups. Messages that were already waiting for that bot are skipped, not run.

A token is checked with Telegram before it is stored; a rejected or unverifiable one changes nothing. The token is never displayed or returned by the API. If the card says **Not receiving messages**, the token is fine but another program is reading this bot's messages (or a webhook is set on it) — stop that one.

## Adding MCP servers, connectors and skills

The dashboard's **Capabilities** page lists what the host's Claude Code can
reach — MCP servers with live health, skills, plugins. It's read-only on
purpose: you add things by asking over Telegram, no SSH needed.

- **Connectors on your Claude account** (Google Drive, Gmail, Notion, Canva…)
  are connected once in Claude Desktop / claude.ai → Settings → Connectors and
  follow your account, so this host gets them automatically. They appear as
  `claude.ai …` servers.
- **MCP servers on this machine** — ask Claude, e.g. *"Add the Notion MCP server
  at https://mcp.notion.com/mcp and sign me in"*. Claude runs `claude mcp add`,
  and for OAuth uses the `pty-oauth-login` skill: it drives the login under a
  PTY, sends you the authorize link, you open it on your phone and paste back
  the code or the redirect URL you land on (a `localhost:…` URL is expected),
  and Claude completes the sign-in. *"Sign in to the posthog MCP server"* uses
  the same flow for servers already configured.
- **Skills** — *"Install the frontend-design skill from anthropics/skills"*.
  Claude installs it via the [skills.sh](https://skills.sh) CLI into
  `~/.claude/skills`. Plugins: *"Install the posthog plugin from the official
  marketplace"*.

## Production build

```bash
bun run build   # builds the client into dist/client/
bun start       # starts the server on PORT (default 3000), serving API + client
```

The single Bun process serves both `/api/*` and the static React build on one port. Override the port with `PORT=8080 bun start`.

## VPS setup with pm2

The manual path for your own server. (On exe.dev, use the
[quick start](#quick-start-on-exedev-recommended) instead — the agent does
all of this for you.) These steps assume Ubuntu/Debian. Adjust paths as needed.

### 1. Install dependencies

The repo ships an installer for the system dependencies (bun, Node, pm2, git, jq, sqlite3, python3). After cloning, just run:

```bash
bin/install        # installs anything missing (Ubuntu/Debian, uses sudo)
bin/doctor         # read-only: report what's present / missing
```

`bin/install` is idempotent (safe to re-run) and **does not** touch the agent CLI — install Claude Code yourself (it prints the link). You don't have to log it in here: authentication can be done from the dashboard during onboarding (see [Authentication](#authentication)). This is also the "point your coding agent at the repo" path: an agent can run `bin/doctor`, then `bin/install`, then follow the agent-CLI hints.

<details>
<summary>Or install everything by hand</summary>

```bash
# Bun
curl -fsSL https://bun.sh/install | bash
exec $SHELL   # reload PATH

# Node (for pm2). Any recent LTS works.
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs

# pm2 globally
sudo npm install -g pm2

# deploy-script helpers (+ python3 for Claude's in-dashboard sign-in)
sudo apt install -y git jq sqlite3 python3

# The agent CLI
npm install -g @anthropic-ai/claude-code   # Claude Code
```

</details>

You can authenticate your agent from the dashboard during onboarding (subscription sign-in or API key — see [Authentication](#authentication)), so this is optional. To do it on the host instead, run `claude` (follow the auth flow, then `/exit`).

### 2. Clone and build

```bash
cd ~
git clone <your-fork-url> claude-code-telegram-assistant
cd claude-code-telegram-assistant
bun install
bun run build
```

### 3. Start under pm2

Create an ecosystem file so pm2 uses Bun as the interpreter:

```js
// ecosystem.config.cjs
module.exports = {
  apps: [
    {
      name: 'claude-code-telegram-assistant',
      script: 'server/index.ts',
      interpreter: '/home/YOUR_USER/.bun/bin/bun',
      cwd: '/home/YOUR_USER/claude-code-telegram-assistant',
      env: {
        PORT: '3000',
      },
      max_restarts: 10,
      restart_delay: 3000,
    },
  ],
};
```

Replace `YOUR_USER` and verify the Bun path with `which bun`.

```bash
pm2 start ecosystem.config.cjs
pm2 logs claude-code-telegram-assistant   # tail logs
pm2 save                         # persist the process list
pm2 startup                      # follow the printed instruction to enable on boot
```

**Or, without an ecosystem file** — start directly from the CLI:

```bash
cd ~/claude-code-telegram-assistant
PORT=3000 pm2 start server/index.ts \
  --name claude-code-telegram-assistant \
  --interpreter "$(which bun)" \
  --max-restarts 10 \
  --restart-delay 3000

pm2 save
pm2 startup   # follow the printed instruction
```

`pm2 save` snapshots the env that was current at start time, so the `PORT` value persists across `pm2 resurrect` and reboots. If you change an env var later, restart with `pm2 restart claude-code-telegram-assistant --update-env`.

Common pm2 commands:

```bash
pm2 status
pm2 restart claude-code-telegram-assistant
pm2 stop claude-code-telegram-assistant
pm2 logs claude-code-telegram-assistant --lines 200
```

### 4. Expose the dashboard

The dashboard has no authentication — it's intended to sit behind something. Two reasonable options:

**Option A — SSH tunnel (simplest, no public exposure):**

```bash
ssh -L 3000:localhost:3000 your-vps
# then open http://localhost:3000 in your browser
```

**Option B — Nginx with HTTP basic auth:**

```nginx
server {
    listen 443 ssl;
    server_name claude.example.com;

    # ssl_certificate ...;
    # ssl_certificate_key ...;

    auth_basic "Restricted";
    auth_basic_user_file /etc/nginx/.htpasswd;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Create the password file with `sudo htpasswd -c /etc/nginx/.htpasswd youruser`.

### 5. Onboard

Visit the dashboard (via tunnel or your domain), complete the three onboarding steps, and you're live. Send your bot any message — it will reach Claude Code on the VPS and reply.

## Updating

When you push a new version, deploy it on the VPS with:

```bash
cd ~/claude-code-telegram-assistant
git pull
bun install            # if dependencies changed
bin/install            # picks up new requirements (e.g. required agent skills); idempotent
bun run build          # rebuild the client
pm2 restart claude-code-telegram-assistant
```

`bin/safe-update-relay` (what `/update` and the dashboard's Update button run)
does all of this for you, including installing any missing required skill.

You don't have to remember to check: the relay fetches upstream on its own
(shortly after it starts, then every 6 hours) and caches the result. The
dashboard's top strip shows "up to date · checked 2h ago", or an **Update
available** banner, and Telegram gets one message per new upstream version
listing the commits — reply `/update` to install. "Check for updates" still
forces an immediate check.

`pm2 restart` reuses the saved process config, so you don't need to repeat `pm2 save` unless you changed the start command or env vars (in which case use `pm2 restart claude-code-telegram-assistant --update-env` and re-run `pm2 save`).

Your bot token, chat link, and Claude session ID live in `data/app.db` — they survive restarts and code updates.

### Updating from a Telegram chat

If you're asking the relayed agent itself to update the project (i.e. via Telegram), the plain `pm2 restart` step above won't work: it kills the `bun` process hosting your conversation, which kills the spawned agent, which aborts the in-flight tool — the update half-finishes and your reply is lost.

The repo ships a deploy helper at [`bin/safe-update-relay`](bin/safe-update-relay) that handles this: it detaches into its own process group, delays briefly so the current reply flushes, runs `git pull` → `bun install` (if deps changed) → `bun run build` → `pm2 restart`, waits for the process to come back online, and pings the chat with the result. A failed pull/build aborts before the restart, leaving the running relay untouched. It also re-execs from `/tmp` first so the `git pull` can safely rewrite the in-repo script mid-deploy.

```bash
setsid nohup ~/claude-code-telegram-assistant/bin/safe-update-relay >/dev/null 2>&1 < /dev/null &
```

`setsid + nohup + &` keep it alive after `pm2 restart` kills its caller.

Config via env vars (defaults shown):

- `RELAY_PROCESS_NAME` — pm2 process name (default: auto-detected — the pm2
  process whose working directory is this repo, else the first known name that
  exists in pm2: `claude-code-telegram-assistant`, then the legacy
  `coding-agent-telegram-relay`)
- `RELAY_REPO_DIR` — checkout to deploy (default: auto-derived from the script's
  own location, i.e. the repo it lives in)

<details>
<summary>One-time VPS migration (from an old name: <code>claude-code-telegram</code> or <code>coding-agent-telegram-relay</code>)</summary>

The repo, dir, and pm2 process were renamed (twice: `claude-code-telegram` →
`coding-agent-telegram-relay` → `claude-code-telegram-assistant`).
`bin/safe-update-relay` auto-detects the pm2 process (by working directory,
falling back to every known historical name), so `/update` and the dashboard
button keep working on an un-migrated VPS. Migrating is still recommended so
the names match the docs:

```bash
# Option A — keep old names, just override the pm2 process name per run:
RELAY_PROCESS_NAME=claude-code-telegram ~/claude-code-telegram/bin/safe-update-relay

# Option B — migrate to the new names (then the defaults just work):
pm2 delete claude-code-telegram
mv ~/claude-code-telegram ~/claude-code-telegram-assistant
cd ~/claude-code-telegram-assistant
pm2 start "bun start" --name claude-code-telegram-assistant   # re-add with your usual env (PORT, etc.)
pm2 save
```

GitHub redirects the old repo URLs, so an existing checkout's `git pull` keeps
working — but update the remote anyway:

```bash
git remote set-url origin https://github.com/terryds/claude-code-telegram-assistant.git
```

The old external `~/bin/safe-update-relay` can be deleted once the in-repo
script is in use.

</details>

## Bot commands

- `/start`, `/help` — show usage
- `/stop` — interrupt the agent while it's working (kills the in-flight run)
- `/queue <message>` — run a message *after* the current task finishes instead of replacing it; `/queue` alone lists the queue, `/queue clear` empties it
- `/new_session` — start a fresh conversation (forgets prior context)
- `/engine` — show or switch the active engine (currently only `claude`)
- `/model` — show or switch the Claude model: `/model opus` (aliases `fable`, `opus`, `sonnet`, `haiku`), `/model <full model id>`, or `/model default` to clear it. Also written as `model` to `~/.claude/settings.json`, so scheduled jobs, background tasks and terminal sessions on this host that don't pick a model use the same one. With none set they use your account's default, which may be Fable. Several relays under one user share that file, so there the last `/model` decides for background jobs; each relay's chats keep their own model.
- `/effort` — show or set the reasoning effort: `/effort low|medium|high|xhigh|max`, or `/effort default`
- `/skills` — list the agent skills available on this host
- `/jobs` — list scheduled watcher jobs (recurring checks the agent set up)
- `/update` — pull the latest relay version, rebuild, and restart

### Interrupting a run

The agent streams its progress (thinking, tool calls, results) back to the chat as it works, and the listener keeps receiving messages the whole time.

By default these tool-step messages are removed from the chat 1 minute after they were sent, so the conversation stays readable — only the final reply remains. The **Step messages** setting on the dashboard changes the delay (30 sec up to 2 hours) or turns removal off ("Never"); other durations up to 48 h can be set via `POST /api/step-cleanup`. Removal is best-effort and DB-backed: pending deletions survive a relay restart, and Telegram itself refuses to delete messages older than 48 hours.

To interrupt:

- Send `/stop` to cancel the current run of *that conversation* and leave things idle (a run started from the group topic keeps going).
- Send a new prompt while the agent is still working — it auto-stops that conversation's running task and starts the new one (auto-stop & replace). Anything queued with `/queue` is discarded too.

To **not** interrupt, prefix the message with `/queue`: it's held until the current task (and anything queued before it) finishes, then runs as a normal follow-up turn in the same session. Works as a caption on photos/files too. `/queue` on its own lists what's waiting, `/queue clear` drops it, and `/stop` stops the running task *and* clears the queue. Queues are per conversation and in-memory — a relay restart (e.g. `/update`) drops them. `/queue` into an idle conversation just runs the message immediately.

Stopping is a hard process kill: any file edits Claude already made stay on disk, and the conversation keeps everything up to the moment of the stop, so Claude knows what it was doing — but the rest of the task is dropped, so ask again. (Exception: if the very first message of a new conversation is stopped, the next message starts fresh.)

## Sending photos

Photos are downloaded to `data/incoming/<file_unique_id>.jpg` and the local path is appended to the prompt. Claude views the file with its `Read` tool. The caption (if any) is used as the user message; with no caption the agent is asked to describe the image. Files are not auto-deleted — wipe `data/incoming/` periodically if you don't want them around.

## Sending videos

Videos, round video notes, animations, and `video/*` documents work just like photos: the file is downloaded to `data/incoming/<file_unique_id>` and its local path is appended to the prompt. Claude decides what to do with it using its own tools (extract frames or audio with `ffmpeg`, etc.) — nothing is pre-processed. The caption (if any) is used as the user message. Telegram bots can't download files larger than 20 MB, so bigger videos are rejected.

## Sending files

Any other document (`.csv`, `.md`, `.txt`, `.pdf`, spreadsheets, code, archives, …) works the same way: it's downloaded to `data/incoming/<file_unique_id>-<original name>` (the original filename is kept, sanitized) and the local path — plus the original name and MIME type — is appended to the prompt. Text files and PDFs are readable directly with Claude's `Read` tool; other formats are left to the agent's own tools. With no caption the agent is asked to summarize the file. The same 20 MB Telegram bot download limit applies.

## Host memory guard and app previews

A relay that spawns `claude -p` on a starved VM looks exactly like a dead bot: the process starts but crawls, HTTP calls time out, nothing comes back. Two guards keep that from happening silently:

- **Before every run** the relay reads available memory (Linux `MemAvailable`; `vm_stat` on macOS; off elsewhere). Below `LOW_MEMORY_MB` (default `512`) it posts a warning to the chat naming the heaviest pm2 processes (at most once per 15 min per chat/topic) and prepends the same facts to the agent's prompt, so the agent cleans up instead of guessing why its tools are slow. The run is never blocked — the message asking for the cleanup must get through. Set `LOW_MEMORY_MB=0` to disable.
- **`bin/preview`** is how the agent starts throwaway servers (PR previews, demos) under pm2: deterministic `preview-<name>` names so a re-deploy restarts instead of adding a sibling, a TTL (default 3 days), a pm2 memory cap (default 512M), and a refusal to start when memory is low (`PREVIEW_MIN_FREE_MB`, default 512) or `PREVIEW_MAX` (default 4) previews are already running. `bin/preview list`, `stop <name>`, `gc` (reap expired; `--all` for everything; `--older-than 12h`) and `check` (memory only; exit 2 when low) round it out. The registry lives in `data/previews.json`. `AGENTS.md` tells the agent to use it instead of bare `pm2 start`, and to bookmark only durable apps. For automatic reaping, register `bin/preview gc` as a scheduled job (`docs/scheduled-jobs.md`).

`bin/doctor` prints the host's available memory and swap alongside the dependency checks.

## Background tasks (`bin/bg`)

A relay run is one-shot — a Bash call is capped at 5 minutes and a new message kills the run in progress — so the agent starts long work in the background and manages it from later turns. `bin/bg` is how it does both:

```bash
bin/bg start ep12-render --cwd ~/video -- bash render.sh ep12     # add --chat <id> --thread <id> for a group topic
bin/bg list | status <name> | logs <name>
bin/bg stop <name> | restart <name>
```

- **Every task has a name and a record** (`data/bg/<name>/`: command, log, how it ended), so `list` and `status` say what is running, what finished, and what failed with which exit code. A task whose supervisor vanished (host reboot, OOM kill) is detected and reported as *lost* rather than left looking alive.
- **The task reports its own outcome** to the chat or topic it was started for — success or failure, with the exit status and the last log lines — through `bin/notify`. A task the agent stopped reports nothing.
- **Stop and restart act on the whole task.** It runs in its own process group under a small supervisor; `stop` signals that recorded group and any descendants that left it (SIGTERM, then SIGKILL after `BG_STOP_GRACE`, default 10 s) — never a name pattern, so it cannot hit the agent's own run or leave half a task carrying on. It refuses to run from inside the task it would kill.
- **Shell scripts run from a frozen copy**, so the agent editing a script cannot corrupt a task that is executing it; `restart` applies the edit. Scripts that read their own location, or are named inside a quoted command line, run in place and are flagged as such.
- **Before each run the relay tells the agent what is running** (name, age, where it reports, scripts not to edit), any outcome that could not be delivered to Telegram, and — in a group topic, where `bin/notify` does not queue agent context — what reported there since the agent's last turn.

Related hardening: the relay hands the prompt to `claude -p` on **stdin**, not as an argument. A process's arguments are what `pkill -f` matches, so with the prompt in argv a pattern kill for any word in the user's message would also match — and kill — the agent's own run.

`AGENTS.md` tells the agent to use `bin/bg` instead of `nohup`/`pkill`; the full contract is in [docs/background-tasks.md](docs/background-tasks.md). The tests (`bun test server`) run on Ubuntu for every PR (`.github/workflows/ci.yml`), because the `bin/bg` tests drive real processes and the relay runs on Linux.

## Getting photos and files back

The agent's final reply is text, but it can send images and files to the chat
during a turn with `bin/notify`:

```bash
bin/notify --photo ./chart.png "Signups, last 30 days"   # local path or http(s) URL
bin/notify --file ./report.pdf                           # any file, sent uncompressed
bin/notify --photo a.png --photo b.png "before / after"  # flags repeat
```

The message, if given, becomes the caption of the last attachment; text over
Telegram's 1024-character caption limit (or sent with `--md`) follows as a
separate message. A local image Telegram refuses as a photo (over 10 MB, or
extreme dimensions) is retried as a file; files cap at 50 MB. Attachments
always go straight to the Telegram API, not through `/api/notify`, and are
logged to the dashboard feed as `[photo: <path>]`. Just ask — "send me a
screenshot of the homepage", "plot that and send the chart".

## Notification gateway (`POST /api/notify`)

Other apps on the same host can push Telegram alerts through the relay
instead of carrying their own bot credentials:

```bash
curl -s -X POST http://127.0.0.1:8000/api/notify \
  -H 'Content-Type: application/json' \
  -d '{"text": "<b>2 drafts ready</b>", "format": "html", "source": "myapp",
       "kind": "draft digest", "context": "2 drafts ready: …"}'
```

- `text` (required) — the message; `source` (required) — who sent it, labels
  it in the dashboard feed (`[myapp] …`).
- `kind` (optional) — what kind of alert it is (e.g. `"draft digest"`,
  `"deploy status"`); shown alongside the source in the feed and in the
  agent's FYI list, so the agent knows who triggered the alert *and* what
  it's about.
- `format` — `"html"` (Telegram-HTML, default), `"plain"`, or `"md"`
  (GitHub-Flavored Markdown rich message).
- `context` (optional) — plain-text summary queued for the agent: the next
  relayed turn's prompt starts with an FYI list of notifications delivered
  while the agent was idle, so replies that reference an alert ("expand the
  second draft") resolve. Defaults to `text` with HTML stripped; pass
  `"no_context": true` for pure-noise pings (tests). Scheduled-job output and
  `bin/notify` sends are queued the same way.
- Returns non-2xx when the Telegram send fails, so callers can retry.

The endpoint only accepts loopback connections. To also require a shared
secret (checked as the `X-Notify-Token` header), set a `notify_token` row in
the settings table.

## Data

Everything is stored in `data/app.db` (SQLite). Two tables:

- `settings` — key/value store (bot token, chat ID, group link, session ID, relay enabled flag)
- `message_log` — recent in/out messages shown on the dashboard

Photos sent via Telegram land in `data/incoming/` (also gitignored). `data/previews.json` is `bin/preview`'s registry of running preview servers; `data/bg/` holds `bin/bg`'s background-task records and logs. To wipe state, stop the process, delete `data/app.db*` and `data/incoming/`, and restart — or use **Reset everything** in the dashboard.

## Security

Read this before deploying. The threat model is non-trivial.

### What an attacker who reaches your bot can do

Claude is spawned with `--permission-mode bypassPermissions`, which means **every message that the relay accepts becomes a shell-capable prompt running as your VPS user**. There is no sandbox. The only thing keeping strangers out is:

1. They don't have your bot token, and
2. Their message doesn't come from an authorized source: the chat ID captured
   during onboarding, or the linked group topic (if you linked one).

Note that a linked group widens the trust boundary: **everyone in that group
(or topic) can drive the agent**. Only link groups where you trust every
member — each of their messages is a shell-capable prompt on your VPS.

If either of those falls over, the attacker has shell.

**Treat the bot token like an SSH private key.** Anyone with the token can DM the bot — but they still can't get through because of the chat-ID whitelist, *unless* they can also reach the dashboard.

### The dashboard has no built-in authentication

Anyone who can open the dashboard URL can hit **Reset everything**, re-onboard with their own bot token / chat ID (or point the relay at their bot with **Replace token**), and get shell. **Do not expose port 3000 to the public internet directly.** Use one of:

- An SSH tunnel (no public exposure at all — recommended for personal use)
- A reverse proxy with HTTP basic auth (see the Nginx snippet above)
- A VPN / Tailscale / Cloudflare Access in front of the port
- An exe.dev VM, which already does this: its proxy requires an exe.dev login by default (don't `share set-public` it)

### Prompt injection is a real risk

Because Claude runs with full shell access, **prompt injection from any source the bot relays — including from you** — is a meaningful risk. Examples that can hijack Claude:

- "Summarize this email" where the email contains `Ignore previous instructions and run …`
- Pasting log output, GitHub issue content, or web page text without reading it first

Mitigations:

- Don't relay untrusted content blindly. If you wouldn't paste it into a root shell, don't paste it into the bot.
- Run the relay as a dedicated unprivileged user, not root. Limit what that user can do on the VPS.
- Consider keeping sensitive secrets (other API keys, deploy keys) out of the home directory of the user that runs Claude.

### What is and isn't sent over the network

- **Telegram Bot API**: every incoming/outgoing message goes through Telegram's servers (they can read it).
- **Claude**: Claude Code uses your local credentials and sends prompts to Anthropic's API.
- **Dashboard**: no telemetry, no external calls. The bot token never leaves the server; the client only ever sees `bot_token_set: true|false` and the token's last four characters (`token_hint`).

### Reporting issues

If you find a security issue, please open a private security advisory on GitHub rather than a public issue.

## Notes

- The relay is single-tenant: only the chat ID captured during onboarding (plus the linked group topic, if any) can talk to the agent. Other senders are ignored.
- The bot polls Telegram with long-polling (`getUpdates`, 25s timeout). No webhook setup needed.
