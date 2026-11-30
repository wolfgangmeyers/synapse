# Spec: Embedded Codex Search

- **ID**: `SPEC-SEARCH-001`
- **Status**: `Active`
- **Domain**: `AgentManagement`
- **Target E2E Suite**: `tests/e2e/codex-search.spec.ts`, `tests/e2e/codex-search-auth.spec.ts`, `tests/e2e/codex-search-runtime.spec.ts`

## 1. Intent & User Outcome

Users can ask an embedded root or worker agent to research current information using `codex_search` and receive an answer grounded in source links and executed search queries. Search uses existing local OpenAI/Codex authentication, independently of the conversation model.

This is the authoritative replacement for the historical [search notes](codex-search.md), now marked superseded; its historical status is not acceptance evidence. It backfills existing behavior and specifies the implemented independent search-model selection: search defaults to `gpt-6.1-terra`, accepts a trimmed nonblank `OPENAI_CODEX_SEARCH_MODEL` override, and does not inherit the conversation model. The 77 distinct browser cases are accepted across the verified split runs below, with a focused green rerun of the strengthened grounding case.

The implemented search default is `gpt-6.1-terra`. An operator may set `OPENAI_CODEX_SEARCH_MODEL` to a different available search model; the operator is responsible for its availability. Offline mocks prove request selection and error propagation, not real account entitlement. Catalog policy is separately owned by [OpenAI model catalog](openai-model-catalog.spec.md). No catalog, conversation defaults, authentication redesign, retry framework, or parser refactor is included here. Auth regression testing discovered that refresh mutated credential scalars before persistence succeeded, violating the preexisting SEARCH-013 fallback contract. The implemented minimal fix restores that contract rather than redesigning authentication; the final 29-case auth suite passed.

## 2. Core Invariants

1. Search is an embedded root/worker capability, conditionally exposed when search credential resolution succeeds. Inventory/default enablement is not proof of session availability. Execution renews the current owner before checking role; stale ownership, store failure, or another role prevents an upstream search.
2. The closed tool schema requires string `query`; optional `instruction` is a string and `urls` is an array of strings. Search trims query/instruction, trims URLs and drops blank URLs. An empty/whitespace query returns validation feedback before credentials or HTTP search are attempted.
3. Search authentication comes from files, not the router's conversation credential store: configured Pi agent directory `auth.json`, then home `.pi/agent/auth.json`, then home `.codex/auth.json`, deduplicated in priority order. Unreadable/malformed/unrecognized files are skipped; the first recognized candidate wins, not the first candidate whose refresh succeeds. Within a file a recognized Codex `tokens` object takes precedence over Pi `openai-codex`, then Pi `openai` token records. An arbitrary API-key setting is not a substitute for these token records.
4. Explicit expiry (`expires`/`expires_at`, seconds, milliseconds or RFC3339) precedes JWT expiry; absent account ID may be read from the JWT account claim. A refresh token triggers refresh for missing expiry or expiry within 60 seconds. Successful refresh persists back to the same file, preserving unrelated JSON. Failed refresh may use the old access token only while its known expiry is still in the future. Existing behavior does not reject an expired access token solely for expiry when no refresh token exists; upstream may reject it. A search HTTP 401 does not trigger refresh/retry.
5. A valid search emits a `searching` tool update with the trimmed query, then a POST to the Codex Responses endpoint (default `https://chatgpt.com/backend-api/codex/responses`). A nonempty `OPENAI_CODEX_API_URL` replaces the full endpoint, not the model. The request carries Bearer auth, optional account ID, Responses experimental beta header, JSON content type and SSE accept header; `store:false`, `stream:true`, `web_search` tool and `web_search_call.results` inclusion remain intact.
6. Search model policy: unset, empty or whitespace-only `OPENAI_CODEX_SEARCH_MODEL` selects `gpt-6.1-terra`; otherwise its trimmed value is sent exactly. Conversation/agent/provider defaults do not select the search model. No model substitution, entitlement discovery or automatic model retry is added.
7. Search consumes SSE before returning its final text; text deltas are concatenated and trimmed. Sources/queries come only from `web_search_call.action` in output-item-done events or completed response output, not arbitrary message annotations. Source URLs and queries are trimmed and deduplicated in first-seen order; a blank source title falls back to its URL. Sources render as Markdown under `### Sources`; queries as `*Search queries: ...*`. Neither section appears without entries.
8. Malformed SSE JSON, non-data lines, blank data, `[DONE]`, and unrecognized event types (including provider error events) are ignored. Only output-text deltas supply synthesis; completed message text alone is not a fallback. Missing synthesis becomes `No search results returned.`, with any collected sources/queries still appended. EOF is sufficient; a completion event is not required. Scanner/read failures return an error rather than partial success.
9. Empty query, credential resolution and HTTP/stream failures return textual tool content/details, ordinarily with nil Go error; they do not necessarily mark the agent turn failed. Ownership/role/store failures instead return a Go error. Deterministic answer synthesis must expose, not conceal, failures. HTTP errors and transport errors are not automatically retried by search policy. The HTTP client has a 60-second timeout and honors call cancellation.
10. Successful synthesis/source links must reach browser-visible conversation history through the actual tool continuation and survive reload. No new accumulating production store is introduced; existing conversation retention applies. Test capture is bounded (at most 128 requests per fixture, at most 2 MiB per ordinary body, and one deliberately over-scanner-limit SSE line under 128 KiB); authorization headers are not retained. Owned captures, credentials, databases, processes and temporary artifacts are removed at teardown, including failure paths.

## 3. User Scenarios (Behavioral Contract)

### Scenario: [SEARCH-001] Authenticated root and worker research
- **User Goal**: Get grounded current information from either supported role.
- **Given**: A current embedded root or worker with local search credentials and an accepting deterministic search endpoint.
- **When**: The user sends a research request and the model invokes `codex_search` with a padded nonempty query.
- **Then**: The tool is advertised, the query is trimmed, a searching update precedes the result, and the captured authenticated request satisfies invariant 5. Real tool output reaches the model continuation; its answer and source links render in the browser and persist after reload. Run separately for each role.

### Scenario: [SEARCH-002] Role and ownership gates
- **User Goal**: Keep research within a live authorized session.
- **Given**: Credentials exist but a session is a subagent, or an already-admitted call loses valid ownership/role before execution.
- **When**: A research request reaches tool selection/execution.
- **Then**: Subagents are not offered search. An execution-time disallowed role reports `codex_search requires embedded root or worker`; stale ownership/store errors halt execution. No search HTTP call occurs and no fabricated result appears. Execute subagent availability, changed-role, stale-owner and store-failure cases separately.

### Scenario: [SEARCH-003] Missing credentials at session construction
- **User Goal**: Continue conversing without search login.
- **Given**: No resolvable search token exists (absent, malformed or unrecognized auth files).
- **When**: The user starts an embedded conversation.
- **Then**: Search is omitted from the advertised toolset without preventing ordinary conversation. No search HTTP request occurs. Conversation-only fixture credentials do not satisfy this gate.

### Scenario: [SEARCH-004] Credentials lost after advertisement
- **User Goal**: Receive actionable authentication feedback rather than a crash.
- **Given**: Search was advertised, then its credential files disappear or resolution fails before execution.
- **When**: The model invokes search with a valid query.
- **Then**: Tool text includes `Error performing Codex search: No OpenAI/Codex credentials found. Run /login openai-codex or authenticate with Codex CLI.` and error details. No search request occurs; the continuation exposes that feedback.

### Scenario: [SEARCH-005] Empty query validation
- **User Goal**: Understand why a blank research request cannot run.
- **Given**: Search is available.
- **When**: The model submits query `""`, spaces, or tabs/newlines.
- **Then**: Tool text is `error: query argument must be a non-empty string`, details identify `empty query`, and no search HTTP request or searching update occurs. Wrong-type/missing query and unknown properties are rejected by the real schema boundary, not interpreted as valid research.

### Scenario: [SEARCH-006] Optional directives and reference URLs
- **User Goal**: Focus research on particular instructions and pages.
- **Given**: An authorized authenticated session.
- **When**: Search is invoked with optional padded instruction and padded/blank URL strings, or with the optional fields omitted/blank.
- **Then**: The outgoing user text is the trimmed query, followed only for nonempty values by `\n\nInstruction: <instruction>` and `\n\nReference URLs:\n<URLs separated by newline>`. URL order and duplicates are preserved in the request; blank URLs are dropped. Wrong-type instruction, non-array URLs and non-string URL elements are rejected by the real schema boundary before search HTTP or a searching update. No URL validation or guarantee of provider compliance with the instruction is implied.

### Scenario: [SEARCH-007] Streamed synthesis and grounding
- **User Goal**: See the answer and inspect its research sources.
- **Given**: SSE includes multiple text deltas, output-item-done and completed-output search items, repeated queries/URLs, blank titles and blank URLs.
- **When**: Research completes.
- **Then**: The returned synthesis, source links, URL-title fallback and query list follow invariants 7–8, deduplicated across both event locations. Browser synthesis and citations survive reload. Ordinary message annotations do not create sources.

### Scenario: [SEARCH-008] Tolerant empty and malformed streams
- **User Goal**: Get honest feedback when no usable synthesis arrives.
- **Given**: A successful HTTP response with empty body, malformed JSON mixed with valid events, ignored events (including `response.failed`/`error`), completed message text without deltas, or sources without deltas.
- **When**: The stream ends, with or without a completion marker.
- **Then**: Ignored material does not fail parsing; valid deltas still contribute. With no deltas, the result is `No search results returned.` plus any valid grounding sections. No provider-error-event handling beyond ignoring it is promised.

### Scenario: [SEARCH-009] HTTP provider failures
- **User Goal**: Understand an authentication, quota or upstream failure.
- **Given**: Search returns 401, 429, or another non-2xx status.
- **When**: The user requests research.
- **Then**: Tool content starts `Error performing Codex search: ` and respectively reports `Codex auth unauthorized (401)`, `Codex rate limit exceeded (429)`, or `codex search api error (<status>): <body>`. The continuation surfaces the error, not a success claim. Each case makes one search request with no automatic alternate-model attempt or 401 refresh retry.

### Scenario: [SEARCH-010] Transport and stream-reading failures
- **User Goal**: Distinguish unavailable research from valid results.
- **Given**: The search endpoint cannot be contacted, its connection breaks during body reading, or an SSE line exceeds the scanner limit.
- **When**: The user requests research.
- **Then**: Tool feedback reports the transport (`performing codex search request`) or scanner (`reading response sse stream`) error. Partial text is not returned as successful research. Exact platform-dependent network error suffixes are not contractual. Cancellation/timeout also aborts HTTP work; a canceled whole turn need not synthesize a final answer.

### Scenario: [SEARCH-011] Local credential formats and precedence
- **User Goal**: Reuse an existing local OpenAI/Codex login.
- **Given**: Isolated candidate files in configured Pi, home Pi and home Codex locations, containing Pi `openai-codex`/`openai` records or Codex `tokens` records.
- **When**: The user requests research.
- **Then**: File/record precedence, malformed-file skipping, expiry decoding and account-ID fallback follow invariants 3–4. Capture the actual selected token/account at the mock without retaining secrets; missing account ID omits that header. A first recognized but failing candidate does not silently select a later file.

### Scenario: [SEARCH-012] Refresh and persistence
- **User Goal**: Keep research working as local credentials expire.
- **Given**: A missing-expiry, expired or near-expiry token with a refresh token and a deterministic local OAuth issuer.
- **When**: Credential resolution runs for availability or execution.
- **Then**: Refresh succeeds before search, the renewed credential is used and persisted to the originating Pi or Codex file, unrelated entries remain intact, and later research uses the renewed access token. No live issuer is called.

### Scenario: [SEARCH-013] Refresh failure and expiry edges
- **User Goal**: Get predictable behavior when login renewal fails.
- **Given**: A deterministic refresh failure, a refresh persistence failure, or an expired/unknown-expiry token with no refresh token.
- **When**: Search credentials are resolved.
- **Then**: Failed refresh/persistence may retain an old access token only with known future expiry; otherwise availability is false or an already-advertised execution reports missing-credentials feedback. Without a refresh token an existing nonempty access token is submitted even when expiry is past/unknown; provider rejection follows SEARCH-009. Run each case without changing this legacy behavior.

### Scenario: [SEARCH-014] Inventory and workflow discovery
- **User Goal**: Discover and configure the existing research capability.
- **Given**: A fresh managed router store.
- **When**: The user inspects native tool defaults and workflow tool inventory through browser-driven router calls.
- **Then**: `codex_search` is default-enabled in `Knowledge Base & Search` in native defaults; workflow inventory identifies it in category `system`. Existing configured defaults are not overwritten by migration seeding. Actual session availability still follows role/auth gates.

### Scenario: [SEARCH-015] Default and blank overrides
- **User Goal**: Research without special model configuration.
- **Given**: The search override is unset, empty, spaces, or tabs/newlines in the isolated router child environment.
- **When**: The user requests research.
- **Then**: The actual search POST selects `gpt-6.1-terra` in every case and the resulting browser answer/citations persist after reload.

### Scenario: [SEARCH-016] Trimmed override and independent selection
- **User Goal**: Choose a search model without changing conversation execution.
- **Given**: An agent configured with `openai-codex/gpt-6-sol` and a padded nonblank `OPENAI_CODEX_SEARCH_MODEL` accepted by the search mock.
- **When**: The user requests research, with either the override or default search selection.
- **Then**: Search uses the trimmed override exactly, or Terra by default, while ordinary model requests and persisted agent selection remain Sol. The endpoint override changes only the destination. Browser synthesis/citations persist after reload in both variants.

### Scenario: [SEARCH-017] Selected search model rejected
- **User Goal**: Know when the chosen search model is unavailable to the account.
- **Given**: Default Terra or a nonblank override is selected and the deterministic search provider rejects that model.
- **When**: Research runs.
- **Then**: Exactly one search request contains that selected model. Tool feedback exposes the provider rejection and the browser continuation preserves the failure after reload; no alternate search model/provider or fabricated synthesis hides it.

## 4. Automated E2E Verification Matrix

The matrix records actual test title templates and their implemented variants, not future test names. `${case}` / `${role}` stand for the explicitly listed values. Paths are relative to `tests/e2e/`. Coverage means assertions exist in source; run evidence is recorded separately below.

| Scenario ID | Actual coverage | E2E Test Suite | Test Case Name |
| :--- | :--- | :--- | :--- |
| SEARCH-001 | Root and worker research, request payload/headers, ordered searching update, continuation and reload citations | `codex-search.spec.ts` | `researches as ${role} and persists answer and citations` (root, worker) |
| SEARCH-002 | Role availability; execution-time role, owner and store gates | `codex-search-runtime.spec.ts` | `enforces search authority: ${case}` (subagent availability, changed role, stale owner, store failure) |
| SEARCH-003 | Conversation remains usable without search auth | `codex-search.spec.ts` | `keeps conversation usable without search auth: ${case}` (absent, malformed, unrecognized) |
| SEARCH-004 | Credentials removed after tool advertisement | `codex-search.spec.ts` | `surfaces credential loss after search advertisement` |
| SEARCH-005, SEARCH-006 | Blank queries and required/optional-field schema rejection before search HTTP; no searching update | `codex-search.spec.ts` | `rejects search query before HTTP: ${case}` (empty, spaces, tabs/newlines, missing, wrong type, unknown property, instruction object, urls object, url element object) |
| SEARCH-006 | Trimming, URL order/duplicates and blank omission | `codex-search.spec.ts` | `forwards search context: ${case}` (padded fields, omitted fields, blank fields) |
| SEARCH-007 | Deltas, duplicate grounding, title fallback, ignored annotations, reload | `codex-search.spec.ts` | `deduplicates streamed search grounding and persists citations`; `collects grounding from completed output without item-done events` |
| SEARCH-008 | Empty/tolerant stream handling | `codex-search.spec.ts` | `handles sparse search SSE: ${case}` (empty, malformed mixed, ignored events, completed-text-only, sources-only, EOF without completion) |
| SEARCH-009 | Status-specific error and one request | `codex-search.spec.ts` | `surfaces search HTTP failure without retry: ${case}` (401, 429, 403, 500) |
| SEARCH-010 | Transport/scanner errors; interruption disconnects held search without success | `codex-search.spec.ts` | `aborts failed search transport: ${case}` (connection refused, broken body, oversized SSE line, cancellation) |
| SEARCH-010 | Real client deadline, error continuation and reload | `codex-search-auth.spec.ts` | `aborts failed search transport: timeout` |
| SEARCH-011 | File and record selection, malformed-file skipping, account header omission | `codex-search-auth.spec.ts` | `resolves search credential files: ${case}` (configured Pi priority, home Pi priority, home Codex, malformed earlier file, unreadable earlier file, record precedence, record precedence — Pi openai-codex before openai, openai fallback, missing account ID) |
| SEARCH-011 | Expiry decoding, explicit expiry priority and JWT account fallback | `codex-search-auth.spec.ts` | `resolves search credential files: expiry formats and JWT fallback — ${case}` (seconds, milliseconds, RFC3339, expires_at, JWT fallback, explicit expiry precedes JWT) |
| SEARCH-011, SEARCH-013 | First recognized candidate fails without falling through | `codex-search-auth.spec.ts` | `resolves search credential files: failing first candidate` |
| SEARCH-012 | Local refresh, same-file persistence preserving unrelated fields, second-turn reuse | `codex-search-auth.spec.ts` | `refreshes and persists search auth: ${case}` (Pi expired, Codex expired, missing expiry, near expiry) |
| SEARCH-013 | Future-token fallback, expired/unknown-expiry failure, initial availability omission, writeback failure and no-refresh legacy behavior | `codex-search-auth.spec.ts` | `preserves search auth edge behavior: ${case}` (failed refresh unexpired, failed refresh expired, failed refresh unknown expiry, failed refresh initially expired hides availability, persistence failure, persistence failure unexpired, no-refresh expired, no-refresh unknown expiry) |
| SEARCH-014 | Defaults/inventory via browser and disabled setting preserved after restart | `codex-search-runtime.spec.ts` | `discovers search defaults and workflow inventory without overwriting configuration` |
| SEARCH-015 | Default Terra selection and durable citations | `codex-search.spec.ts` | `selects default search model: ${case}` (unset, empty, spaces, tabs/newlines) |
| SEARCH-016 | Search selection independent of Sol conversation requests and stored model | `codex-search.spec.ts` | `keeps Sol conversation independent of search model: ${case}` (default, padded override) |
| SEARCH-017 | Selected model rejected once, error survives reload | `codex-search.spec.ts` | `surfaces selected search model rejection once: ${case}` (default, override) |
| Invariant 10 | Bounded captures, cleared arrays, removed router root and stopped listeners/processes | `codex-search.spec.ts` | `bounds and releases search fixture resources` |

### Implemented boundaries and fixtures

- `codex-search-harness.ts` uses headless-browser sends, built UI on a separate frontend origin, real REST/WebSocket traffic through router-proxy, embedded runtime/tool execution and continuation, and disposable SQLite. The local conversation Responses mock emits a real tool call and derives its final answer from the actual `function_call_output`, including errors. Turn helpers check browser visibility and per-turn, agent-matched assistant synthesis over live WebSocket frames. SQLite assertions compare full decoded assistant content; reload checks compare full tool-result and assistant content (including synthesis, sources and queries), and verify rendered synthesis as well as receipt/citation visibility after a real document reload. Role-availability cases instead exercise an ordinary conversation without offering search.
- The disposable build overlay in `codex-search-harness.ts` installs an actual SDK `session.Subscribe` observer for `codex_search` tool-execution update/end events. It forwards tool call ID and partial/final result payloads to a local HTTP collector with a 10-second client timeout, at most 128 events and a 64 KiB per-event limit; it does not replace the tool or update function. Ordered `searching` progress assertions use these SDK events, not browser-projected progress: production does not project these updates to the browser. The observer excludes arguments, authentication and environment data, fails on source-anchor drift or collector failure, and is removed with the fixture overlay at teardown.
- Conversation and search use separate loopback HTTP mocks and bounded request arrays (128 each); ordinary request bodies are capped at 2 MiB. The scanner-failure case sends a deliberately oversized 70,000-character SSE payload. Search authorization/account headers are compared transiently, not captured. `harness.ts` supplies explicit child search endpoint/model options (including omitted model for unset), disposable HOME/configured Pi paths, fake conversation credentials and build-overlay support. Search auth is seeded after launch credential synchronization; workstation auth and router conversation credentials are not used as search tokens. Teardown closes owned listeners/processes, clears captures and removes disposable state/overlay directories, including fixture-construction failure paths.
- `codex-search-build-fixture.ts` creates Go build overlay replacements under fixture-owned temporary storage; it does not edit production files or introduce production configuration. It replaces the search OAuth issuer with a validated bare literal-loopback HTTP origin, failing closed on invalid origins or source-anchor drift. Auth cases use the real resolver, refresh HTTP, validation and writeback against a deterministic local `/oauth/token` issuer. The issuer validates refresh form fields, bounds requests/body size, and never contacts a live service.
- The same build overlay can shorten the real search `http.Client` timeout from production's 60 seconds to 1–59999 ms; timeout testing uses 250 ms and a local endpoint that consumes the POST without sending response headers. The real client deadline, not an endpoint timer, ends the request. Timeout acceleration requires the local OAuth overlay. Cancellation is separate: the core case waits for the held search request, clicks the real browser Interrupt worker action, checks successful interrupt REST response and search connection closure, and asserts no grounded success output.
- `codex-search-runtime-overlay.ts` adds synchronous loopback entry/exit barriers around the real search Execute body in a disposable Go build overlay. Entry runs immediately before `RenewEmbeddedOwner`; tests mutate actual isolated SQLite role/owner or temporarily rename `embedded_sessions`. Deferred exit restores state before result persistence/model continuation. Assertions check ordered `/enter`, `/exit` visits, actual gate errors, zero search calls, restored state and browser-visible errors after reload. The overlay does not replace tool/store functions; unexpected traffic, callback failures and source drift fail closed, and barrier HTTP has a 10-second bound. SQLite mutations use a bounded 5-second busy timeout, not sleep/retry loops. The subagent availability case changes the persisted role before constructing the next toolset; it does not exercise native child launch.

### Evidence and remaining acceptance limits

- Parent-verified authentication acceptance: `/tmp/codex-search-auth-final29.log` records **29 passed (5.5m), exit 0**, including the SEARCH-013 refresh/persistence fallback fix.
- Core/runtime acceptance combines **29 individual passes** in the preserved `/tmp/codex-search-final-core-runtime.log` with **19 passed (2.9m), exit 0** in `/tmp/codex-search-final-core-runtime-recovery.log`, confirmed by its `.exit` file. All **11 source hashes** were verified against the recovery `.before.sha256` / `.after.sha256` evidence. The original process has no final summary and its interruption cause is unproven; no single completed 48-case run is claimed. Together with auth, **43 core + 5 runtime + 29 auth = 77 distinct cases** are green.
- The existing grounding case was strengthened to cover distinct later-source/query merge order without changing the 43-case core count. The stable focused browser rerun in `/tmp/codex-search-grounding-final.log` records **1 passed (9.7s; test 9.1s)**, read by the parent, with exit 0 confirmed by agent 5146 from its `.exit` file. This focused run validates the strengthened case.
- Supporting validation: `/tmp/codex-search-go-final.log` records targeted offline managed tests passed (**3.396s**, exit 0), offline codexdevice tests passed (**1.262s**, exit 0), and `git diff --check` exited **0**. Parent-verified TypeScript validation exited **0** in `/tmp/codex-search-typescript-final.log`; final observer independent review **PASS**, no defects. Race validation is not complete; no race pass is claimed.
- The unrelated existing catalog regression reproduced identically against HEAD and the changed harness in `/tmp/codex-harness-control-3s_a2ozc`: **3 failed, 8 passed** in each run. This control is not Codex search acceptance evidence and does not establish a new search/harness regression.
- Candidate-path deduplication and tool error `Details`/nil-Go-error conventions are implementation-detail clauses for supporting Go regression coverage, not separate user scenarios or missing browser journeys. Likewise, independently instrumenting credential-resolution bypass for blank queries or repeating every expiry format on every record family is not a distinct user outcome. Supporting Go tests in `embedded_codex_search_test.go` and `embedded_codex_search_auth_test.go` supplement, not replace, browser acceptance.
- Offline fixtures prove selection and error propagation, never real account entitlement or live provider compliance.
