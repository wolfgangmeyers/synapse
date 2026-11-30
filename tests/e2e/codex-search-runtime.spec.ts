import { test, expect } from '@playwright/test';
import { fixture, type Fixture } from './codex-search-harness';
import { runtimeOverlay } from './codex-search-runtime-overlay';
import { DatabaseSync } from 'node:sqlite';

// Bound real SQLite lock waiting; do not retry mutations or add timing sleeps.
function mutate(sql: string) {
  const db = new DatabaseSync(f!.router.databasePath);
  try { db.exec('PRAGMA busy_timeout=5000'); db.exec(sql); } finally { db.close(); }
}

let f: Fixture | undefined;
let overlay: Awaited<ReturnType<typeof runtimeOverlay>> | undefined;
test.describe('Embedded codex_search runtime — SEARCH-002 / SEARCH-014', () => {
  test.setTimeout(120_000);
  test.afterEach(async () => {
    const current = f; f = undefined;
    const control = overlay; overlay = undefined;
    try {
      if (current) { const violations = [...current.violations]; await current.close(); expect(violations).toEqual([]); }
    } finally {
      if (control) { await control.close(); expect(control.errors).toEqual([]); }
    }
  });

  test('enforces search authority: subagent availability', async ({ page }) => {
    f = await fixture(); await f.open(page);
    // Construct the next real session toolset with a persisted subagent role.
    // This isolates role availability; it does not claim child-launch coverage.
    mutate("UPDATE embedded_sessions SET role='subagent' WHERE agent_id='search-agent' AND current=1");
    expect(f.rows("SELECT role FROM embedded_sessions WHERE agent_id='search-agent' AND current=1")).toMatchObject([{ role: 'subagent' }]);
    await f.turn(page, { answer: 'Subagent conversation remains usable' });
    expect(f.requests).toHaveLength(1);
    expect((f.requests[0].tools ?? []).some((tool: any) => tool.name === 'codex_search')).toBe(false);
    expect(f.searches).toHaveLength(0);
  });

  test('discovers search defaults and workflow inventory without overwriting configuration', async ({ page }) => {
    f = await fixture(); await f.open(page);
    const browserAPI = async (path: string, body?: object) => page.evaluate(async ({ url, body }) => {
      const response = await fetch(url, { credentials: 'omit', ...(body ? { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
      if (!response.ok) throw Error(`Browser discovery API ${response.status}`);
      return response.json();
    }, { url: f!.proxy.url + path, body });
    const defaults = await browserAPI('/v1/settings/tools');
    expect(defaults.tools.find((tool: any) => tool.tool_name === 'codex_search')).toMatchObject({ enabled: true, category: 'Knowledge Base & Search' });
    const inventory = await browserAPI('/v1/workflow-tools');
    expect(inventory.tools.find((tool: any) => tool.id === 'codex_search')).toMatchObject({ category: 'system' });
    await browserAPI('/v1/settings/tools', { tool_name: 'codex_search', enabled: false });
    await f.router.restart();
    const after = await browserAPI('/v1/settings/tools');
    expect(after.tools.find((tool: any) => tool.tool_name === 'codex_search')).toMatchObject({ enabled: false, category: 'Knowledge Base & Search' });
  });

  for (const kind of ['changed role', 'stale owner', 'store failure'] as const) {
    test(`enforces search authority: ${kind}`, async ({ page }) => {
      overlay = await runtimeOverlay();
      f = await fixture({ overlayReplacements: overlay.replacements }); await f.open(page);
      const original = f.rows("SELECT role,owner_id FROM embedded_sessions WHERE agent_id='search-agent' AND current=1")[0];
      let altered = false;
      const restore = () => {
        if (!altered) return;
        if (kind === 'store failure') mutate('ALTER TABLE search_runtime_hidden_sessions RENAME TO embedded_sessions');
        else if (kind === 'changed role') mutate(`UPDATE embedded_sessions SET role='${String(original.role).replaceAll("'", "''")}' WHERE agent_id='search-agent' AND current=1`);
        else mutate(`UPDATE embedded_sessions SET owner_id=${original.owner_id == null ? 'NULL' : "'" + String(original.owner_id).replaceAll("'", "''") + "'"} WHERE agent_id='search-agent' AND current=1`);
        altered = false;
      };
      overlay.arm(() => {
        if (kind === 'store failure') mutate('ALTER TABLE embedded_sessions RENAME TO search_runtime_hidden_sessions');
        else mutate(`UPDATE embedded_sessions SET ${kind === 'changed role' ? "role='subagent'" : "owner_id='search-runtime-stale-owner'"} WHERE agent_id='search-agent' AND current=1`);
        altered = true;
      }, restore);
      try {
        await f.turn(page);
      } finally { restore(); }
      expect(overlay.visits).toEqual(['/enter', '/exit']);
      expect(f.requests.at(-2).tools.some((tool: any) => tool.name === 'codex_search')).toBe(true);
      expect(f.output).toContain(kind === 'changed role' ? 'codex_search requires embedded root or worker' : kind === 'stale owner' ? 'stale embedded owner' : 'no such table: embedded_sessions');
      expect(f.output).not.toContain('Grounded answer.');
      expect(f.searches).toHaveLength(0);
      // Exit restored state before real result persistence and model continuation.
      expect(f.rows("SELECT role,owner_id FROM embedded_sessions WHERE agent_id='search-agent' AND current=1")[0]).toEqual(original);
      await f.reload(page);
      await expect(page.getByText(kind === 'changed role' ? 'codex_search requires embedded root or worker' : kind === 'stale owner' ? 'stale embedded owner' : 'no such table: embedded_sessions', { exact: false }).last()).toBeVisible();
    });
  }
});
