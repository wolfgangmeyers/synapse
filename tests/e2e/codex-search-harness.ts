import { expect, type Page } from '@playwright/test';
import { createServer, type ServerResponse } from 'node:http';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { createCodexSearchBuildOverlay } from './codex-search-build-fixture';
import { randomUUID } from 'node:crypto';
import { startIsolatedRouter, startRouterProxy, serveFrontendDist, type IsolatedRouter, type IsolatedProxy, type IsolatedFrontend } from './harness';

const repoRoot = resolve(import.meta.dirname, '../..');
export const model = { provider: 'openai-codex', id: 'gpt-6-sol' };
export const sse = (...events: object[]) => events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('');
export const delta = (text: string) => ({ type: 'response.output_text.delta', delta: text });
export const grounding = { type: 'web_search_call', action: { query: ' grounded query ', sources: [
  { title: ' Evidence ', url: ' https://evidence.invalid/source ' },
  { title: '', url: 'https://evidence.invalid/fallback' }, { title: 'ignored', url: ' ' },
] } };
export const grounded = sse(delta(' Grounded '), delta('answer. '), { type: 'response.output_item.done', item: grounding },
  { type: 'response.completed', response: { output: [grounding, { type: 'message', content: [{ annotations: [{ url: 'https://ignored.invalid' }] }] }] } });
type SearchReply = { status?: number; body?: string; broken?: boolean; disconnect?: boolean; hold?: boolean };
type Plan = { args?: object; answer?: string; beforeCall?: () => Promise<void> | void };

// Two independent external boundaries. Captures are fixture-local and bounded;
// auth headers are checked immediately, never retained. Unscripted calls fail closed.
export async function fixture(options: { override?: string; auth?: boolean; root?: boolean; oauthIssuerBase?: string; timeoutMs?: number; overlayReplacements?: Record<string, string>; searchEndpoint?: string; configuredPiDir?: boolean; expectedSearchAuth?: { access: string; accountId?: string }; checkSearchHeaders?: (headers: import('node:http').IncomingHttpHeaders) => void } = {}) {
  if (options.searchEndpoint) {
    const endpoint = new URL(options.searchEndpoint);
    if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || !endpoint.port || endpoint.username || endpoint.password) throw Error('Search fixture endpoint must be literal loopback HTTP');
  }
  if (options.timeoutMs && !options.oauthIssuerBase) throw Error('Accelerated search timeout requires a local OAuth overlay issuer');
  const requests: any[] = [], searches: any[] = [], violations: string[] = [];
  let plan: Plan | undefined = options.root ? { answer: 'Root bootstrap ready' } : undefined;
  let reply: SearchReply = { body: grounded };
  let pendingCall: string | undefined;
  let lastOutput = '';
  let answerNumber = 0;
  let lastAnswer = '';
  const liveAnswers: string[] = [];
  const toolEvents: any[] = [];
  let turnFrameBaseline = 0;
  let disconnected = false;
  let heldResponse: ServerResponse | undefined;
  const searchServer = createServer((req, res) => collect(req, res, async parsed => {
    if (req.method !== 'POST' || req.url !== '/search' || searches.length >= 128) throw Error('unexpected search route/count');
    if (options.checkSearchHeaders) options.checkSearchHeaders(req.headers);
    else if (req.headers.authorization !== `Bearer ${options.expectedSearchAuth?.access ?? 'search-fixture-access'}` || req.headers['chatgpt-account-id'] !== (options.expectedSearchAuth ? options.expectedSearchAuth.accountId : 'search-fixture-account')) violations.push('search credential mismatch');
    expect(req.headers['openai-beta']).toBe('responses=experimental');
    expect(req.headers.accept).toBe('text/event-stream');
    expect(req.headers['content-type']).toBe('application/json');
    searches.push(parsed);
    if (reply.hold) { heldResponse = res; res.on('close', () => { disconnected = true; }); return; }
    if (reply.disconnect) { req.socket.destroy(); return; }
    res.writeHead(reply.status ?? 200, { 'Content-Type': 'text/event-stream' });
    if (reply.broken) {
      res.write(sse(delta('partial must not survive')));
      res.flushHeaders();
      // A truncated chunked body deterministically raises a reader error.
      setImmediate(() => res.destroy()); return;
    }
    res.end(reply.body ?? grounded);
  }));
  const llmServer = createServer((req, res) => collect(req, res, async parsed => {
    if (req.method === 'POST' && req.url === '/tool-events') {
      if (toolEvents.length >= 128 || Buffer.byteLength(JSON.stringify(parsed)) > 65536) throw Error('tool event capture limit');
      toolEvents.push(parsed); res.end('{}'); return;
    }
    if (req.method !== 'POST' || req.url !== '/codex/responses' || requests.length >= 128) throw Error('unexpected conversation route/count');
    requests.push(parsed);
    const current = plan;
    if (!current) throw Error('unscripted conversation request');
    let item: any;
    if (pendingCall) {
      const outputs = parsed.input.filter((i: any) => i.type === 'function_call_output' && i.call_id === pendingCall);
      expect(outputs).toHaveLength(1);
      lastOutput = typeof outputs[0].output === 'string' ? outputs[0].output : JSON.stringify(outputs[0].output);
      // Synthesis is derived from the actual result, not a pre-canned success.
      lastAnswer = `Search receipt ${++answerNumber}\n\n${lastOutput}`;
      pendingCall = undefined;
      item = message(lastAnswer);
      plan = undefined;
    } else if (current.args) {
      await current.beforeCall?.();
      pendingCall = `call_${requests.length}`;
      item = { type: 'function_call', id: `fc_${requests.length}`, call_id: pendingCall, name: 'codex_search', arguments: JSON.stringify(current.args) };
    } else {
      lastAnswer = current.answer ?? 'Conversation remains usable';
      item = message(lastAnswer); plan = undefined;
    }
    const events: object[] = [{ type: 'response.created', response: { id: `resp_${requests.length}` } },
      { type: 'response.output_item.added', output_index: 0, item: item.type === 'function_call' ? { ...item, arguments: '' } : { ...item, content: [] } }];
    if (item.type === 'message') events.push(
      { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: lastAnswer },
      { type: 'response.output_text.done', output_index: 0, content_index: 0, text: lastAnswer });
    events.push({ type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response: { id: `resp_${requests.length}`, status: 'completed' } });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(sse(...events));
  }));
  function message(text: string) { return { type: 'message', id: `msg_${requests.length}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }; }
  function collect(req: any, res: ServerResponse, run: (body: any) => Promise<void>) {
    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk; if (Buffer.byteLength(body) > 2 * 1024 * 1024) { violations.push('body limit'); req.destroy(); } });
    req.on('end', () => { Promise.resolve().then(() => run(JSON.parse(body))).catch(error => { violations.push(String(error)); if (!res.headersSent) res.writeHead(500); res.end(); }); });
  }
  async function listen(server: typeof llmServer) {
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const a = server.address(); if (!a || typeof a === 'string') throw Error('missing port');
    return `http://127.0.0.1:${a.port}`;
  }
  const overlayRoot = await mkdtemp(join(tmpdir(), 'search-build-'));
  let router: IsolatedRouter | undefined, proxy: IsolatedProxy | undefined, frontend: IsolatedFrontend | undefined;
  const close = async () => {
    const errors: unknown[] = [];
    for (const resource of [proxy, router, frontend]) { try { await resource?.close(); } catch (e) { errors.push(e); } }
    for (const server of [searchServer, llmServer]) { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); }
    requests.length = searches.length = toolEvents.length = liveAnswers.length = 0; plan = undefined;
    await rm(overlayRoot, { recursive: true, force: true });
    if (errors.length) throw new AggregateError(errors, 'search fixture cleanup');
  };
  try {
    const endpoint = await listen(llmServer), searchEndpoint = await listen(searchServer);
    const overlayReplacements = { ...options.overlayReplacements, ...(options.oauthIssuerBase ? await createCodexSearchBuildOverlay({ repoRoot, tempRoot: overlayRoot, oauthIssuerBase: options.oauthIssuerBase, timeoutMs: options.timeoutMs }) : {}) };
    // Observe actual SDK events, not a replacement tool/update function. Production
    // has no SDK update subscriber; the disposable build forwards only search
    // lifecycle payloads to our loopback collector (no args/auth/environment).
    const sessionPath = join(repoRoot, 'router-proxy/internal/managed/embedded_session.go');
    const sessionSource = await readFile(overlayReplacements[sessionPath] ?? sessionPath, 'utf8');
    const anchor = 'runtime = &piEmbeddedRuntime{Session: session}';
    if (sessionSource.split(anchor).length !== 2) throw Error('search event observer anchor changed');
    const observedSession = sessionSource.replace(anchor, `session.Subscribe(func(_ context.Context, event agent.AgentEvent) error {
      if event.ToolName != "codex_search" { return nil }
      if event.Type != agent.EvToolExecutionUpdate && event.Type != agent.EvToolExecutionEnd { return nil }
      payload, err := json.Marshal(map[string]any{"type": event.Type, "toolCallId": event.ToolCallID, "partialResult": event.PartialResult, "result": event.Result})
      if err != nil { return err }
      client := &http.Client{Timeout: 10 * time.Second}
      response, err := client.Post(${JSON.stringify(endpoint + '/tool-events')}, "application/json", bytes.NewReader(payload))
      if err != nil { return err }; defer response.Body.Close()
      if response.StatusCode != http.StatusOK { return fmt.Errorf("search event collector status: %d", response.StatusCode) }
      return nil
    })
    ` + anchor);
    const observerPath = join(overlayRoot, 'observed-session.go');
    await writeFile(observerPath, observedSession);
    overlayReplacements[sessionPath] = observerPath;
    router = await startIsolatedRouter({ repoRoot, managed: true, testClock: false, buildOverlayFixture: overlayReplacements,
      embedded: { endpoint }, codexSearch: { endpoint: options.searchEndpoint ?? searchEndpoint + '/search', model: options.override, authenticated: options.auth !== false, configuredPiDir: options.configuredPiDir },
      ...(options.root ? { embeddedRoot: { name: 'search-agent', requestId: randomUUID(), model, instruction: 'Bootstrap root' } } : {}) });
    proxy = await startRouterProxy({ repoRoot, upstreamPort: router.port });
    frontend = await serveFrontendDist(join(repoRoot, 'web/router-ui-react/dist'));
    const f = { router, proxy, frontend, configuredAuthPath: join(router.root, options.configuredPiDir ? 'configured-pi/auth.json' : 'managed-home/.pi/agent/auth.json'), requests, searches, toolEvents, violations, close,
      get output() { return lastOutput; }, get answer() { return lastAnswer; },
      setReply(value: SearchReply) { reply = value; },
      get disconnected() { return disconnected; },
      releaseSearch() { heldResponse?.writeHead(200, { 'Content-Type': 'text/event-stream' }); heldResponse?.end(grounded); heldResponse = undefined; },
      rows(sql: string) { const db = new DatabaseSync(router!.databasePath); try { return db.prepare(sql).all(); } finally { db.close(); } },
      mutate(sql: string) { const db = new DatabaseSync(router!.databasePath); try { db.exec(sql); } finally { db.close(); } },
      async authEdit(edit: (auth: any) => any) {
        const path = join(router!.root, 'managed-home/.pi/agent/auth.json');
        await writeFile(path, JSON.stringify(edit(JSON.parse(await readFile(path, 'utf8')))), { mode: 0o600 });
      },
      async api(path: string, body?: object, method = 'POST') {
        const response = await fetch(proxy!.url + path, body === undefined ? undefined : { method, headers: { 'Content-Type': 'application/json', 'X-Request-ID': randomUUID() }, body: JSON.stringify(body) });
        expect(response.ok, await response.clone().text()).toBe(true); return response.json();
      },
      async open(page: Page) {
        page.setDefaultTimeout(10000);
        page.on('websocket', socket => {
          if (socket.url() === proxy!.url.replace('http:', 'ws:') + '/v1/ui-live') socket.on('framereceived', frame => {
            const payload = typeof frame.payload === 'string' ? frame.payload : frame.payload.toString();
            if (Buffer.byteLength(payload) > 2 * 1024 * 1024) { violations.push('live frame size limit'); return; }
            const event = JSON.parse(payload);
            if (event.type !== 'history_entry' || event.entry?.agent_id !== 'search-agent') return;
            const text = event.entry.message_content;
            if (typeof text !== 'string' || !text.startsWith('Search receipt ')) return;
            if (liveAnswers.length >= 128) { violations.push('live answer count limit'); return; }
            liveAnswers.push(text);
          });
        });
        await page.addInitScript(url => { localStorage.setItem('mecha.web.activeRouter', url); localStorage.setItem('mecha.web.routers', JSON.stringify([url])); }, proxy!.url);
        await page.goto(frontend!.url);
        await expect(page.getByRole('button', { name: 'Managed actions', exact: true })).toBeVisible();
        if (!options.root) await f.api('/v1/managed-agents', { name: 'search-agent', cwd: join(router!.root, 'work'), runtime: 'embedded', model });
        await expect(page.locator('[data-agent-id="search-agent"]')).toBeVisible();
        await page.locator('[data-agent-id="search-agent"]').click();
        if (options.root) await expect(page.getByText('Root bootstrap ready', { exact: true })).toBeVisible();
        // Conversation credential synchronization projects into this same file.
        // Seed search auth after launch, before constructing the research turn.
        if (options.configuredPiDir) {
          const path = f.configuredAuthPath;
          const auth = JSON.parse(await readFile(path, 'utf8')); delete auth['openai-codex'];
          await writeFile(path, JSON.stringify(auth), { mode: 0o600 });
        }
        await f.authEdit(a => { delete a['openai-codex']; if (options.auth !== false) a['openai-codex'] = { type: 'oauth', access: 'search-fixture-access', accountId: 'search-fixture-account', expires: 4070908800000 }; return a; });
      },
      async beginTurn(page: Page, value: Plan = { args: { query: ' research ' } }) {
        plan = value; turnFrameBaseline = liveAnswers.length;
        const composer = page.getByRole('textbox', { name: 'Message', exact: true });
        await composer.fill(`Research request ${requests.length + 1}`); await composer.press('Enter');
      },
      async turn(page: Page, value: Plan = { args: { query: ' research ' } }) {
        plan = value; const before = answerNumber; turnFrameBaseline = liveAnswers.length;
        const composer = page.getByRole('textbox', { name: 'Message', exact: true });
        await composer.fill(`Research request ${requests.length + 1}`); await composer.press('Enter');
        await expect.poll(() => plan === undefined && (!value.args || answerNumber > before), { timeout: 20000 }).toBe(true);
        await expect(page.getByText(value.args ? `Search receipt ${answerNumber}` : lastAnswer, { exact: false }).last()).toBeVisible();
        if (value.args) await expect.poll(() => liveAnswers.slice(turnFrameBaseline), { message: 'current research answer over real browser WebSocket through proxy' }).toContain(lastAnswer);
        // SQLite proves synthesis was persisted by the real runtime.
        await expect.poll(() => f.rows("SELECT CAST(body AS TEXT) AS body FROM embedded_entries WHERE agent_id='search-agent' AND kind='assistant'").flatMap(row => {
          const message = JSON.parse(String(row.body));
          return (message.content ?? []).filter((part: any) => part.type === 'text').map((part: any) => part.text);
        })).toContain(lastAnswer);
      },
      async reload(page: Page) {
        await page.reload(); await page.locator('[data-agent-id="search-agent"]').click();
        await expect(page.getByText(`Search receipt ${answerNumber}`, { exact: false }).last()).toBeVisible();
        // The fixture's synthesis is plain text before the Markdown grounding
        // footer. Check its rendered content after a real document reload too.
        const synthesis = lastOutput.split(/\n\n(?:### Sources|\*Search queries:)/)[0].trim();
        await expect(page.getByText(synthesis, { exact: false }).last()).toBeVisible();
        // Compare full text in decoded persisted bodies: Markdown remains exact,
        // including synthesis, sources and queries, rather than just receipt ID.
        const bodies = f.rows("SELECT kind, CAST(body AS TEXT) AS body FROM embedded_entries WHERE agent_id='search-agent' ORDER BY seq");
        const texts = (kind: string) => bodies.filter(row => row.kind === kind).flatMap(row => {
          const message = JSON.parse(String(row.body));
          return (message.content ?? []).filter((part: any) => part.type === 'text').map((part: any) => part.text);
        });
        expect(texts('assistant')).toContain(lastAnswer);
        expect(texts('toolResult')).toContain(lastOutput);
      },
    };
    return f;
  } catch (error) { await close(); throw error; }
}
export type Fixture = Awaited<ReturnType<typeof fixture>>;
