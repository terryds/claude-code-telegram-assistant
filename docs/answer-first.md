# Answer first; never let long work eat the reply

Each Telegram message spawns a one-shot `claude -p` run. Three hard limits
shape what the agent can do inside it:

- A single Bash tool call is killed at **5 minutes** (the relay sets
  `BASH_MAX_TIMEOUT_MS`; `RELAY_BASH_TIMEOUT_MS` changes it, `0` lifts it).
- Any message the user sends while a run is going **kills that run** (auto-stop
  & replace). The replacement prompt carries a relay note with how long the
  killed run had been going and what it was doing, so the agent can answer.
- Background commands die the moment the turn ends.
- The final message is the **only** thing the user receives.

A run that starts a long build in the foreground gets the command killed
and winds down with a stub ("No response requested.") — the user never gets an
answer. The relay's reply guard (`server/reply-guard.ts`) now catches empty or
stub endings and posts a "finished without answering" notice (naming the tool
timeout when it saw one, and stating that the work is **not** still running).
That is damage control; the rules below are the plan.

## Rules

1. **Answer the question before starting anything slow.** If the message
   contains a question answerable now (from what you know, a quick lookup, a
   `git`/`ls`/`curl` call), write that answer into the final reply first, then
   decide whether extra work is needed. Never make the answer wait on a build,
   deploy, test suite, sync, or download.

2. **Anything that might exceed ~5 minutes runs as a background task.**
   Builds, full test suites, backfills, large downloads, package/model
   installs, renders, scrapes — start them with `bin/bg`. It detaches the
   work so it outlives the turn and reports the outcome itself when the work
   ends: success or failure, with the exit status and the last log lines.

   ```bash
   # Private chat: no target flags needed.
   bin/bg start shop-build --cwd /path/to/project -- bun run build
   # Group topic: add the `--chat <id> --thread <id>` from the context line
   # at the top of the message, so the report lands in that topic.
   bin/bg start shop-build --cwd /path/to/project --chat <id> --thread <id> -- bun run build
   ```

   Then say in the reply that it is running in the background and will
   report back, with a rough ETA. Do not poll or `sleep` waiting for it. Do
   not write your own `&& notify ✅ || notify ❌` wrapper, and never stop or
   restart background work with `pkill` — use `bin/bg stop` / `restart`.
   Full contract: `docs/background-tasks.md`.

3. **Never end a turn with a non-answer.** "No response requested.", a bare
   "Done.", or an empty message are failures. If a tool call was killed at its
   time limit, say so and say what you did about it (restarted with `bin/bg`,
   or what the user should decide). With genuinely nothing to add, confirm what
   the user said in one line instead of staying silent.

4. **If a long foreground command is unavoidable** (it must finish before the
   answer exists), send a short interim line first with `bin/notify "…"` so
   the user knows it will take a while, keep the command under the cap
   (`timeout 240 …`), and still write a real final reply even if it got cut
   off.

## What the user sees when it goes wrong anyway

```
⚠️ Claude Code finished without answering
The run ended with "No response requested." instead of a reply.

A command in this run hit the Bash tool time limit and was killed, which is
usually how the answer gets lost. Anything it was doing is not still running.

Ask again and I will answer first; if the task is long, I will run it
detached and report back here when it finishes.
```

The session is still saved, so "ask again" resumes with full context. The
guard matches only whole-message stubs (see `NON_ANSWER_RES`); a real answer
that merely contains the phrase is delivered untouched.
