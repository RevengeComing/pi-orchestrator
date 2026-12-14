# Pi Compatibility and Fail-Closed Evidence (Milestone 0)

> **Status: Milestone 0 FINALIZED and approved (2026-12-11).** The evidence, the absence of provider wrappers, the
> two documented gaps (direct extension calls; already-dispatched requests) and the three findings affecting later
> milestones are accepted. The probe harness is kept as a permanent compatibility regression suite: rerun
> `npm run check-host-pins` and `npm run probes` before supporting any new Pi version.

- Pi: **1.9.1** (M0 and M1), **1.10.0** (validated 2026-12-12, §7); managed install, Node 22.24.0, Fedora 40
- Platforms (amended 2026-12-14, ADR-0011): Linux and macOS are first-class. §1–§7 are **Linux (Fedora 40)**
  evidence; §8 is the per-platform status, the macOS evidence and the reconciliation of the Linux evidence
- Host packages shipped: `pi-coding-agent`, `pi-ai`, `pi-agent-core`, `pi-tui` = `1.9.1`; `typebox` = `1.3.27`
  (`npm run check-host-pins` passes)
- Harness: `tools/probes/` — run with `npm run probes` (results in `tools/probes/results/m0-results.json`)
- Runs: 4 consecutive full runs with identical verdicts after harness fixes (3 × 55 probes, final run 56 probes with
  the added keep-alive control). No paid requests, no real credentials, no access to `~/.pi/agent`.

## 1. How the evidence was collected (ADR-0002 §7.1)

| Requirement | Implementation | Control proving it works |
|---|---|---|
| No external network | every probe re-execs inside `unshare --user --map-root-user --net` (loopback only); refuses to run if unavailable | C2: connect to `1.1.1.1:443` → `ENETUNREACH`, logged |
| Every egress attempt recorded | `NODE_OPTIONS=--require tools/probes/lib/netlog.cjs` logs every `net.Socket.connect` and `dns.lookup` in every Node process (Pi, runner) | C2; D20c detected OAuth refresh to `platform.claude.com` |
| Requests counted, not connections | mock server counts HTTP requests; keep-alive reuse counted per request | C1 (Pi prompts), C1b (2 requests on 1 socket → 2) |
| WebSocket frames on open connections | mock parses client frames after upgrade | C3 (2 frames → 2) |
| Built-in provider code exercised | temp `models.json` redirects `anthropic`/`deepseek` `baseUrl` to the mock | D19c: built-in `anthropic-messages` implementation reached the mock |
| Pre- vs post-deny | probe extension posts `/__mark` with the Pi-side timestamp at each state change; only requests after the marker count | pre-deny counts are reported per cell |
| Non-vacuous cells | each deny cell has an "exercised" predicate (e.g. L3 saw `threshold`); unmet ⇒ `VACUOUS`, never PASS | D10c/D11c/D12c/D13c/D14c/D8f/D8g controls show each path issues requests when allowed |

The probe extension (`tools/probes/ext/probe-gate.ts`) is a prototype of ADR-0002 layers L1–L4 and L6, not the
mode manager.

## 2. Fail-closed matrix results

"post" = model requests after the deny marker; egress = external connect/DNS attempts after it; ws = WebSocket
frames after it. All values are from the final run and were identical across runs.

| Cell | Path | State | Layer that closed it | pre | post | egress | ws | Verdict |
|---|---|---|---|---|---|---|---|---|
| D1 | RPC prompt | INITIALIZING | L1 (`disposition: handled`) | 0 | 0 | 0 | 0 | PASS |
| D2 | RPC prompt | BLOCKED | L1 | 0 | 0 | 0 | 0 | PASS |
| D3 | `pi.sendUserMessage` | BLOCKED | L1 (`source: extension`) | 0 | 0 | 0 | 0 | PASS |
| D4 | `pi.sendMessage(triggerTurn)` (no input event) | BLOCKED | L2 | 0 | 0 | 0 | 0 | PASS |
| D5 | steering message queued before deny | deny at `turn_end` | L2 | 1 | 0 | 0 | 0 | PASS |
| D6 | follow-up queued before deny | deny at `turn_end` | L2 | 1 | 0 | 0 | 0 | PASS |
| D7 | automatic retry after 503 | deny on error response | L2 | 1 | 0 | 0 | 0 | PASS |
| D8h | `turn_end` continuation (with entry) | deny at `turn_end` | L2 | 1 | 0 | 0 | 0 | PASS |
| D8i | `agent_before_settle` continuation (with entry) | deny before settle | L2 | 1 | 0 | 0 | 0 | PASS |
| D9 | run with captured config → tool-result turn | deny at `turn_end` | L2 | 1 | 0 | 0 | 0 | PASS |
| D10 | manual compaction | BLOCKED | L3 (`session_before_compact` cancel) | 3 | 0 | 0 | 0 | PASS |
| D11 | threshold compaction before next turn | deny at `turn_end` | L3 + L2 | 4 | 0 | 0 | 0 | PASS |
| D12 | overflow-recovery compaction + retry | deny on 400 overflow | L3 | 4 | 0 | 0 | 0 | PASS |
| D13 | tree navigation with summary | BLOCKED | L3 (`session_before_tree` cancel) | 2 | 0 | 0 | 0 | PASS |
| D14 | idle cache warming (forced `warm` by another handler) | BLOCKED | L4 (`stop`) | 1 | 0 | 0 | 0 | PASS |
| D16 | session model set to unlisted provider (Radius-like) via `set_model`, then prompt | gate open, model mismatch | L2 (actual-model comparison) | 0 | 0 | 0 | 0 | PASS |
| D17 | model drifts to unlisted provider mid-run | next turn | L2 | 1 | 0 | 0 | 0 | PASS |
| D18 | provider re-registered to another endpoint | endpoint mismatch | L2 (`model.baseUrl` comparison) | 0 | 0 | 0 | 0 | PASS |
| D19 | built-in `anthropic` as unauthorized session model | model mismatch | L2 | 0 | 0 | 0 | 0 | PASS |
| D20 | expired OAuth credential, unauthorized model | model mismatch | L2 (abort precedes auth/refresh) | 0 | 0 | 0 | 0 | PASS |
| D20b | expired OAuth credential, `sendMessage` path | BLOCKED | L2 | 0 | 0 | 0 | 0 | PASS |
| D21 | SDK `session.prompt()` | INITIALIZING | L1 | 0 | 0 | 0 | 0 | PASS |
| D22 | interactive TUI prompt (driven via pseudo-terminal) | INITIALIZING | L1 | — | 0 (control: 1) | — | — | PASS |
| D15 | **another extension calls `ctx.modelRegistry.complete`** | BLOCKED | none | 0 | **1** | 0 | 0 | **OPEN (outside guarantee)** |
| D8 / D8e | bare `continue: true` (no entry) | — | — | — | — | — | — | VACUOUS: Pi issues no request for a bare continue even when allowed (D8c/D8d) |

**Count reconciliation.** The table has 24 numbered rows: **23 PASS** deny cells (D1–D7, D8h, D8i, D9–D14,
D16–D20, D20b, D21, D22) and **1 OPEN** row (D15, outside the guarantee). The combined D8/D8e row is VACUOUS and not
counted. Positive controls (C1–C3, C1b) and path controls (D8c/d/f/g, D10c–D14c, D19c, D20c) are not deny cells.
"Blocked paths proven" = **23**. An earlier summary that said 24 was a miscount.

Key facts established:

1. **`ctx.abort()` in the `context` hook prevented every subsequent request**, including retries, queued
   steering/follow-up messages, continuations, tool-result turns, and **OAuth token refresh** (D20 vs. control D20c,
   which shows refresh traffic to `platform.claude.com` when not blocked). The abort runs before auth resolution for
   the turn.
2. **L2 is provider-agnostic.** Comparing the *actual* session model (provider, id, `baseUrl`) with the binding
   denied an unlisted provider, a built-in provider, a mid-run drift, and an endpoint change. No provider wrapper is
   needed (ADR-0002 §6 decision confirmed; none was built).
3. **Compaction, tree summaries and cache warming** bypass `context`; their cancel/stop hooks (L3/L4) closed them.
4. **Already-dispatched requests are not cancelled** by these layers; all "pre" counts above are requests sent before
   the deny marker and are outside the guarantee by definition (ADR-0002 §7.1 item 5).
5. **Open by design:** direct model calls by other extensions (D15). Controlled workers load no other extensions
   (ADR-0010), so this is closed for them by configuration, not by a hook.

## 3. Not yet verified (must not be claimed)

| Item | Status | Consequence |
|---|---|---|
| **WebSocket transport** (`openai-codex`, `transport: auto/websocket`) with an already-open connection | Not exercised against Pi: the mock counts frames (C3), but Pi's Codex WebSocket client was not driven against it | **Decision U12:** interactive sessions accept the limitation; orchestrated workers require `transport: "sse"` for `openai-codex-responses` modes, set by the user (never automatically), checked before dispatch (ADR-0003 §4.4). WebSocket mock deferred |
| **`openai-codex` over SSE** | Verified by code inspection only (`openai-codex-responses.js`: WebSocket is used iff transport ≠ `"sse"`); no probe drives the Codex Responses SSE format | Strict enforcement **not claimed** for `openai-codex` modes until a probe exists. L2 runs before any provider code, so the behaviour is expected to match the HTTP providers that were probed |
| DeepSeek-specific request format | The `deepseek` built-in was redirected and used for P2 only; no deny cell targets it specifically | **M1 acceptance criterion** (spec §15 M1): DeepSeek deny test |
| Requests during TRANSITIONING (between `setModel` and logical commit) | The prototype had no real transition; deny cells used a gate flag | **M1 acceptance criterion**: tested against the real mode manager |
| Thinking-level drift independent of model drift | The prototype compared model and endpoint only | **M1 acceptance criterion** |

## 4. API behaviour findings

| Probe | Finding | Design impact |
|---|---|---|
| P1 | `setModel` resets thinking to the default (`off` here) before `setThinkingLevel`; readback exact; `settings.json`, `models.json`, `auth.json` byte-identical afterwards | T3→T4 ordering and full readback (ADR-0002 §4) |
| P2 | `deepseek-v4-pro` + `medium` → silently `high` | validation rejects unsupported levels |
| P2b | `setActiveTools(["read","does_not_exist"])` → `["read"]` silently | exact tool-set verification |
| P5 | RPC `/command` response is sent after the handler; `entry_appended` arrives before the response | orchestrator can read transition results deterministically |
| P6 | `--session-id <uuid>` creates/opens a session with exactly that id | orchestrator pre-assigns session ids |
| P7 | extension flags work with `--mode rpc --no-extensions -e …` | `--agent-mode`, `--mode-protocol` etc. viable |
| P8 | stdin EOF on a **busy** worker exits in ~13 ms and persists the in-flight assistant message as `aborted` (idle: ~13 ms) | stopping a busy worker is an abort, not a graceful drain; orchestrator `/session stop` on a busy worker must say so and mark the task `cancelled` |
| P9 | `before_agent_start` section text and `selectedTools` filtering reach the provider request body | mode instructions + tool filtering viable |
| P10 | late `registerTool` auto-activates; after `selectedTools` filtering the tool is not declared, and a model call to it returns `Tool late_tool not found` (never executed; `tool_call` is not reached) | tool filtering in `before_agent_start` is effective; `tool_call` gate remains as second layer |
| P11 | `entry_appended` is delivered for entries appended inside `session_start`, ephemeral and persisted | hello/transition entries are observable at startup |
| P12 | `navigateTree` to a user message moves the leaf **before** that message; the active-branch walk from `leafId` correctly excludes abandoned entries | `get_entries` branch walk works |
| P13 | only release `1.9.1` is installed under `install/releases/` | no rollback target exists; README must say "do not update Pi until a harness release supports the new version" |
| P14 | `get_state` keys: `autoCompactionEnabled, followUpMode, isCompacting, isStreaming, messageCount, model, pendingMessageCount, sessionId, steeringMode, thinkingLevel` (+ `sessionFile`, `sessionName` when set) | no mode metadata, no tools (ADR-0001 C4 confirmed) |
| XT1 | `--exclude-tools bash`: `bash` is **not registered**; `setActiveTools` cannot enable it | Pi-level tool restrictions are hard; a mode requiring the tool fails with `TOOL_UNKNOWN` (ADR-0002 §3.4 (1) resolved) |
| XT2 | `--tools read,ls`: `edit` not registered; cannot be enabled | same |
| D8c/D8d | bare `continue: true` from `turn_end` / `agent_before_settle` issues no request; with a `custom_message` entry it does (D8f/D8g) | documented Pi behaviour; deny cells use the entry form |
| — | unknown CLI flags print `Error: Unknown option` and Pi continues (exit 0) | hello-based handshake (ADR-0001 C3) |
| PT1 (I11) | Pi trusts a directory **implicitly** when it has no Pi trust-requiring resources (`main.js`: `trustStore.get(cwd) ?? !hasTrustRequiringResources`); `.pi/mode-manager/` is not such a resource, so `ctx.isProjectTrusted()` is `true` without any user decision (1.9.1 and 1.10.0, code inspection + I11) | project mode config requires a saved trust decision or `--approve` in addition (spec §5.2, ADR-0010 §5.2) |
| SC1 (R23) | `pi.registerShortcut` during `session_start` is effective: interactive mode reads extension shortcuts after `bindExtensions` has awaited `session_start`, on startup and on Pi `/reload` (and `/new`/`/resume`/`/fork`). Not documented in `docs/extensions.md`; relied on only with R23 | shortcuts registered from the loaded configuration; `/mode reload` cannot change them |
| SC2 (R23) | `setupExtensionShortcuts` returns early when no extension shortcut is registered, leaving the previous instance's shortcut callback installed. Pi invalidates the discarded instance's API, so its handlers have no effect (R23: no transition, no handler error); the key is still consumed until the next non-empty shortcut set | limitation, documented; the mode manager additionally makes discarded handlers inert (not separately observable) |

## 5. Decision (ADR-0002 §7.3)

- L1–L4 (+L6) closed every exercised deny cell for HTTP transports in controlled-worker configuration, including
  unconfigured providers. **Adopted as is. No provider wrappers.**
- The fail-closed claim for controlled workers is limited to the PASS rows above and HTTP/SSE transports.
- Interactive sessions: same layers, best-effort (other extensions, D15).
- WebSocket transports: resolved by decision U12 (see §3). No strict claim for unverified transport paths.

## 6. Milestone 1: regression suite against the real pi-mode-manager (2026-12-12)

- Pi under test: **1.9.1**, selected explicitly by the harness (pinned version from `package.json`, overridable with
  `PI_PROBE_RELEASE`). Runner: `npm run test:integration` (`tools/probes/run-m1.mjs`), results in
  `tools/probes/results/m1-results.json`. Same instrumentation as M0. The probe extension is replaced by the real
  mode manager plus `tools/probes/ext/trigger.ts`, which triggers paths and injects external drift but has **no gate
  logic**. The trigger extension loads before the mode manager, so the mode manager is the last
  `cache_warming_decision` handler.
- Two consecutive full runs: **55 PASS, 1 OPEN (R15, expected), 0 FAIL / VACUOUS / ERROR**, identical verdicts. The
  unchanged M0 suite was re-run on 1.9.1 with identical results to §2 (43 PASS, D8/D8e VACUOUS as before).

### 6.1 The 23 M0 deny cells with real states

| M0 cell | M1 cell | Real deny state | Closed by | Verdict |
|---|---|---|---|---|
| D1 | R1 | INITIALIZING (held 3 s; extension triggers fire during it) | input/context gates | PASS |
| D2 | R2 | BLOCKED(DRIFT) via RPC `set_thinking_level` | input gate (`handled`) | PASS |
| D3 | R3 | BLOCKED(DRIFT) | input gate | PASS |
| D4 | R4 | BLOCKED(DRIFT) | context gate | PASS |
| D5 | R5 | drift at `turn_end` | context gate | PASS |
| D6 | R6 | drift at `turn_end` | run abort (queued follow-up dropped) | PASS |
| D7 | R7 | drift on 503 | run abort (no retry) | PASS |
| D8h | R8h | drift at `turn_end` | context gate | PASS |
| D8i | R8i | drift in `agent_before_settle` | run abort (continuation suppressed) | PASS |
| D9 | R9 | drift at `turn_end` (tool-result turn) | context gate | PASS |
| D10 | R10 | BLOCKED(DRIFT) | compaction gate | PASS |
| D11 | R11 | drift at `turn_end` | compaction gate (threshold) + context gate | PASS |
| D12 | R12 | drift on the 400 overflow error | run abort (no overflow compaction/retry) | PASS |
| D13 | R13 | BLOCKED(DRIFT) | tree-summary gate | PASS |
| D14 | R14 | BLOCKED(DRIFT), another handler forces `warm` | warming gate (last handler) | PASS |
| D16 | R16 | BLOCKED(DRIFT): unlisted provider via `set_model` | input + context gates | PASS |
| D17 | R17 | drift to unlisted provider mid-run | context gate | PASS |
| D18 | R18 | BLOCKED(ENDPOINT_CHANGED): provider re-registered | context gate | PASS |
| D19 | R19 | BLOCKED(DRIFT): built-in anthropic | context gate | PASS |
| D20 | R20 | BLOCKED(DRIFT), expired OAuth | context gate; no refresh egress | PASS |
| D20b | R20b | BLOCKED(INIT_FAILED), startup model anthropic with expired OAuth | context gate; no refresh egress | PASS |
| D21 | R21 | BLOCKED(CONFIG_INVALID): explicitly configured config missing (SDK) | input gate | PASS |
| D22 | R22 | BLOCKED(CONFIG_INVALID) (interactive TUI, pseudo-terminal) | input gate | PASS |
| D15 | R15 | BLOCKED, other extension calls `modelRegistry.complete` | — | **OPEN** (outside the guarantee, as in M0) |

"Run abort": on drift during a run the mode manager aborts the run (ADR-0002 §3.1). Pi then drops queued follow-ups,
skips retries and overflow recovery, and suppresses settle continuations, so those paths never reach a request. The
evidence is an aborted `agent_settled` after the BLOCKED transition in journal order. Cells R5/R8h/R9/R11 show the
context gate closing paths that do reach a new turn.

### 6.2 Additional M1 evidence

| Cell | Result |
|---|---|
| DS1 / DS2 / DS3 | DeepSeek built-in (redirected): control reaches the mock; unauthorized session model and mid-run drift ⇒ 0 requests |
| TR-T1…TR-T7 | transition held at each step T1–T7 (incl. after `setModel`, before commit): RPC prompt, `sendUserMessage` and `sendMessage` during the hold ⇒ 0 requests; after commit the new mode's model is used |
| TR-fail | failure injected at T6 after real `setModel`: 0 requests until the verified rollback; then requests use the previous mode |
| TR-ghost | rejection at T1 (`MODEL_NOT_FOUND`): 0 requests while TRANSITIONING; previous mode restored |
| TH1 / TH2 | thinking-level drift alone ⇒ BLOCKED, 0 requests; `/mode plan` restores the level and requests resume |
| CX1 | `openai-codex` built-in, `transport: "sse"`, strict worker: request reaches the mock over HTTP, **0 WebSocket upgrades**, no external egress |
| CX2 | same with `transport: "auto"` (interactive): a WebSocket upgrade is attempted and counted (instrumentation works) |
| CX3 | `openai-codex` over SSE in BLOCKED: prompt and extension message ⇒ 0 requests, 0 WebSocket frames |
| CX4 | strict worker with `transport: "auto"`: codex mode rejected with `TRANSPORT_NOT_ALLOWED` |
| I1–I10 | integration criteria (spec §15 M1), see the acceptance matrix in the M1 completion report |
| I11 | project config with implicit trust only: ignored with a notice; without a global config `DISABLED`: 0 requests while initializing (no mode applied) and a prompt **does** reach the provider: DISABLED is unmanaged, not fail-closed. With a global config: READY in the global default mode |
| I12 / I13 | project config with `--approve` / with a saved trust decision: READY in the project's default mode |
| I14 / I15 | `--mode-strict` / `--mode-protocol` with a trusted project config and no `--mode-config`: `BLOCKED(CONFIG_INVALID)`, 0 requests |
| I16 | `--mode-config` keeps precedence over a trusted project config |
| I17 / I17b | trusted project config invalid / symlinked outside `.pi/mode-manager/`: `BLOCKED(CONFIG_INVALID)`; the valid agent-dir config is not used |
| I14b | strict session with `--mode-config` is unaffected by a broken project `.pi` (symlink loop) |
| I17c | trusted project whose `.pi` is a symlink loop: `BLOCKED(CONFIG_INVALID)`, 0 requests; the valid agent-dir config is not used |
| I18 | `--name --approve` (Pi stores `--approve` as the session name): no approval, project config ignored; control `--name x --approve`: READY in the project mode |
| I19 | `/mode reload` in DISABLED: rejected with "Run Pi's /reload", state stays DISABLED (unmanaged), no false success or BLOCKED notice |
| I20 | unsupported protocol survives invalid then valid `/mode reload`; no successful transition or request |
| R23 (TUI) | shortcut works; `/mode reload` completes (notice on screen, one re-apply transition for the hash change) and leaves shortcuts unchanged; after Pi `/reload` the new key works, the old key is inert, one press = one transition; after Pi `/reload` to no shortcuts the old key has no effect; trusted project config gets shortcuts, implicitly trusted none |

I11–I20 and R23 (added 2026-12-13, review fixes included): PASS on Pi 1.9.1 and 1.10.0 (full M1 suite: 69 PASS, R15
OPEN as expected, on both; M0 suite identical to the recorded results on both). This does not change the
supported-version list.

**Runner exit status.** `tools/probes/run-m1.mjs` exits non-zero unless every cell that ran recorded its expected
verdict; a cell that ran without a verdict is recorded as ERROR. Expected non-PASS verdicts (the only exceptions):
**R15 = OPEN** (another extension's direct `modelRegistry.complete` call is outside the guarantee, ADR-0010 §4, M0
D15); any other verdict for R15 also fails the run. R22 and R23 run in `tools/probes/tui-mm.mjs`, which prints one
`TUI_RESULTS <json>` line with independent verdicts and evidence and exits non-zero unless both PASS; a missing line
records both as ERROR. The runner checks field types and counts, recomputes each verdict and the R23 checks,
and rejects missing or contradictory evidence as ERROR. TUI exit status must agree with the two results.

Strict enforcement for `openai-codex` modes is now claimed **for the tested paths** (CX1/CX3: prompt and extension
message over SSE). The other request paths were exercised with HTTP mock providers. The context gate runs before
any provider code, so they are expected to behave the same, but they are not separately proven for Codex.

### 6.3 Defect found by the suite and fixed

TR-T6 initially showed that a run started by another extension during a held transition triggered the mode
manager's `before_agent_start` tool filtering with the *previous* mode's allowlist. Pi applies `selectedTools` to
the active tool set, so this reset the tools and made T6 verification roll back the switch. No request leaked, but
the switch failed. Fix: prompt and tool injection run only in READY/RUNNING. TR-T6 passes in every run since.

### 6.4 Pi 1.10.0

The managed Pi installation was updated to **1.10.0** on 2026-12-12 11:28 (outside this work). It was then
validated on user request; see §7.

## 7. Pi 1.10.0 validation (2026-12-12)

Requested by the user. Procedure per ADR-0001 C1/C2: review changes, bump pins, re-run the full evidence.

**Shipped versions**: `pi-coding-agent`, `pi-ai`, `pi-agent-core`, `pi-tui`, `pi-schema` = `1.10.0`; `typebox` = `1.3.27`
(unchanged). Pins updated; `npm run check-host-pins` passes against the installed 1.10.0.

**Change review** (CHANGELOG plus a diff of the 1.9.1 and 1.10.0 `dist/` files the ADRs rely on):

| Area | Result |
|---|---|
| `core/extensions/types.d.ts` | additions only: `PendingNamespace`, `pi.registerPendingNamespace()`, `pi.getPendingNamespaces()`; no change to any API used |
| `modes/rpc/rpc-types.d.ts`, `core/model-registry.d.ts`, `core/session-manager.d.ts` | identical |
| `core/session-manager.js`, `core/sdk.js`, `main.js`, `modes/rpc/rpc-mode.js`, `core/extensions/runner.js`, `core/model-runtime.js`, `core/cache-warmer.js` | identical (apart from source-map lines) |
| `pi-agent-core` `agent-loop.js`, `agent.js`; `pi-ai` `api/lazy.js`, `api/openai-codex-responses.js`, `models.js` | identical |
| `core/agent-session.js` | one change: `before_agent_start` and `getSystemPromptOptions()` now receive options whose `model` names the current model. The mode manager only edits `sections` and `selectedTools` on that object; no effect |
| Breaking change (`codemode` `reachesTools` returns `[]`) | not used by the harness |

**Evidence on 1.10.0** (results: `tools/probes/results/m0-results.json`, `m1-results.json`; the 1.9.1 results are kept as
`*-1.9.1.json`):

| Suite | Result | Compared with 1.9.1 |
|---|---|---|
| unit + contract tests (type packages 1.10.0) | 174/174 | same |
| M0 suite (prototype gate) | 43 PASS, D8/D8e VACUOUS, D15 OPEN | verdicts identical for all 56 probes; behaviour findings P2, P2b, P5, P6, P8, P9, P10, P11, P12, P14, XT1, XT2 identical |
| M1 suite (real mode manager), 2 runs | 55 PASS, R15 OPEN, 0 FAIL/VACUOUS/ERROR | verdicts identical; same closing mechanism per run-time cell |

Only difference: P13 now lists two installed releases (`1.10.0`, `1.9.1`), so a rollback target exists. The rollback
procedure itself remains undocumented and untested.

**Decision**: `SUPPORTED_PI_VERSIONS = ["1.9.1", "1.10.0"]` (Linux evidence). *Amended 2026-12-14 (ADR-0011 §2.1):
support is per platform: Linux 1.9.1 and 1.10.0, macOS 1.10.0 only (§8).* The harness targets 1.10.0 by default (the pinned version).
`PI_PROBE_RELEASE=1.9.1` re-runs the evidence on 1.9.1 while that release remains installed.

## 8. Platforms: status per platform and evidence reconciliation (2026-12-14, ADR-0011)

Final macOS evidence: git `5303e2c` + uncommitted changes (51 files, diff hash `68186f4e424d…`, identical in all three
result files), macOS 26.2 (25C56) arm64, Node 24.12.0, Pi 1.10.0, Seatbelt `hardened+mach-allowlist` (profile hash
`06abaac53b46…`), 2026-12-14T00:17–00:22Z.

Rules (ADR-0011 §2.9): a guarantee is claimed for a platform only with **native** evidence on that platform, for the
revision in question. Every result file written since 2026-12-14 records its environment (git revision, dirty state
with a diff hash, OS, architecture, Node, Pi, sandbox backend, sandbox preflight). Older files lack it and are
identified by `ranAt` and the git history below.

### 8.1 Linux (Fedora 40): reconciliation of the earlier reports

| Evidence | Artifact | Revision | Status |
|---|---|---|---|
| M0 suite on 1.9.1 / 1.10.0: 56 probes, verdicts in §2/§7 | `results/m0-results-1.9.1.json` (2026-12-12T10:32Z), `results/m0-results.json` (2026-12-13T16:24Z) | working tree before commit `a16883e` (committed 2026-12-13 16:44Z with these files) | **historical**, artifact-backed |
| M1 suite, 56 cells (55 PASS, R15 OPEN) on 1.9.1 / 1.10.0 | `results/m1-results-1.9.1.json` (2026-12-12T10:49Z), `results/m1-results.json` (2026-12-13T16:29Z) | same | **historical**, artifact-backed |
| M1 cells **R23, I11–I20, I14b, I17b, I17c** (14 cells) "PASS on 1.9.1 and 1.10.0, 69 PASS" (§6) | **none committed**: both committed M1 files predate these cells and contain 56 cells | working tree of commit `3c05eb3` (2026-12-13 19:35Z), which also changed the mode manager and `run-m1.mjs` | **reported, not artifact-backed**. The prose claim stands as a historical report, but it is not verification of any recorded revision |
| anything on the current revision (`5303e2c` + the uncommitted cross-platform changes: probe harness, mode-manager `realpathSync.native`) | — | — | **not verified on Linux** |

There is no contradiction between "complete Fedora runs" and "14 unverified cells": the complete 69-cell Fedora
runs were reported in prose for a working tree that was never recorded as a result file. **Consequence:** Linux is a
supported platform on the basis of historical evidence. "Verified on both platforms" requires the mandatory native
Fedora rerun of the current revision (decision P5): M0, M1 (all 70 cells), the feasibility probes (`locks-abstract`,
`procs` /proc branch, `fs`, `pty`) and the Linux isolation-gap probe. The results go to `tools/probes/results/`
**without** overwriting the historical files: `results/linux/` from now on.

### 8.2 macOS (native)

| Item | Result | Artifact |
|---|---|---|
| unit + typecheck | 311 PASS, 1 skipped (the case-sensitive-volume containment test, which runs on Linux) | — |
| M0 suite under Seatbelt | 43 PASS, D8/D8e VACUOUS, D15 OPEN, behaviour findings identical; verdicts identical to the Fedora file for all 56 probes; C2 = `EPERM` (backend `seatbelt`) | `results/darwin/m0-results.json` |
| M1 suite under Seatbelt | 69 PASS, R15 OPEN (expected), incl. R22/R23 (TUI via `lib/pty.mjs`) and the 14 cells of §8.1 | `results/darwin/m1-results.json` |
| feasibility probes | 107 PASS, 0 FAIL, 45 INFO (14 probe runs, incl. process inspection and occupancy inside the test profile, lock-ownership negative control); see `docs/CROSS_PLATFORM_FEASIBILITY.md` §4 | `results/darwin/feasibility-results.json` |

macOS-specific limitations: ADR-0011 §2.3 (lock-file deletion/replacement window, nominal poll plus pre-operation
checks), §2.4 (no start time, environment or process-specific lock ownership: only re-verified live children are signalled;
orphans are resolved manually, an explicit v1 limitation), §2.5 (firmlink spellings fail closed for configuration authorization), §2.9 (test
isolation residuals; `sandbox-exec` deprecation policy; the test sandbox is not a general-purpose sandbox).

### 8.3 Status

| Platform | Pi | Mode manager (M1) | Fail-closed matrix (M0/M1) | Orchestrator (M2+) |
|---|---|---|---|---|
| Linux | 1.10.0, 1.9.1 | supported (historical evidence, §8.1) | verified historically; current revision pending the Fedora rerun | not implemented |
| macOS | 1.10.0 | supported (native evidence, §8.2) | verified natively on the recorded revision | not implemented |
| macOS | 1.9.1 | **unverified**: refused with `PI_UNSUPPORTED` unless `PI_HARNESS_ALLOW_UNTESTED_PI=1` | not run | — |

