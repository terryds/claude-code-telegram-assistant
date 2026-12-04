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

/** Where the settings are read and written; swapped out in tests. */
export type ModelSettings = {
  getModel: () => string | null;
  setModel: (model: string) => void;
  getEffort: () => string | null;
  setEffort: (effort: string) => void;
};

const savedSettings: ModelSettings = { getModel, setModel, getEffort, setEffort };

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const code = (s: string) => `<code>${escapeHtml(s)}</code>`;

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
      '<i>Takes effect from the next message — the conversation is kept. See /effort for the reasoning effort.</i>',
    ].join('\n');
  }
  if (isClear(value.toLowerCase())) {
    settings.setModel('');
    return '✅ <b>Model reset to the CLI default.</b>';
  }
  if (!isModelName(value)) {
    return `⚠️ ${code(value)} doesn't look like a model. Use an alias (${MODEL_ALIASES.map(code).join(', ')}), a full model id, or <code>default</code>.`;
  }
  // Aliases are lowercase; a full id is kept exactly as typed.
  const lower = value.toLowerCase();
  const model = (MODEL_ALIASES as readonly string[]).includes(lower) ? lower : value;
  settings.setModel(model);
  return `✅ <b>Model set to ${code(model)}.</b> Takes effect from the next message.`;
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
