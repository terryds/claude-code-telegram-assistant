import { afterEach, describe, expect, test } from 'bun:test';
import {
  cancelClaudeLogin,
  claudeLoginStatus,
  extractAuthorizeUrl,
  redactAuthUrls,
  startClaudeLogin,
} from './claude-login.ts';

const LEGACY = 'https://claude.ai/oauth/authorize?client_id=example&state=example';
const OPAQUE = 'https://claude.ai/oauth/authorize?example-Opaque_token123';
const line = (url: string) => `If the browser didn't open, visit: ${url}\r\n`;

describe('extractAuthorizeUrl', () => {
  test('accepts the legacy client_id/state format', () => {
    expect(extractAuthorizeUrl(line(LEGACY))).toBe(LEGACY);
  });

  test('accepts the opaque query-token format (no state=)', () => {
    expect(extractAuthorizeUrl(line(OPAQUE))).toBe(OPAQUE);
  });

  test('returns the URL exactly as printed, without re-serializing it', () => {
    const odd = 'https://claude.ai/oauth/authorize?scope=a+b%20c&redirect_uri=http://x/y&A=B';
    expect(extractAuthorizeUrl(line(odd))).toBe(odd);
  });

  test('accepts the other Claude OAuth hosts and the /cai path', () => {
    for (const url of [
      'https://claude.com/cai/oauth/authorize?tok',
      'https://platform.claude.com/oauth/authorize?tok',
      'https://console.anthropic.com/oauth/authorize?tok',
    ]) {
      expect(extractAuthorizeUrl(line(url))).toBe(url);
    }
  });

  test('strips terminal escapes, including an OSC-8 hyperlink wrapper', () => {
    const wrapped =
      `\x1b[2K\x1b[1mvisit:\x1b[22m \x1b]8;;${OPAQUE}\x07\x1b[34m${OPAQUE}\x1b[39m\x1b]8;;\x07\r\n`;
    expect(extractAuthorizeUrl(wrapped)).toBe(OPAQUE);
  });

  test('rejects an incomplete line (no newline yet), then accepts it once complete', () => {
    const partial = `visit: ${OPAQUE}`;
    expect(extractAuthorizeUrl(partial)).toBeNull();
    expect(extractAuthorizeUrl(partial.slice(0, -5))).toBeNull();
    expect(extractAuthorizeUrl(partial + '\n')).toBe(OPAQUE);
  });

  test('rejects an empty query', () => {
    expect(extractAuthorizeUrl(line('https://claude.ai/oauth/authorize'))).toBeNull();
    expect(extractAuthorizeUrl(line('https://claude.ai/oauth/authorize?'))).toBeNull();
  });

  test('rejects unrelated hosts, look-alikes, plain http and other paths', () => {
    for (const url of [
      'https://example.com/oauth/authorize?state=x',
      'https://claude.ai.evil.com/oauth/authorize?state=x',
      'https://evilclaude.ai/oauth/authorize?state=x',
      'https://claude.ai@evil.com/oauth/authorize?state=x',
      'https://evil.com/?next=https://claude.ai/oauth/authorize?state=x',
      'http://claude.ai/oauth/authorize?state=x',
      'https://claude.ai:8443/oauth/authorize?state=x',
      'https://claude.ai/oauth/authorize/extra?state=x',
      'https://claude.ai/login?state=x',
    ]) {
      expect(extractAuthorizeUrl(line(url))).toBeNull();
    }
  });

  test('skips an unrelated URL printed before the real one', () => {
    const out = `Docs: https://docs.example.com/help?x=1\n${line(OPAQUE)}`;
    expect(extractAuthorizeUrl(out)).toBe(OPAQUE);
  });
});

describe('redactAuthUrls', () => {
  test('removes complete and partially-flushed authorize URLs', () => {
    for (const text of [`visit: ${LEGACY}\nmore`, `visit: ${OPAQUE}`, `x ${OPAQUE.slice(0, -6)}`]) {
      const out = redactAuthUrls(text);
      expect(out).toContain('[authorization URL redacted]');
      expect(out).not.toContain('oauth/authorize');
      expect(out).not.toContain('example');
    }
  });
});

// Fake "CLIs" — plain shell, never the real `claude auth login`.
const SILENT = ['sh', '-c', 'sleep 30'];
const prints = (text: string) => ['sh', '-c', `printf '%s\\n' "${text}"; sleep 30`];

describe('startClaudeLogin', () => {
  afterEach(() => cancelClaudeLogin());

  test('a superseded attempt bows out without killing the newer one', async () => {
    const first = startClaudeLogin(SILENT).then(
      () => null,
      (e: Error) => e
    );
    const second = await startClaudeLogin(prints(`visit: ${OPAQUE}`));
    expect(second.url).toBe(OPAQUE);

    const firstErr = await first;
    expect(firstErr).toBeInstanceOf(Error);
    expect(firstErr!.message).toMatch(/canceled or replaced/);
    // The old attempt's cleanup must not have torn down the new session.
    await Bun.sleep(300);
    expect(claudeLoginStatus().state).toBe('awaiting');
  });

  test('a canceled attempt exits promptly and leaves no session', async () => {
    const attempt = startClaudeLogin(SILENT).then(
      () => null,
      (e: Error) => e
    );
    await Bun.sleep(50);
    cancelClaudeLogin();
    const e = await attempt;
    expect(e!.message).toMatch(/canceled or replaced/);
    expect(claudeLoginStatus().state).toBe('idle');
  });

  test('errors never include the authorization URL', async () => {
    // Prints a URL we refuse (wrong host) and exits — the failure message
    // quotes the CLI output, which must come back redacted.
    const bad = 'https://example.com/oauth/authorize?state=SECRETSTATE';
    const e = await startClaudeLogin(['sh', '-c', `echo "visit: ${bad}"`]).then(
      () => null,
      (x: Error) => x
    );
    expect(e).toBeInstanceOf(Error);
    expect(e!.message).toContain('[authorization URL redacted]');
    expect(e!.message).not.toContain('SECRETSTATE');
  });
});
