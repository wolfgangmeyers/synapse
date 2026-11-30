import { test, expect } from '@playwright/test';
import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocatePort } from './harness';
import { fixture, type Fixture, model, sse, delta, grounding } from './codex-search-harness';
let f: Fixture | undefined;
test.describe('Embedded codex_search — SPEC-SEARCH-001', () => {
  test.setTimeout(120000);
  test.afterEach(async () => { if (f) { const violations = [...f.violations]; const current = f; f = undefined; await current.close(); expect(violations).toEqual([]); } });
  for (const role of ['root', 'worker']) test(`researches as ${role} and persists answer and citations`, async ({ page }) => {
    f = await fixture({ root: role === 'root' }); await f.open(page); await f.turn(page);
    expect(f.rows("SELECT role FROM embedded_sessions WHERE agent_id='search-agent' AND current=1")[0].role).toBe(role);
    expect(f.requests.at(-2).tools.some((t: any) => t.name === 'codex_search')).toBe(true);
    expect(f.searches).toHaveLength(1);
    expect(f.searches[0]).toMatchObject({ store: false, stream: true, tools: [{ type: 'web_search' }], include: ['web_search_call.results'], input: [{ role: 'user', content: [{ type: 'text', text: 'research' }] }] });
    expect(f.output).toContain('Grounded answer.');
    expect(f.toolEvents.map(event => event.type)).toEqual(['tool_execution_update', 'tool_execution_end']);
    expect(f.toolEvents[0].partialResult).toMatchObject({ Details: { status: 'searching', query: 'research' } });
    expect(f.toolEvents[1].toolCallId).toBe(f.toolEvents[0].toolCallId);
    expect(JSON.parse(await readFile(join(f.router.root, 'managed-home/.pi/agent/auth.json'), 'utf8')).google).toEqual({ type: 'api_key', key: 'other-provider-test-secret' });
    await f.reload(page);
    await expect(page.getByRole('link', { name: 'Evidence', exact: true }).last()).toHaveAttribute('href', 'https://evidence.invalid/source');
  });
  for (const [name, override] of [['unset', undefined], ['empty', ''], ['spaces', '   '], ['tabs/newlines', '\t\n']] as const)
    test(`selects default search model: ${name}`, async ({ page }) => {
      f = await fixture({ override }); await f.open(page); await f.turn(page);
      expect(f.searches.map(r => r.model)).toEqual(['gpt-6.1-terra']); await f.reload(page);
      await expect(page.getByRole('link', { name: 'Evidence', exact: true }).last()).toBeVisible();
    });
  for (const name of ['default', 'padded override']) test(`keeps Sol conversation independent of search model: ${name}`, async ({ page }) => {
    f = await fixture({ override: name === 'default' ? undefined : '  fixture-search-model \t' }); await f.open(page); await f.turn(page);
    expect(f.searches.map(r => r.model)).toEqual([name === 'default' ? 'gpt-6.1-terra' : 'fixture-search-model']);
    expect(f.requests.map(r => r.model)).toEqual([model.id, model.id]);
    expect(f.rows("SELECT selected_model_id FROM managed_agents WHERE agent_id='search-agent'")[0].selected_model_id).toBe(model.id);
    await f.reload(page); await expect(page.getByRole('link', { name: 'Evidence', exact: true }).last()).toBeVisible();
  });
  for (const name of ['default', 'override']) test(`surfaces selected search model rejection once: ${name}`, async ({ page }) => {
    f = await fixture({ override: name === 'override' ? ' rejected-model ' : undefined }); f.setReply({ status: 403, body: 'selected model unavailable' });
    await f.open(page); await f.turn(page);
    expect(f.searches.map(r => r.model)).toEqual([name === 'default' ? 'gpt-6.1-terra' : 'rejected-model']);
    expect(f.output).toContain('codex search api error (403): selected model unavailable'); await f.reload(page);
    await expect(page.getByText('selected model unavailable', { exact: false }).last()).toBeVisible();
  });
  for (const [name, args] of [['empty', { query: '' }], ['spaces', { query: '   ' }], ['tabs/newlines', { query: '\t\n' }], ['missing', {}], ['wrong type', { query: { invalid: true } }], ['unknown property', { query: 'valid', unknown: true }], ['instruction object', { query: 'valid', instruction: { invalid: true } }], ['urls object', { query: 'valid', urls: { invalid: true } }], ['url element object', { query: 'valid', urls: [{ invalid: true }] }]] as const)
    test(`rejects search query before HTTP: ${name}`, async ({ page }) => {
      f = await fixture(); await f.open(page); await f.turn(page, { args }); expect(f.searches).toHaveLength(0);
      expect(f.toolEvents.filter(event => event.type === 'tool_execution_update')).toEqual([]);
      expect(f.output).toMatch(['empty', 'spaces', 'tabs/newlines'].includes(name) ? /query argument must be a non-empty string/ : /valid|schema|unknown|property|query|additional/i);
    });
  for (const [name, args, text] of [
    ['padded fields', { query: ' q ', instruction: ' focus ', urls: [' https://a.invalid ', ' ', 'https://a.invalid', ' https://b.invalid '] }, 'q\n\nInstruction: focus\n\nReference URLs:\nhttps://a.invalid\nhttps://a.invalid\nhttps://b.invalid'],
    ['omitted fields', { query: ' q ' }, 'q'], ['blank fields', { query: ' q ', instruction: ' \t ', urls: ['', ' '] }, 'q'],
  ] as const) test(`forwards search context: ${name}`, async ({ page }) => {
    f = await fixture(); await f.open(page); await f.turn(page, { args }); expect(f.searches[0].input[0].content[0].text).toBe(text);
  });
  test('deduplicates streamed search grounding and persists citations', async ({ page }) => {
    const laterStreamed = { type: 'web_search_call', action: { query: ' z later streamed query ', sources: [
      { title: 'Duplicate fallback', url: ' https://evidence.invalid/fallback ' },
      { title: 'Streamed evidence', url: 'https://evidence.invalid/streamed' },
    ] } };
    const completedOnly = { type: 'web_search_call', action: { query: ' a completed query ', sources: [
      { title: 'Duplicate streamed evidence', url: 'https://evidence.invalid/streamed' },
      { title: 'Duplicate evidence', url: 'https://evidence.invalid/source' },
      { title: 'Completed evidence', url: 'https://evidence.invalid/completed' },
    ] } };
    f = await fixture();
    f.setReply({ body: sse(delta(' Grounded '), delta('answer. '),
      { type: 'response.output_item.done', item: grounding },
      { type: 'response.output_item.done', item: laterStreamed },
      { type: 'response.completed', response: { output: [completedOnly, laterStreamed, grounding] } },
    ) });
    await f.open(page); await f.turn(page);
    expect(f.output).toBe('Grounded answer.\n\n### Sources\n- [Evidence](https://evidence.invalid/source)\n- [https://evidence.invalid/fallback](https://evidence.invalid/fallback)\n- [Streamed evidence](https://evidence.invalid/streamed)\n- [Completed evidence](https://evidence.invalid/completed)\n\n*Search queries: grounded query, z later streamed query, a completed query*');
    await f.reload(page);
    for (const [name, path] of [['Evidence', 'source'], ['https://evidence.invalid/fallback', 'fallback'], ['Streamed evidence', 'streamed'], ['Completed evidence', 'completed']]) {
      const citation = page.getByRole('link', { name, exact: true }).last();
      await expect(citation).toBeVisible();
      await expect(citation).toHaveAttribute('href', `https://evidence.invalid/${path}`);
    }
    await expect(page.getByText('Search queries: grounded query, z later streamed query, a completed query', { exact: true }).last()).toBeVisible();
  });
  test('collects grounding from completed output without item-done events', async ({ page }) => {
    f = await fixture(); f.setReply({ body: sse(delta('Completed grounding'), { type: 'response.completed', response: { output: [grounding] } }) });
    await f.open(page); await f.turn(page); expect(f.output).toContain('[Evidence](https://evidence.invalid/source)');
    expect(f.output).toContain('*Search queries: grounded query*'); await f.reload(page);
    await expect(page.getByRole('link', { name: 'Evidence', exact: true }).last()).toBeVisible();
  });
  for (const [name, body, expected] of [
    ['empty', '', 'No search results returned.'],
    ['malformed mixed', 'event: ignored\n\ndata: {bad\n\n' + sse(delta('valid')), 'valid'],
    ['ignored events', 'data:\n\ndata: [DONE]\n\n' + sse({ type: 'response.failed', error: 'ignored' }, { type: 'error', message: 'ignored' }), 'No search results returned.'],
    ['completed-text-only', sse({ type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'output_text', text: 'not a delta' }] }] } }), 'No search results returned.'],
    ['sources-only', sse({ type: 'response.output_item.done', item: grounding }), 'No search results returned.\n\n### Sources'],
    ['EOF without completion', sse(delta('EOF answer')), 'EOF answer'],
  ]) test(`handles sparse search SSE: ${name}`, async ({ page }) => {
    f = await fixture(); f.setReply({ body }); await f.open(page); await f.turn(page); expect(f.output).toContain(expected); expect(f.searches).toHaveLength(1);
  });
  for (const [status, expected] of [[401, 'Codex auth unauthorized (401)'], [429, 'Codex rate limit exceeded (429)'], [403, 'codex search api error (403): fixture denial'], [500, 'codex search api error (500): fixture denial']] as const)
    test(`surfaces search HTTP failure without retry: ${status}`, async ({ page }) => {
      f = await fixture(); f.setReply({ status, body: 'fixture denial' }); await f.open(page); await f.turn(page);
      expect(f.output).toContain('Error performing Codex search: ' + expected); expect(f.searches).toHaveLength(1);
    });
  for (const name of ['connection refused', 'broken body', 'oversized SSE line']) test(`aborts failed search transport: ${name}`, async ({ page }) => {
    f = await fixture(name === 'connection refused' ? { searchEndpoint: `http://127.0.0.1:${await allocatePort()}/search` } : {});
    f.setReply(name === 'broken body' ? { broken: true } : { body: 'data: ' + 'x'.repeat(70000) + '\n\n' });
    await f.open(page); await f.turn(page); expect(f.output).toContain(name === 'connection refused' ? 'performing codex search request' : 'reading response sse stream');
    expect(f.output).not.toContain('partial must not survive'); expect(f.searches).toHaveLength(name === 'connection refused' ? 0 : 1);
  });
  for (const name of ['absent', 'malformed', 'unrecognized']) test(`keeps conversation usable without search auth: ${name}`, async ({ page }) => {
    f = await fixture({ auth: false });
    const path = join(f.router.root, 'managed-home/.pi/agent/auth.json');

    if (name === 'unrecognized') await f.authEdit(a => ({ ...a, openai: { type: 'api_key', key: 'not-search-auth' } }));
    await f.open(page); if (name === 'malformed') await writeFile(path, '{bad'); await f.turn(page, { answer: 'Conversation remains usable' });
    expect(f.requests[0].tools.some((t: any) => t.name === 'codex_search')).toBe(false); expect(f.searches).toHaveLength(0);
  });
  test('surfaces credential loss after search advertisement', async ({ page }) => {
    f = await fixture(); await f.open(page); await f.turn(page, { args: { query: 'valid' }, beforeCall: () => f!.authEdit(a => { delete a['openai-codex']; return a; }) });
    expect(f.requests.at(-2).tools.some((t: any) => t.name === 'codex_search')).toBe(true);
    expect(f.output).toContain('No OpenAI/Codex credentials found. Run /login openai-codex or authenticate with Codex CLI.'); expect(f.searches).toHaveLength(0);
  });
  test('aborts failed search transport: cancellation', async ({ page }) => {
    f = await fixture(); f.setReply({ hold: true }); await f.open(page);
    await f.beginTurn(page);
    await expect.poll(() => f!.searches.length).toBe(1);
    const interrupted = page.waitForResponse(r => r.url().endsWith('/v1/managed-agents/search-agent/interrupt') && r.request().method() === 'POST');
    await page.getByRole('button', { name: 'Interrupt worker', exact: true }).click();
    expect((await interrupted).ok()).toBe(true);
    await expect.poll(() => f!.disconnected, { timeout: 10000 }).toBe(true);
    expect(f.searches).toHaveLength(1);
    expect(f.output).not.toContain('Grounded answer.');
    await expect(page.getByText('Grounded answer.', { exact: true })).toHaveCount(0);
    expect(f.violations).toEqual([]);
  });
  test('bounds and releases search fixture resources', async ({ page }) => {
    f = await fixture(); await f.open(page); await f.turn(page);
    const current = f;
    const urls = [current.router.httpUrl, current.proxy.url, current.frontend.url];
    const root = current.router.root;
    expect(current.requests.length).toBeLessThanOrEqual(128);
    expect(current.searches.length).toBeLessThanOrEqual(128);
    expect(current.violations).toEqual([]);
    await current.close(); f = undefined;
    expect(current.requests).toHaveLength(0); expect(current.searches).toHaveLength(0);
    await expect(access(root)).rejects.toThrow();
    expect(current.frontend.server.listening).toBe(false);
    expect(current.router.process.exitCode !== null || current.router.process.signalCode !== null).toBe(true);
    expect(current.proxy.process.exitCode !== null || current.proxy.process.signalCode !== null).toBe(true);
    for (const url of urls) await expect(fetch(url, { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
  });

});
