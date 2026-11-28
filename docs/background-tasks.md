# Background tasks (`bin/bg`) — full contract

How to run work that outlives your turn — builds, renders, uploads,
downloads, timers — and how to check on it, stop it and restart it from a
later turn. (The always-on rules live in `AGENTS.md`; this file is the
detail.)

## Why this exists

A relay run is one-shot: a Bash call is capped at ~5 minutes and a new
message from the user kills the run in progress. So long work is started in
the background and a *later* turn manages it. Doing that with `nohup` and
`pkill` failed repeatedly:

- An agent stopping a job with a pattern kill took out **its own run**
  mid-reply. `pkill -f <word>` hits every process with that word on its
  command line, and the relay used to pass the whole prompt — the user's
  message included — as an argument of the `claude` process.
- An agent restarting a build killed the build's **worker** but not its
  wrapper script. The wrapper carried on, saw a failure, and posted an empty
  "build failed" message.
- An agent **edited a script that a task was still executing**. bash reads a
  script as it goes, so the running task continued from the same byte offset
  in different text.
- Nobody could tell what was running, what had finished, or what had failed
  and why — some failures were simply never noticed.

`bin/bg` gives each of those a mechanical answer instead of a rule to
remember.

## Starting a task

```bash
bin/bg start <name> [--cwd <dir>] [--chat <id>] [--thread <id>] [--quiet] -- <command…>
```

- **`<name>`** — a short slug for this piece of work (`ep12-render`,
  `shop-build`). It is how you refer to the task from now on. Reuse the same
  name for the same work: `start` **refuses (exit 2) while a task of that
  name is running**, and replaces the record of a finished one (its previous
  log stays available as `bin/bg logs <name> --prev`).
- **`--cwd`** — working directory (default: where you ran `bin/bg`).
- **`--chat` / `--thread`** — where the outcome is reported. In the private
  chat, leave both out: the report goes to the linked chat, same as
  `bin/notify`. In a **group topic**, pass the `--chat <id> --thread <id>`
  given in the context line at the top of the message you are answering, so
  the report lands in that topic.
- **`--quiet`** — no message on success. Use it when the command sends its
  own (a reminder, a `claude -p … | bin/notify` check). A failure is
  reported regardless.
- **`-- <command…>`**, in one of two forms:
  - **several words** run exactly as given, no shell in between:
    `-- bash render.sh ep12`, `-- bun run build`, `-- ./deploy.sh staging`.
  - **one quoted string** is a shell command line, for `cd`, `&&`, pipes,
    redirects or `VAR=x`:
    `-- 'cd ~/site && NODE_ENV=production bun run build'`.
  Unquoted shell syntax never reaches `bin/bg` whole (your shell splits
  `-- cd app && build` at the `&&`), so `start` rejects a first word that is
  not a program and tells you to quote.

`start` returns in about a second. If the command dies in that time (a typo,
a missing file) `start` itself exits 1 and prints the output, so you can fix
it in the same turn. Otherwise it prints the task's pid and where it reports,
and you are free to end your turn — **say in your reply that the work is
running in the background and will report back, with a rough ETA. Do not
poll.**

Check memory first when the work is heavy: `bin/preview check`.

## What you and the user get back

When the task ends, its supervisor posts **one** message to the task's chat
or topic:

- success — `✅ Background task `name` finished in 4m 12s.` plus the last
  output lines. Make the command print what the user needs (a URL, a file
  path, a count) as its final lines.
- failure — `❌ Background task `name` failed after 4m 12s — exit code 2.`
  plus the command and the last output lines, or "It produced no output."
  when the log is empty. A command killed by a signal says which one
  (`SIGKILL` usually means the kernel's out-of-memory killer).
- stopped by `bin/bg stop` / `restart` — **nothing.** You did it on purpose;
  say so in your own reply.

So **do not** build your own `&& notify ✅ || notify ❌` into the command: it
duplicates the report, and it is the part that posted empty errors.

The message is delivered through `bin/notify --md`. The agent's next turn
learns the outcome too:

- a report to the **private chat** is queued as context, so you will see it
  as an FYI when the user replies to it;
- a report to a **group topic** is not queued by `bin/notify`, so the relay
  adds a line about it to the top of your next prompt in that topic, once.

If the delivery itself fails (Telegram unreachable, a wrong chat id), the
task is flagged; `bin/bg list` shows `[outcome was NOT delivered to
Telegram]` and the relay tells the next agent turn so the user still hears
about it.

## Looking at tasks

```bash
bin/bg list                 # every task: state, how long, exit code, command
bin/bg status <name>        # one task in detail + its last output
bin/bg logs <name> [-n 200] # the log (stdout + stderr); --prev for the previous run
bin/bg list --json          # the same, for scripts
```

States:

- **running** — its supervisor is alive.
- **succeeded** — the command exited 0.
- **failed** — non-zero exit; `list` shows the code (and signal, if any).
- **stopped** — ended by `bin/bg stop` or `restart`.
- **lost** — the supervisor disappeared without recording a result: a host
  reboot, an out-of-memory kill, a `kill -9`. Any `bin/bg` call notices this,
  records it, and reports "died without finishing" to the task's chat
  once. If processes of the task may have survived, `status` names their
  pids.

When any task is running, the relay puts a short list at the top of your
prompt (name, how long, where it reports, scripts not to edit). Ask `bin/bg`
rather than inferring from `ps` or from a log file you remember writing.

## Stopping and restarting

```bash
bin/bg stop <name>
bin/bg restart <name>       # stop, then start with the same command, cwd, destination and --quiet
```

- A task runs under a small supervisor in **its own process group**. `stop`
  sends SIGTERM to that group and to every descendant that left it, waits up
  to 10 seconds (`BG_STOP_GRACE`), then SIGKILLs whatever remains. When it
  returns, nothing of the task is running and the state is `stopped`.
- It signals by the **recorded** group and process start time — never by
  name. It cannot match your own shell or run, another task, or a process
  that happens to reuse an old pid.
- **It refuses (exit 2) to stop or restart a task from inside that task** —
  for example from an agent turn the task itself launched with `claude -p`.
  That would kill the process asking. Let the task finish, or manage it from
  a normal turn.
- **Never use `pkill`, `killall`, or `kill` with a pid you found in `ps`**
  on background work. Killing one process of a task leaves the rest
  carrying on; a pattern hits whatever shares the word.
- Stopping an already-finished task is a no-op (exit 0).

## Scripts: frozen copies, and the exceptions

bash reads a script file incrementally, so editing a script in place while
a task executes it corrupts that task. To make edits safe:

- A **shell script given as one of the command words**
  (`-- bash render.sh ep12`, `-- ./render.sh`) is copied into the task's
  record at start, and the task runs **the copy**. Edit the original freely;
  the running task is unaffected, `bin/bg status` notes that the file has
  changed since, and `bin/bg restart <name>` runs the edited version.
- Two cases **run from the original file**, and `start` prints `IN PLACE:`
  for each (they are also flagged in `list`, `status` and the relay's note):
  - a script that reads its own location (`$0`, `BASH_SOURCE`) — moving it
    would silently break its sibling lookups;
  - a script named **inside a quoted command string**
    (`-- 'cd proj && ./build.sh'`) — pass the script as a word (with
    `--cwd proj`) if you want the copy.
  Do not edit an in-place script while its task runs. Stop the task first,
  or wait for it.
- Scripts in other languages (`bun x.ts`, `python x.py`) are loaded whole
  by their interpreter and need no copy.

## Timers and "check later"

A delayed message is just a background task; a name makes it cancellable.

```bash
N="$PWD/bin/notify"
bin/bg start remind-standup --quiet -- "sleep 1800 && '$N' '⏰ Standup in 5 minutes'"
bin/bg stop remind-standup      # the user changed their mind
```

These survive your turn and a relay restart, not a host reboot (the task is
then reported as lost). For anything recurring or that must survive reboots,
register a job instead — see `docs/scheduled-jobs.md`.

## Housekeeping and limits

- Records live in `data/bg/<name>/` (`meta.json`, `result.json`, `log`).
  Finished tasks are forgotten after 7 days (`BG_KEEP`); `bin/bg gc` does it
  now, `bin/bg gc --all` forgets every finished task. A running task is
  never removed.
- `bin/bg` is for work that **ends**. A server that should stay up belongs
  under `bin/preview` (throwaway) or pm2 (durable). The relay's own update
  goes through `bin/safe-update-relay`.
- A task ends when its command exits. Processes the command left running in
  the background on purpose are no longer tracked after that.
- A process that detaches itself into a new session *and* whose parents
  have already exited cannot be found by `stop`. Don't daemonize inside a
  task.

## Exit codes

`0` ok · `1` usage or other error, or the task failed within the first
second · `2` refused: the name is already running, or the stop would kill
the caller.
