/**
 * The `model` key of Claude Code's user settings (`~/.claude/settings.json`).
 *
 * The relay passes its own model to `claude -p` as --model, but nothing else on
 * the host sees that: a scheduled job, a `bin/bg` task or a cron script running
 * plain `claude -p` gets the settings file's model or, without one, the
 * account's default — which can be a costlier model and can change without
 * anyone touching this host. So choosing a model in the relay writes it here
 * too, and every run on the host follows one choice.
 *
 * The file also holds the user's permissions and hooks, and Claude Code ignores
 * a broken one. Hence: only `model` is touched, a file we cannot parse is left
 * exactly as it is, and the replacement is atomic.
 */
import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { claudeConfigDir } from './claude-credentials.ts';

export type SettingsSync = { ok: true; path: string } | { ok: false; path: string; error: string };

function pathExists(path: string): boolean {
  // lstat, not stat: a dangling symlink is there, and must not be replaced.
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

/** Set `model` in Claude Code's user settings, or remove it (null). Never throws. */
export function writeClaudeModel(model: string | null): SettingsSync {
  const path = join(claudeConfigDir(), 'settings.json');
  let tmp: string | null = null;
  try {
    let target = path;
    let raw = '';
    let mode = 0o600;
    const exists = pathExists(path);
    if (exists) {
      // Dotfile managers symlink this file: write through to the real one.
      target = realpathSync(path);
      raw = readFileSync(target, 'utf8');
      mode = statSync(target).mode & 0o777;
    } else if (model === null) {
      return { ok: true, path };
    }

    let settings: unknown = {};
    if (raw.trim()) {
      try {
        settings = JSON.parse(raw);
      } catch {
        return { ok: false, path, error: 'the file is not valid JSON, so it was left unchanged' };
      }
    }
    if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
      return { ok: false, path, error: 'the file is not a JSON object, so it was left unchanged' };
    }

    const next = settings as Record<string, unknown>;
    if (model === null ? !('model' in next) : next.model === model) return { ok: true, path };
    if (model === null) delete next.model;
    else next.model = model;

    // rename() would replace a read-only file without complaint.
    if (exists) accessSync(target, constants.W_OK);
    mkdirSync(dirname(target), { recursive: true });
    const indent = raw.match(/^\s*\{\r?\n([ \t]+)"/)?.[1] ?? 2;
    tmp = `${target}.relay-${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, indent) + '\n', { mode });
    chmodSync(tmp, mode); // the umask may have narrowed it
    renameSync(tmp, target);
    return { ok: true, path };
  } catch (e) {
    if (tmp) rmSync(tmp, { force: true });
    return { ok: false, path, error: e instanceof Error ? e.message : String(e) };
  }
}
