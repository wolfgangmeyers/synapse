import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export interface CodexSearchBuildOverlayOptions {
  repoRoot: string;
  /** Existing disposable fixture directory; its owner must remove it at teardown. */
  tempRoot: string;
  /** Bare literal-loopback HTTP origin, without a trailing slash or token path. */
  oauthIssuerBase: string;
  /** Accelerate the real HTTP client timeout; omitted preserves production duration. */
  timeoutMs?: number;
}

function loopbackIssuer(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Codex search fixture requires a literal-loopback HTTP issuer origin");
  }
  const host = url.hostname;
  const port = Number(url.port);
  // Exact reconstruction also rejects whitespace, URL normalization, empty query/fragment,
  // userinfo, paths, and explicit default ports. No DNS or environment proxy is needed.
  if (
    url.protocol !== "http:" ||
    (host !== "127.0.0.1" && host !== "[::1]") ||
    !Number.isInteger(port) || port < 1 || port > 65535 ||
    value !== `http://${host}:${port}`
  ) {
    throw new Error("Codex search fixture requires a literal-loopback HTTP issuer origin");
  }
  return value;
}

function replaceOnce(source: string, anchor: string, replacement: string, name: string): string {
  if (source.split(anchor).length !== 2) {
    throw new Error(`Codex search overlay requires exactly one ${name} anchor`);
  }
  return source.replace(anchor, () => replacement);
}

/**
 * Return entries for Go's overlay JSON `{ Replace: entries }`, not build flags.
 * Only the disposable build sees these replacements; production files are untouched.
 * Always redirects search refresh to the local issuer, including timeout-only cases.
 * Real refresh validation/writeback and http.Client timeout behavior remain in use.
 * No credentials, request captures, or production configuration are introduced.
 * Caller composes this map with other overlays and removes tempRoot even on failure.
 */
export async function createCodexSearchBuildOverlay(
  options: CodexSearchBuildOverlayOptions,
): Promise<Record<string, string>> {
  const issuer = loopbackIssuer(options.oauthIssuerBase);
  if (options.timeoutMs !== undefined && (
    !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs >= 60_000
  )) {
    throw new Error("Codex search fixture timeoutMs must be an integer from 1 to 59999");
  }

  const managed = resolve(options.repoRoot, "router-proxy/internal/managed");
  const authPath = join(managed, "embedded_codex_search_auth.go");
  const auth = replaceOnce(
    await readFile(authPath, "utf8"),
    'codexOAuthIssuerBase = "https://auth.openai.com"',
    `codexOAuthIssuerBase = ${JSON.stringify(issuer)}`,
    "OAuth issuer",
  );
  const replacements: Array<[string, string]> = [[authPath, auth]];
  if (options.timeoutMs !== undefined) {
    const searchPath = join(managed, "embedded_codex_search.go");
    const search = replaceOnce(
      await readFile(searchPath, "utf8"),
      "client := &http.Client{Timeout: 60 * time.Second}",
      `client := &http.Client{Timeout: ${options.timeoutMs} * time.Millisecond}`,
      "search HTTP timeout",
    );
    replacements.push([searchPath, search]);
  }

  // Validate all source anchors before creating artifacts. On partial write failure,
  // artifacts still belong to tempRoot and its unconditional fixture teardown.
  const generated = await mkdtemp(join(resolve(options.tempRoot), "codex-search-overlay-"));
  const entries: Record<string, string> = {};
  for (const [source, content] of replacements) {
    const destination = join(generated, source === authPath ? "auth.go" : "search.go");
    await writeFile(destination, content, { mode: 0o600 });
    entries[source] = destination;
  }
  return entries;
}
