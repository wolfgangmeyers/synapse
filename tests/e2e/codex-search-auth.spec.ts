import { test, expect, type Page } from '@playwright/test';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fixture, type Fixture } from './codex-search-harness';

// SEARCH-011/012/013: only disposable HOME credentials and loopback OAuth.
// Tokens are synthetic. Header comparisons are transient in the shared fixture;
// neither this issuer nor the search mock retains Authorization headers.
const accountId = 'auth-matrix-account';
const future = 4070908800;
const jwt = (exp = future, account = accountId) => `e30.${Buffer.from(JSON.stringify({ exp, 'https://api.openai.com/auth': { chatgpt_account_id: account } })).toString('base64url')}.fixture`;
const access = jwt();
const pi = (extra: object = {}) => ({ type: 'oauth', access, accountId, expires: future * 1000, ...extra });
const sentinel = { google: { type: 'api_key', key: 'offline-google-sentinel' }, unrelated: { preserved: true } };
let f: Fixture | undefined;
let issuer: Awaited<ReturnType<typeof oauth>> | undefined;

async function put(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
}
function paths() {
  if (!f) throw Error('fixture not started');
  return { homePi: join(f.router.root, 'managed-home/.pi/agent/auth.json'), codex: join(f.router.root, 'managed-home/.codex/auth.json') };
}
async function oauth() {
  let count = 0;
  let fail = false;
  let duringRefresh: (() => Promise<void>) | undefined;
  const violations: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', chunk => { body += chunk; if (Buffer.byteLength(body) > 8192) req.destroy(); });
    req.on('end', () => { void (async () => {
      if (++count > 128 || req.method !== 'POST' || req.url !== '/oauth/token') throw Error('unexpected OAuth request');
      const form = new URLSearchParams(body);
      if (form.get('grant_type') !== 'refresh_token' || form.get('refresh_token') !== 'offline-refresh' || !form.get('client_id')) throw Error('unexpected OAuth form');
      await duringRefresh?.();
      res.writeHead(fail ? 400 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(fail ? { error: 'invalid_grant' } : { access_token: access, refresh_token: 'offline-renewed', expires_in: 3600 }));
    })().catch(error => { violations.push(String(error)); res.writeHead(500); res.end(); }); });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('missing OAuth port');
  return { url: `http://127.0.0.1:${address.port}`, violations,
    get count() { return count; },
    reject() { fail = true; },
    onRefresh(callback: () => Promise<void>) { duringRefresh = callback; },
    async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}
async function start(page: Page, options: Parameters<typeof fixture>[0] = {}) {
  issuer = await oauth();
  f = await fixture({ oauthIssuerBase: issuer.url, expectedSearchAuth: { access, accountId }, ...options });
  await f.open(page);
}
async function success(page: Page) {
  await f!.turn(page);
  expect(f!.output).toContain('Grounded answer.');
  expect(f!.searches).toHaveLength(1);
  await f!.reload(page);
  await expect(page.getByRole('link', { name: 'Evidence', exact: true }).last()).toHaveAttribute('href', 'https://evidence.invalid/source');
}

test.describe('Embedded Codex search local authentication — SEARCH-011/012/013', () => {
  test.setTimeout(120000);
  test.afterEach(async () => {
    const current = f, local = issuer; f = undefined; issuer = undefined;
    const violations = [...(current?.violations ?? []), ...(local?.violations ?? [])];
    try { await current?.close(); } finally { await local?.close(); }
    expect(violations).toEqual([]);
  });

  for (const name of ['configured Pi priority', 'home Pi priority', 'home Codex', 'malformed earlier file', 'unreadable earlier file', 'record precedence', 'record precedence — Pi openai-codex before openai', 'openai fallback', 'missing account ID']) {
    test(`resolves search credential files: ${name}`, async ({ page }) => {
      await start(page, { ...(name === 'configured Pi priority' ? { configuredPiDir: true } : {}),
        ...(name === 'missing account ID' ? { expectedSearchAuth: { access: 'opaque-no-account' } } : {}) });
      const { homePi, codex } = paths();
      await put(codex, { ...sentinel, tokens: { access_token: access, account_id: accountId } });
      const wrong = pi({ access: 'wrong-lower-priority-token', accountId: 'wrong-account' });
      if (name === 'configured Pi priority') {
        await put(homePi, { ...sentinel, 'openai-codex': wrong });
        await put(f!.configuredAuthPath, { ...sentinel, 'openai-codex': pi() });
      } else if (name === 'home Pi priority') {
        await put(homePi, { ...sentinel, 'openai-codex': pi() });
        await put(codex, { tokens: { access_token: 'wrong-codex-token' } });
      } else if (name === 'home Codex') await put(homePi, sentinel);
      else if (name === 'unreadable earlier file') { await rm(homePi); await mkdir(homePi, { mode: 0o700 }); }
      else if (name === 'malformed earlier file') await put(homePi, '{malformed');
      else if (name === 'record precedence') await put(homePi, { ...sentinel, tokens: { access_token: access, account_id: accountId }, 'openai-codex': wrong, openai: wrong });
      else if (name === 'record precedence — Pi openai-codex before openai') await put(homePi, { ...sentinel, 'openai-codex': pi(), openai: wrong });
      else if (name === 'openai fallback') await put(homePi, { ...sentinel, 'openai-codex': { type: 'api_key', key: 'not-a-token' }, openai: pi() });
      else await put(homePi, { ...sentinel, 'openai-codex': { access: 'opaque-no-account' } });
      await success(page);
      expect(issuer!.count).toBe(0);
    });
  }

  for (const name of ['seconds', 'milliseconds', 'RFC3339', 'expires_at', 'JWT fallback', 'explicit expiry precedes JWT']) {
    test(`resolves search credential files: expiry formats and JWT fallback — ${name}`, async ({ page }) => {
      const token = name === 'explicit expiry precedes JWT' ? jwt(1) : name === 'JWT fallback' ? access : `opaque-${name}`;
      await start(page, { expectedSearchAuth: { access: token, accountId } });
      const expiry = name === 'seconds' ? { expires: future } : name === 'milliseconds' ? { expires: future * 1000 }
        : name === 'RFC3339' ? { expires: '2099-01-01T00:00:00Z' } : name === 'expires_at' ? { expires_at: future }
        : name === 'explicit expiry precedes JWT' ? { expires: future } : {};
      // Refresh token makes expiry decoding observable: a decoding failure hits
      // the local issuer and changes the selected access token.
      await put(paths().homePi, { ...sentinel, 'openai-codex': { access: token, ...(name === 'JWT fallback' ? {} : { accountId }), refresh: 'offline-refresh', ...expiry } });
      await success(page); expect(issuer!.count).toBe(0);
    });
  }

  for (const name of ['Pi expired', 'Codex expired', 'missing expiry', 'near expiry']) {
    test(`refreshes and persists search auth: ${name}`, async ({ page }) => {
      await start(page);
      const { homePi, codex } = paths();
      const isCodex = name === 'Codex expired';
      const path = isCodex ? codex : homePi;
      if (isCodex) await put(homePi, sentinel);
      await put(path, isCodex ? { ...sentinel, tokens: { access_token: jwt(1), refresh_token: 'offline-refresh', account_id: 'old-account', extra: 'preserved' } }
        : { ...sentinel, 'openai-codex': pi({ access: 'old-access', refresh: 'offline-refresh', accountId: 'old-account',
          expires: name === 'missing expiry' ? undefined : name === 'near expiry' ? Date.now() + 45000 : 1, extra: 'preserved' }) });
      await success(page);
      const saved = JSON.parse(await readFile(path, 'utf8'));
      expect(saved.google).toEqual(sentinel.google); expect(saved.unrelated).toEqual(sentinel.unrelated);
      expect(saved[isCodex ? 'tokens' : 'openai-codex']).toMatchObject(isCodex
        ? { access_token: access, refresh_token: 'offline-renewed', account_id: accountId, extra: 'preserved' }
        : { access, refresh: 'offline-renewed', accountId, extra: 'preserved' });
      if (isCodex) expect(saved.last_refresh).toBeTruthy();
      else expect(saved['openai-codex'].expires).toBeGreaterThan(Date.now() + 3000000);
      expect(issuer!.count).toBe(1);
      await f!.turn(page); expect(f!.searches).toHaveLength(2); expect(issuer!.count).toBe(1);
      await f!.reload(page);
    });
  }

  test('aborts failed search transport: timeout', async ({ page }) => {
    let received = 0;
    const held = createServer((req, res) => {
      if (++received > 1 || req.url !== '/held' || req.method !== 'POST') { res.writeHead(500); res.end(); return; }
      // Consume the request but deliberately send no response headers. The real
      // search client's accelerated deadline must end the request, not a timer here.
      req.resume();
    });
    await new Promise<void>(resolve => held.listen(0, '127.0.0.1', resolve));
    try {
      const address = held.address();
      if (!address || typeof address === 'string') throw Error('missing held endpoint port');
      await start(page, { searchEndpoint: `http://127.0.0.1:${address.port}/held`, timeoutMs: 250 });
      await put(paths().homePi, { ...sentinel, 'openai-codex': pi() });
      await f!.turn(page);
      expect(f!.output).toContain('performing codex search request');
      expect(f!.output).toMatch(/timeout|deadline exceeded/i);
      expect(f!.output).not.toContain('Grounded answer.');
      expect(received).toBe(1); expect(issuer!.count).toBe(0);
      await f!.reload(page);
      await expect(page.getByText('performing codex search request', { exact: false }).last()).toBeVisible();
    } finally { held.closeAllConnections(); await new Promise<void>(resolve => held.close(() => resolve())); }
  });

  test('preserves search auth edge behavior: failed refresh unknown expiry', async ({ page }) => {
    await start(page); issuer!.reject();
    await f!.turn(page, { args: { query: 'research' }, beforeCall: async () => {
      await put(paths().homePi, { ...sentinel, 'openai-codex': { access: 'opaque-unknown-expiry', refresh: 'offline-refresh', accountId } });
    } });
    expect(f!.output).toContain('No OpenAI/Codex credentials found');
    expect(f!.searches).toHaveLength(0); expect(issuer!.count).toBe(1);
    await f!.reload(page);
    await expect(page.getByText('No OpenAI/Codex credentials found', { exact: false }).last()).toBeVisible();
  });

  test('preserves search auth edge behavior: failed refresh initially expired hides availability', async ({ page }) => {
    await start(page); issuer!.reject();
    await put(paths().homePi, { ...sentinel, 'openai-codex': pi({ expires: 1, refresh: 'offline-refresh' }) });
    await f!.turn(page, { answer: 'Conversation remains usable without renewable search credentials' });
    expect(f!.requests.at(-1).tools.some((tool: any) => tool.name === 'codex_search')).toBe(false);
    expect(f!.searches).toHaveLength(0); expect(issuer!.count).toBeGreaterThanOrEqual(1);
    await page.reload(); await page.locator('[data-agent-id="search-agent"]').click();
    await expect(page.getByText('Conversation remains usable without renewable search credentials', { exact: true })).toBeVisible();
  });

  test('preserves search auth edge behavior: persistence failure unexpired', async ({ page }) => {
    const oldAccess = 'unexpired-before-failed-writeback';
    await start(page, { expectedSearchAuth: { access: oldAccess, accountId: 'unexpired-original-account' } });
    await f!.turn(page, { args: { query: 'research' }, beforeCall: async () => {
      const path = paths().homePi;
      await put(path, { ...sentinel, 'openai-codex': pi({ access: oldAccess, accountId: 'unexpired-original-account', expires: Date.now() + 45000, refresh: 'offline-refresh' }) });
      issuer!.onRefresh(async () => { await rm(path); await mkdir(path, { mode: 0o700 }); });
    } });
    expect(f!.output).toContain('Grounded answer.');
    expect(f!.searches).toHaveLength(1); expect(issuer!.count).toBe(1);
    await f!.reload(page);
    await expect(page.getByRole('link', { name: 'Evidence', exact: true }).last()).toBeVisible();
  });

  for (const name of ['failed refresh unexpired', 'failed refresh expired', 'persistence failure', 'no-refresh expired', 'no-refresh unknown expiry', 'failing first candidate']) {
    const title = name === 'failing first candidate' ? `resolves search credential files: ${name}` : `preserves search auth edge behavior: ${name}`;
    test(title, async ({ page }) => {
      await start(page, name === 'no-refresh unknown expiry' ? { expectedSearchAuth: { access: 'opaque-unknown-expiry', accountId } } : {});
      const { homePi, codex } = paths();
      if (name.startsWith('no-refresh')) {
        await put(homePi, { ...sentinel, 'openai-codex': pi({ access: name === 'no-refresh unknown expiry' ? 'opaque-unknown-expiry' : access, expires: name === 'no-refresh expired' ? 1 : undefined }) });
        f!.setReply({ status: 401, body: 'offline token rejected' });
        await f!.turn(page); expect(f!.output).toContain('Codex auth unauthorized (401)');
        expect(f!.searches).toHaveLength(1); expect(issuer!.count).toBe(0); await f!.reload(page);
        await expect(page.getByText('Codex auth unauthorized (401)', { exact: false }).last()).toBeVisible(); return;
      }
      if (name !== 'persistence failure') issuer!.reject();
      if (name === 'failed refresh unexpired') {
        await put(homePi, { ...sentinel, 'openai-codex': pi({ expires: Date.now() + 45000, refresh: 'offline-refresh' }) });
        await success(page); expect(issuer!.count).toBeGreaterThanOrEqual(1);
        expect(JSON.parse(await readFile(homePi, 'utf8'))['openai-codex'].refresh).toBe('offline-refresh'); return;
      }
      if (name === 'failing first candidate') await put(codex, { tokens: { access_token: access, account_id: accountId } });
      // Change credentials only after the real tool advertisement, exercising
      // execution-time resolution and the browser-visible continuation error.
      await f!.turn(page, { args: { query: 'research' }, beforeCall: async () => {
        await put(homePi, { ...sentinel, 'openai-codex': pi({ expires: 1, refresh: 'offline-refresh' }) });
        if (name === 'persistence failure') {
          // Resolver has read the file before OAuth. Replace its destination with
          // a directory so atomic rename fails, independent of uid/permission mode.
          issuer!.onRefresh(async () => {
            await rm(homePi);
            await mkdir(homePi, { mode: 0o700 });
          });
        }
      } });
      expect(f!.output).toContain('No OpenAI/Codex credentials found');
      expect(f!.searches).toHaveLength(0); expect(issuer!.count).toBe(1); await f!.reload(page);
      await expect(page.getByText('No OpenAI/Codex credentials found', { exact: false }).last()).toBeVisible();
    });
  }
});
