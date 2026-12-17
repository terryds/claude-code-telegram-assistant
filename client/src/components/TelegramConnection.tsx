import { useState } from 'react';
import { api, type BotInfo, type Status } from '../api';

type Props = { status: Status; onChange: () => void };

type Health = 'online' | 'not_receiving' | 'rejected' | 'unreachable';

function health(status: Status): Health {
  if (status.token_rejected) return 'rejected';
  if (!status.bot) return 'unreachable';
  return status.poll_error ? 'not_receiving' : 'online';
}

const botName = (status: Status) =>
  status.bot_username ? `@${status.bot_username}` : status.bot_id ? `bot ${status.bot_id}` : 'the bot';

/**
 * Top-of-page warning when Telegram no longer accepts the stored token. After
 * a revoke the bot is offline, so nobody can ask the agent to fix it over
 * Telegram — this page is the only way back in. Silent otherwise.
 */
export function TelegramTokenStrip({ status }: { status: Status }) {
  if (!status.token_rejected) return null;
  return (
    <div className="rounded-lg border border-red-900/60 bg-red-950/40 text-red-100 p-4 flex items-start justify-between gap-4">
      <div className="text-sm space-y-1">
        <div className="font-medium">
          ⛔ Telegram rejected the bot token — {botName(status)} is offline.
        </div>
        <div className="text-red-200/70 text-xs">
          The token was revoked. Paste the new one below; your chat link, group links and
          conversations are kept.
        </div>
      </div>
      <a
        href="#telegram"
        className="shrink-0 px-3 py-1.5 rounded bg-white/10 hover:bg-white/20 text-sm font-medium"
      >
        Replace token ↓
      </a>
    </div>
  );
}

type Notice = { text: string; startUrl: string | null };

/**
 * Which bot the relay runs as, whether it is connected, and "Replace token".
 * The token is never displayed — only its last characters, to tell two apart.
 */
export function TelegramConnectionCard({ status, onChange }: Props) {
  const h = health(status);
  const [open, setOpen] = useState(false);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  // A valid token of a different bot: held back until the switch is confirmed.
  const [pendingSwitch, setPendingSwitch] = useState<BotInfo | null>(null);

  const formOpen = open || h === 'rejected';

  const close = () => {
    setOpen(false);
    setToken('');
    setError(null);
    setPendingSwitch(null);
  };

  const submit = async (allowSwitch: boolean) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const r = await api.replaceToken(token, allowSwitch);
      if (!r.applied) {
        setPendingSwitch(r.bot);
        return;
      }
      close();
      const name = `@${r.bot.username}`;
      setNotice(
        r.switched
          ? r.chat_reachable
            ? {
                text: `The relay now runs as ${name}. It just said hello in your chat — message it from now on; your conversation carries over. Add it to your linked groups too.`,
                startUrl: null,
              }
            : {
                text: `The relay now runs as ${name}, but it cannot message you yet: open it and press Start. Your conversation carries over. Add it to your linked groups too.`,
                startUrl: `https://t.me/${r.bot.username}`,
              }
          : {
              text: r.unchanged
                ? `That is the token already in use — nothing changed.`
                : `Token replaced — ${name} is back within a few seconds. Nothing else changed.`,
              startUrl: null,
            }
      );
      onChange();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const pill = {
    online: { dot: 'bg-emerald-400', text: 'text-emerald-300', label: 'Connected' },
    not_receiving: { dot: 'bg-amber-400', text: 'text-amber-300', label: 'Not receiving messages' },
    rejected: { dot: 'bg-red-400', text: 'text-red-300', label: 'Token rejected' },
    unreachable: { dot: 'bg-amber-400', text: 'text-amber-300', label: "Can't reach Telegram" },
  }[h];

  const detail =
    h === 'unreachable' ? status.bot_error : h === 'not_receiving' ? status.poll_error : null;

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/30 p-5 text-sm space-y-4">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-3 flex-wrap">
            <span className="font-medium text-zinc-100">{botName(status)}</span>
            <span className={`inline-flex items-center gap-1.5 text-xs ${pill.text}`}>
              <span className={`w-1.5 h-1.5 rounded-full ${pill.dot}`} />
              {pill.label}
            </span>
          </div>
          <div className="text-xs text-zinc-500">
            {status.bot_id && (
              <>
                Bot ID <code className="text-zinc-400">{status.bot_id}</code> ·{' '}
              </>
            )}
            Token <code className="text-zinc-400">{status.token_hint ?? '—'}</code>
          </div>
          {detail && <div className="text-xs text-amber-300/80 break-words">{detail}</div>}
        </div>
        {!formOpen && (
          <button
            onClick={() => {
              setNotice(null);
              setOpen(true);
            }}
            className="shrink-0 px-3 py-1.5 border border-zinc-700 bg-zinc-900 hover:bg-zinc-800 rounded text-xs font-medium"
          >
            Replace token
          </button>
        )}
      </div>

      {notice && (
        <div className="rounded border border-emerald-900/60 bg-emerald-950/30 text-emerald-200 px-3 py-2 text-xs space-y-2">
          <div>{notice.text}</div>
          {notice.startUrl && (
            <a href={notice.startUrl} target="_blank" rel="noreferrer" className="underline">
              Open the new bot and press Start →
            </a>
          )}
        </div>
      )}

      {formOpen && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit(false);
          }}
          className="space-y-3 border-t border-zinc-800 pt-4"
        >
          <p className="text-zinc-400 text-xs">
            Get a new token from{' '}
            <a
              href="https://t.me/BotFather"
              target="_blank"
              rel="noreferrer"
              className="underline hover:text-zinc-200"
            >
              @BotFather
            </a>{' '}
            (/mybots → your bot → API Token → Revoke current token) and paste it here. This page
            never shows it again. Your chat link, group links and conversations are kept.
          </p>
          <div className="flex gap-2 flex-wrap">
            <input
              type="password"
              autoComplete="off"
              autoFocus={open}
              value={token}
              onChange={(e) => {
                setToken(e.target.value);
                setPendingSwitch(null);
              }}
              disabled={busy}
              placeholder="paste the new bot token…"
              aria-label="New bot token"
              className="flex-1 min-w-[220px] bg-zinc-950 border border-zinc-700 rounded px-3 py-2 text-xs font-mono text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-blue-600"
            />
            {!pendingSwitch && (
              <button
                type="submit"
                disabled={busy || !token.trim()}
                className="px-4 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed rounded text-xs font-medium"
              >
                {busy ? 'Checking…' : 'Replace token'}
              </button>
            )}
            {h !== 'rejected' && (
              <button
                type="button"
                onClick={close}
                disabled={busy}
                className="px-3 py-2 border border-zinc-700 bg-zinc-900 hover:bg-zinc-800 rounded text-xs font-medium disabled:opacity-50"
              >
                Cancel
              </button>
            )}
          </div>

          {pendingSwitch && (
            <div className="rounded border border-amber-900/60 bg-amber-950/30 text-amber-100 px-3 py-3 text-xs space-y-2">
              <div className="font-medium">
                This token belongs to a different bot: @{pendingSwitch.username}, not {botName(status)}.
              </div>
              <div className="text-amber-200/70">
                Nothing has changed yet. If you only revoked the token, you copied it from another
                bot — paste the right one. Switching bots keeps your chat link, group links and
                conversations. You message the new bot from then on (press Start on it first) and
                have to add it to your linked groups. Messages already waiting for that bot are
                skipped.
              </div>
              <button
                type="button"
                onClick={() => submit(true)}
                disabled={busy}
                className="px-3 py-1.5 bg-amber-600 hover:bg-amber-500 text-white rounded text-xs font-medium disabled:opacity-50"
              >
                {busy ? 'Switching…' : `Switch the relay to @${pendingSwitch.username}`}
              </button>
            </div>
          )}

          {error && <p className="text-red-400 text-xs">{error}</p>}
        </form>
      )}
    </div>
  );
}
