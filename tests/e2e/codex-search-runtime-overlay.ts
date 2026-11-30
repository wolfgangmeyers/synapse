import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** Synchronous external barriers, not replacement tool/store implementations.
 * Entry runs immediately before the real RenewEmbeddedOwner; deferred exit restores
 * disposable SQLite before the Go tool returns to continuation/result persistence.
 * Fail closed on source drift, unexpected traffic, or callback errors.
 */
export async function runtimeOverlay() {
  const root = await mkdtemp(join(tmpdir(), 'search-runtime-overlay-'));
  const errors: string[] = [];
  const visits: string[] = [];
  let enter: () => void = () => { throw Error('unarmed search entry'); };
  let exit: () => void = () => { throw Error('unarmed search exit'); };
  const server = createServer((req, res) => {
    try {
      if (req.method !== 'GET' || visits.length >= 2 || req.url !== (visits.length === 0 ? '/enter' : '/exit')) throw Error('unexpected runtime barrier request');
      visits.push(req.url);
      (req.url === '/enter' ? enter : exit)();
      res.writeHead(204); res.end();
    } catch (error) { errors.push(String(error)); res.writeHead(500); res.end(); }
  });
  try {
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('missing barrier address');
    const origin = `http://127.0.0.1:${address.port}`;
    const source = resolve(import.meta.dirname, '../../router-proxy/internal/managed/embedded_codex_search.go');
    let text = await readFile(source, 'utf8');
    const anchor = '\t\tExecute: func(callCtx context.Context, id string, args map[string]any, update agent.ToolUpdateFunc) (agent.AgentToolResult, error) {\n';
    if (text.split(anchor).length !== 2) throw Error('runtime overlay requires exactly one search Execute anchor');
    // A short explicit timeout bounds teardown on control failure. A barrier failure
    // panics instead of masquerading as an expected authority denial.
    const barrier = (path: string) => `func() {\n\t\t\t\tc := &http.Client{Timeout: 10 * time.Second}\n\t\t\t\tr, e := c.Get(${JSON.stringify(origin + path)})\n\t\t\t\tif e != nil { panic(e) }; r.Body.Close(); if r.StatusCode != 204 { panic("search runtime barrier failed") }\n\t\t\t}`;
    text = text.replace(anchor, () => anchor + `\t\t\t${barrier('/enter')}()\n\t\t\tdefer ${barrier('/exit')}()\n`);
    const destination = join(root, 'search.go');
    await writeFile(destination, text, { mode: 0o600 });
    return {
      replacements: { [source]: destination }, visits, errors,
      arm(onEnter: () => void, onExit: () => void) { enter = onEnter; exit = onExit; },
      async close() {
        server.closeAllConnections();
        await new Promise<void>(r => server.close(() => r()));
        await rm(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    server.closeAllConnections(); server.close();
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}
