/**
 * `/model` and `/effort` — show or change the model and reasoning effort the
 * relay passes to `claude -p`. Each function takes the text after the command
 * and returns the Telegram-HTML reply; the settings live in engine.ts.
 *
 * Neither change touches sessions: the conversation carries on and the next
 * message simply runs with the new flags.
 */
import {
  EFFORT_LEVELS,
  MODEL_ALIASES,
  getEffort,
  getModel,
  isEffortLevel,
  isModelName,
  setEffort,
  setModel,
} from './engine.ts';
import type { SettingsSync } from './claude-settings.ts';

/** Where the settings are read and written; swapped out in tests. */
export type ModelSettings = {
  getModel: () => string | null;
  setModel: (model: string) => SettingsSync;
  getEffort: () => string | null;
  setEffort: (effort: string) => void;
};

const savedSettings: ModelSettings = { getModel, setModel, getEffort, setEffort };

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const code = (s: string) => `<code>${escapeHtml(s)}</code>`;

/** The reply to a model change: what now applies, and to what. */
function modelChangeReply(model: string | null, sync: SettingsSync): string {
  const failed = sync.ok ? '' : `${code(sync.path)} could not be updated (${escapeHtml(sync.error)})`;
  if (model) {
    return [
      `✅ <b>Model set to ${code(model)}.</b> Takes effect from the next message.`,
      sync.ok
        ? "Also saved as the default in this host's Claude Code settings: background jobs and terminal sessions use it too, unless they pick their own model."
        : `⚠️ This applies to this chat only. ${failed}, so background jobs that run <code>claude -p</code> keep the model they had.`,
    ].join('\n');
  }
  return [
    '✅ <b>Model setting cleared.</b>',
    sync.ok
      ? "⚠️ New conversations and background jobs now use your Claude account's default model, which <b>may be Fable</b> and use up your limits faster. To choose one yourself, send e.g. /model opus"
      : `⚠️ ${failed}, so a model set there still applies to new conversations and background jobs.`,
  ].join('\n');
}

const isClear = (v: string) => v === 'default' || v === 'clear' || v === 'reset';

export function modelCommand(arg: string, settings: ModelSettings = savedSettings): string {
  const value = arg.trim();
  if (!value) {
    const current = settings.getModel();
    const effort = settings.getEffort();
    return [
      `🧬 <b>Model:</b> ${current ? code(current) : 'CLI default'}`,
      `⚙️ <b>Effort:</b> ${effort ? code(effort) : 'CLI default'}`,
      '',
      'Change with:',
      ...MODEL_ALIASES.map((a) => `  /model ${a}`),
      '  /model &lt;full model id&gt;',
      '  /model default — let the CLI choose',
      '',
      '<i>Applies to this chat and to background jobs on this host. Takes effect from the next message — the conversation is kept. See /effort for the reasoning effort.</i>',
    ].join('\n');
  }
  if (isClear(value.toLowerCase())) {
    return modelChangeReply(null, settings.setModel(''));
  }
  if (!isModelName(value)) {
    return `⚠️ ${code(value)} doesn't look like a model. Use an alias (${MODEL_ALIASES.map(code).join(', ')}), a full model id, or <code>default</code>.`;
  }
  // Aliases are lowercase; a full id is kept exactly as typed.
  const lower = value.toLowerCase();
  const model = (MODEL_ALIASES as readonly string[]).includes(lower) ? lower : value;
  return modelChangeReply(model, settings.setModel(model));
}

export function effortCommand(arg: string, settings: ModelSettings = savedSettings): string {
  const value = arg.trim().toLowerCase();
  if (!value) {
    const current = settings.getEffort();
    return [
      `⚙️ <b>Effort:</b> ${current ? code(current) : 'CLI default'}`,
      '',
      'Change with:',
      ...EFFORT_LEVELS.map((l) => `  /effort ${l}`),
      '  /effort default — let the CLI choose',
      '',
      '<i>Takes effect from the next message — the conversation is kept.</i>',
    ].join('\n');
  }
  if (isClear(value)) {
    settings.setEffort('');
    return '✅ <b>Effort reset to the CLI default.</b>';
  }
  if (!isEffortLevel(value)) {
    return `⚠️ Unknown effort level ${code(arg.trim())}. Use one of: ${EFFORT_LEVELS.map(code).join(', ')}, or <code>default</code>.`;
  }
  settings.setEffort(value);
  return `✅ <b>Effort set to ${code(value)}.</b> Takes effect from the next message.`;
}
