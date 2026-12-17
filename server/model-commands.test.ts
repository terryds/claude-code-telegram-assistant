import { describe, expect, test } from 'bun:test';
import type { SettingsSync } from './claude-settings.ts';
import { isModelName } from './engine.ts';
import { effortCommand, modelCommand, type ModelSettings } from './model-commands.ts';

const synced: SettingsSync = { ok: true, path: '/h/.claude/settings.json' };
const notSynced: SettingsSync = { ok: false, path: '/h/.claude/settings.json', error: 'no <access>' };

function memorySettings(model: string | null = null, effort: string | null = null, sync = synced) {
  const state = { model, effort };
  const settings: ModelSettings = {
    getModel: () => state.model,
    setModel: (m) => { state.model = m || null; return sync; },
    getEffort: () => state.effort,
    setEffort: (e) => { state.effort = e || null; },
  };
  return { state, settings };
}

describe('/model', () => {
  test('with no argument shows the model and effort, and changes nothing', () => {
    const { state, settings } = memorySettings('opus', 'high');
    const reply = modelCommand('', settings);
    expect(reply).toContain('<b>Model:</b> <code>opus</code>');
    expect(reply).toContain('<b>Effort:</b> <code>high</code>');
    expect(state).toEqual({ model: 'opus', effort: 'high' });

    expect(modelCommand('  ', memorySettings().settings)).toContain('<b>Model:</b> CLI default');
  });

  test('sets an alias, in lowercase', () => {
    const { state, settings } = memorySettings();
    expect(modelCommand(' Opus ', settings)).toContain('Model set to <code>opus</code>');
    expect(state.model).toBe('opus');
  });

  test('keeps a full model id exactly as typed', () => {
    for (const id of ['claude-opus-5-5', 'opus[1m]', 'us.anthropic.claude-Sonnet-5-5-v1:0']) {
      const { state, settings } = memorySettings();
      modelCommand(id, settings);
      expect(state.model).toBe(id);
    }
  });

  test('default, clear and reset clear it, and warn what applies then', () => {
    for (const word of ['default', 'clear', 'RESET']) {
      const { state, settings } = memorySettings('opus');
      const reply = modelCommand(word, settings);
      expect(reply).toContain('Model setting cleared');
      expect(reply).toContain('may be Fable');
      expect(state.model).toBeNull();
    }
  });

  test('says what the change reaches, and escapes why the settings file could not follow', () => {
    expect(modelCommand('opus', memorySettings().settings)).toContain('background jobs and terminal sessions use it too');

    const { state, settings } = memorySettings(null, null, notSynced);
    const partial = modelCommand('opus', settings);
    expect(partial).toContain('this chat only');
    expect(partial).toContain('no &lt;access&gt;');
    expect(state.model).toBe('opus');

    const cleared = modelCommand('default', settings);
    expect(cleared).toContain('still applies');
    expect(cleared).not.toContain('Fable');
  });

  test('refuses what cannot be a model, keeps the current one, and escapes the echo', () => {
    for (const bad of ['opus please', '--dangerously-skip-permissions', '<b>x</b>']) {
      const { state, settings } = memorySettings('sonnet');
      const reply = modelCommand(bad, settings);
      expect(reply).toStartWith('⚠️');
      expect(reply).not.toContain('<b>x</b>');
      expect(state.model).toBe('sonnet');
    }
  });
});

describe('/effort', () => {
  test('with no argument shows the effort and lists the levels', () => {
    const { settings } = memorySettings(null, 'xhigh');
    const reply = effortCommand('', settings);
    expect(reply).toContain('<b>Effort:</b> <code>xhigh</code>');
    for (const level of ['low', 'medium', 'high', 'xhigh', 'max']) {
      expect(reply).toContain(`/effort ${level}`);
    }
  });

  test('sets a level, whatever its case', () => {
    const { state, settings } = memorySettings();
    expect(effortCommand('HIGH', settings)).toContain('Effort set to <code>high</code>');
    expect(state.effort).toBe('high');
  });

  test('default goes back to the CLI default', () => {
    const { state, settings } = memorySettings(null, 'max');
    expect(effortCommand('default', settings)).toContain('reset to the CLI default');
    expect(state.effort).toBeNull();
  });

  test('refuses an unknown level and keeps the current one', () => {
    const { state, settings } = memorySettings(null, 'low');
    const reply = effortCommand('ultra <i>', settings);
    expect(reply).toStartWith('⚠️');
    expect(reply).toContain('ultra &lt;i&gt;');
    expect(state.effort).toBe('low');
  });
});

describe('isModelName', () => {
  test('accepts aliases, ids and provider ids', () => {
    for (const ok of [
      'opus',
      'opus[1m]',
      'claude-fable-5-2',
      'us.anthropic.claude-opus-5-5-v1:0',
      'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-5-5',
      'claude-opus-5-5@20261001',
    ]) {
      expect(isModelName(ok)).toBe(true);
    }
  });

  test('rejects flags, spaces and empty', () => {
    for (const bad of ['', '-p', '--model', 'opus please', 'a\nb', 'x'.repeat(201)]) {
      expect(isModelName(bad)).toBe(false);
    }
  });
});
