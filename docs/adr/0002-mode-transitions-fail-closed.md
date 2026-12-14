# ADR-0002: Configuration-authoritative mode state machine with evidence-gated fail-closed enforcement

- Status: **Accepted** (final). The fail-closed claim remains **conditional** on Milestone 0 evidence (§7) and is
  scoped by session class (§6.1). Until the M0 gate passes, documentation must describe request blocking as
  "best-effort, unverified".
- Date: 2026-12-11
- Amended 2026-12-14 by ADR-0011: §7.1 isolation is per platform (Linux network namespace, macOS Seatbelt); evidence is per platform.
- Pi version verified: 1.9.1

## 1. Context

A previous extension reversed plan/build mappings, rewrote its config (the leftover
`~/.pi/agent/pi-plan-build.json` maps *both* `plan` and `build` to `anthropic/claude-opus-5-5`), selected Radius
after restart, and restored wrong models on resume.

Verified Pi 1.9.1 behaviour (bundled docs + `dist/` source):

| # | Fact | Source |
|---|---|---|
| V1 | `pi.setModel(model)` returns `false` only when no auth is *configured*; the inner call can still throw on `checkAuth`. It never writes settings, appends a `model_change` entry, then **resets the thinking level** to the per-model/global default, then emits `model_select`. No idle guard. | core/agent-session.js `setModel`, extension wrapper |
| V2 | `pi.setThinkingLevel` **silently clamps**; appends `thinking_level_change`; emits `thinking_level_select` with `void` (not awaited). | `setThinkingLevel` |
| V3 | `pi.setActiveTools` silently ignores unknown/hidden names; tools registered later are auto-activated unless `defaultActive:false`. | docs/extensions.md |
| V4 | Extension commands run even while streaming. | docs/rpc-commands.md |
| V5 | Resume restores the session's last model without emitting `model_select`. | docs/extensions.md |
| V6 | Built-in interactive `/model` calls `setModel(..., {persist:true})` and rewrites Pi `settings.json`. | modes/interactive/interactive-mode.js |
| V7 | The agent loop snapshots `model`/`reasoning` into the loop config when the run starts and refreshes them between turns (`prepareNextTurn`/`prepareRequest`); `transformContext` (`context` hook) runs immediately before `streamFunction` for each turn. | pi-agent-core/dist/agent-loop.js |
| V8 | All model traffic goes through `ModelRuntime.streamSimple → provider.streamSimple`: agent turns and retries (agent `streamFn`), compaction and branch summaries (`agent.streamFunction`), cache warming (`CacheWarmer` → `modelRuntime.streamSimple`), and extension calls via `ctx.modelRegistry.streamSimple/complete`. | core/sdk.js, cache-warmer.js, compaction/compaction.js, model-runtime.js |
| V9 | `before_provider_request` **cannot block**: handler exceptions are caught and logged and the request proceeds. | core/extensions/runner.js `emitBeforeProviderRequest` |
| V10 | `lazyStream` does **not** check `signal.aborted` before running setup (auth resolution, possible OAuth refresh, provider stream creation). Whether an aborted signal prevents network I/O depends on each provider implementation. | pi-ai/dist/api/lazy.js |
| V11 | Compaction (`session_before_compact`) and tree summaries (`session_before_tree`) are cancellable; cache warming can be stopped from `cache_warming_decision`, but the *last* handler returning an action wins. | docs/extensions.md |
| V12 | `pi.registerProvider(id, {api, streamSimple})` makes the composed provider call the extension `streamSimple` for models of that `api` instead of the built-in implementation. | core/provider-composer.js `streamWith` |
| V14 | `pi.appendEntry` → `SessionManager.appendCustomEntry` → `_appendEntry`: pushes to memory, then `_persist` (`appendFileSync`, **no fsync**). If persisting throws, the entry is removed from memory and the error is rethrown to the caller. The session file is **not created until the first user/assistant message exists**; before that, entries live only in memory. | core/session-manager.js `_appendEntry`, `_persist` |
| V13 | `hasConfiguredAuth` means credentials are *configured*. It does not prove they are valid, accepted remotely, or that the account has balance or quota. | model-registry.d.ts |

## 2. Decision summary

1. The mode config file is the only source of mode→model mappings. The extension never writes any config file,
   Pi `settings.json`, `auth.json`, `models.json` or `models-store.json`.
2. Exact resolution: `ctx.modelRegistry.find(provider, modelId)`. No fuzzy matching, no provider inference, no
   fallback. Virtual models (V8 routing) are rejected as mode targets.
3. Thinking level must be in `getSupportedThinkingLevels(model)`; otherwise it is a configuration error, never
   clamped.
4. **`allowManualOverride` defaults to `false`.** An external model or thinking change moves the manager to
   `BLOCKED(DRIFT)`. If the user opts in to manual overrides, the manager leaves managed mode explicitly (state
   `UNMANAGED`, §3). A mode label is never shown together with a model that does not match it.
5. One explicit state machine (§3) replaces independent flags.
6. One transition procedure (§4) with read-back verification of the complete effective configuration (§5),
   commit-after-verify, runtime rollback, and documented crash semantics.
7. Enforcement uses the simplest supported hooks (§6). The claim "zero outbound provider requests unless
   READY/RUNNING with a verified configuration" is made **only after** the M0 evidence gate (§7) passes, only for the
   proven paths, and only for **controlled workers** (§6.1). Interactive sessions are best-effort. If a path cannot be
   closed with supported APIs, the limitation is documented and the architecture is revised (§7.3). The mode manager
   does not replace or wrap Pi's provider runtime unless M0 proves the simpler hooks insufficient.
8. No paid model request is ever made to validate a mode or credentials.

## 3. Runtime state machine

State is a single discriminated union. No booleans that can contradict each other.

```ts
type Binding =
  | { kind: "mode"; modeId: string; expected: EffectiveConfig }                         // managed
  | { kind: "unmanaged"; lastModeId?: string; toolCeiling: string[]; since: string };    // explicit opt-out

type ManagerState =
  | { s: "DISABLED"; reason: "NO_CONFIG" }                     // no config file, standalone use only
  | { s: "INITIALIZING"; since: string }
  | { s: "READY"; binding: Binding }                            // idle, verified
  | { s: "TRANSITIONING"; from?: Binding; target: string; token: string }
  | { s: "RUNNING"; binding: Binding; runStartedAt: string }    // agent run in progress
  | { s: "BLOCKED"; code: BlockCode; message: string; remedy: string; lastBinding?: Binding };
```

`BlockCode`: `CONFIG_INVALID | PI_UNSUPPORTED | PI_CAPABILITY_MISSING | PROTOCOL_UNSUPPORTED |
PROTOCOL_UNREADABLE_ENTRY | MODE_REMOVED | APPLY_FAILED | ROLLBACK_FAILED | DRIFT | ENDPOINT_CHANGED |
TOOLS_DRIFT | INIT_FAILED | COMMIT_UNKNOWN`.

`DISABLED` exists only when **no** config file is found and `--mode-protocol` is absent (plain interactive use
without configuration). It makes no guarantees and says so in its startup notice and `/mode status`. With
`--mode-protocol` (orchestrated workers) a missing config is `BLOCKED(CONFIG_INVALID)`.

### 3.1 Transitions

| From | Trigger | Guard | To |
|---|---|---|---|
| (load) | factory, config found | — | INITIALIZING |
| (load) | factory, no config, no `--mode-protocol` | — | DISABLED |
| TRANSITIONING (from INITIALIZING) | verify + commit OK | — | READY |
| INITIALIZING | compat/config/protocol/restore/apply failure | — | BLOCKED |
| INITIALIZING | `session_start` restore/startup transition begins | `canInitialize()` | TRANSITIONING (internal, `from` = none) |
| READY | `/mode <id>`, shortcut, cycle, `/mode reload` re-apply | `canTransition()` | TRANSITIONING |
| READY | `agent_start` | — | RUNNING |
| READY / RUNNING | drift detected (§5.3) | `allowManualOverride=false` | BLOCKED(DRIFT) (+ `ctx.abort()` if running) |
| READY / RUNNING | drift detected | `allowManualOverride=true` | same state with `binding := unmanaged` (entry `mode-manager.unmanaged` appended) |
| READY | `/mode off` | `allowManualOverride=true` | READY(unmanaged) |
| RUNNING | `agent_settled` | full re-verification passes | READY |
| RUNNING | `agent_settled` | re-verification fails | BLOCKED |
| TRANSITIONING | verify + commit OK | — | READY(mode) |
| TRANSITIONING | failure, runtime rollback verified | — | READY(previous binding) |
| TRANSITIONING | failure, rollback fails / no previous binding | — | BLOCKED(APPLY_FAILED / ROLLBACK_FAILED) |
| TRANSITIONING (recovery from BLOCKED) | failure, runtime re-applied to the pre-attempt snapshot | — | BLOCKED (same code as before, `lastError` updated) |
| BLOCKED | `/mode <id>` | `canRecover(code)` | TRANSITIONING (`from` = `lastBinding` or none) |
| TRANSITIONING | commit outcome unknown (§4.5) | — | BLOCKED(COMMIT_UNKNOWN) |
| BLOCKED | `/mode reload` | config now valid | INITIALIZING → … |
| any | `session_shutdown` | — | (instance discarded) |

### 3.2 Permitted operations per state

| Operation | DISABLED | INITIALIZING | READY | TRANSITIONING | RUNNING | BLOCKED |
|---|---|---|---|---|---|---|
| Provider request (any path, §6) | Pi default | **deny** | allow if matches binding | **deny** | allow if matches binding | **deny** |
| User/RPC/extension prompt (`input`) | pass | **deny** | pass | **deny** | pass (queued; checked again at request time) | **deny** |
| `/mode <id>` | explain config | reject | yes | reject `TRANSITION_IN_PROGRESS` | reject `AGENT_BUSY` | yes (recovery) |
| `/mode status|list` | yes | yes | yes | yes | yes | yes |
| `/mode reload` | reject; use Pi's `/reload` | reject | yes | reject | defer managed re-apply until idle (marks `stale`) | except restart-required codes (§3.3) |
| Compaction / tree summary | Pi default | cancel | allow | cancel | allow | cancel |
| Cache warming | Pi default | stop | allow if matches | stop | allow if matches | stop |
| Tool calls | Pi default | block | allowlist | block | allowlist | block |

A deferred reload is re-read at settlement before publishing READY. Entering BLOCKED discards the pending
reload with a notice. Manual recovery uses the committed configuration, subject to fresh source authorization;
it never applies a discarded candidate. Restart-required blocks are absorbing for the lifetime of the manager.

In `UNMANAGED`, the tool allowlist is the **tool ceiling** of the last mode (or `[]` if none): leaving managed
mode never widens tools. Provider requests in `UNMANAGED` are allowed only if the provider is in
`allowedProviders` (when configured). The status line shows `UNMANAGED · provider/model` and no mode label.
`UNMANAGED` is never restored after restart; restart follows §4.4.

### 3.3 Runtime idleness vs. transition eligibility

Runtime idleness is a property of Pi; eligibility is a property of the state machine. They are separate functions.

```ts
// Pi runtime only — independent of ManagerState
runtimeIdle() = ctx.isIdle()              // false during runs, tool execution, automatic retries/backoff, queued continuation
             && !ctx.hasPendingMessages()  // steering / follow-up queues empty
             && !compactionInProgress      // session_before_compact … session_compact / session_compact_failed

canInitialize()       = state.s === "INITIALIZING" && invokedFrom === "session_start"
canTransition()       = state.s === "READY" && runtimeIdle()
canRecover(code)      = state.s === "BLOCKED" && runtimeIdle() && RECOVERABLE_BY_MODE_COMMAND.has(code)
```

| BlockCode | Recovery path |
|---|---|
| `DRIFT`, `APPLY_FAILED`, `ROLLBACK_FAILED`, `MODE_REMOVED`, `TOOLS_DRIFT`, `ENDPOINT_CHANGED`, `PROTOCOL_UNREADABLE_ENTRY`, `INIT_FAILED`, `COMMIT_UNKNOWN` | `/mode <id>` (`canRecover`); the transition re-checks the cause (e.g. endpoint/tools must now verify) |
| `CONFIG_INVALID` | `/mode reload` with a valid config → INITIALIZING → restore |
| `PI_UNSUPPORTED`, `PI_CAPABILITY_MISSING`, `PROTOCOL_UNSUPPORTED` | not recoverable in-process; restart with a supported Pi / correct flags |

Asynchronous `thinking_level_select` events are never used as state: drift checks read
`pi.getThinkingLevel()` at check time, and events arriving during `TRANSITIONING` are ignored. A delayed event
from an earlier change therefore cannot cause a false drift or a false "verified".

### 3.4 Tool policy composition

Three sources, combined deterministically and **recomputed from configuration on every transition** (the current
active set is never an input):

1. **Pi-level selection** (`--tools`, `--exclude-tools`, `--no-tools`, `--no-builtin-tools`, `defaultTools`
   setting): owned by Pi and not readable through a supported API. The manager never tries to bypass it.
   **Verified (M0 XT1/XT2):** tools excluded at this level are not registered and cannot be re-enabled by
   `setActiveTools`, so Pi flags are a hard restriction the orchestrator may use.
2. **Explicit deny set** = `deniedTools` in the mode config ∪ `--mode-deny-tools a,b,…` (flag used by the
   orchestrator). This is the higher-level policy the manager knows about and never overrides.
3. **Mode allowlist** = `tools` (required) ∪ present `optionalTools`.

`effectiveTools(mode) = (required ∪ presentOptional) \ denied`.
A required tool in the deny set ⇒ `TOOL_DENIED` (config error for static config; transition error for flags). An
optional tool in the deny set is skipped and reported. A required tool Pi does not register or will not activate ⇒
`TOOL_UNKNOWN` / `VERIFY_FAILED(tools)`.

Consequence: plan (read-only) → build re-enables `edit/write/bash` because they are registered and allowed by
(1) and (2); the manager does not need to remember what the previous mode disabled. Tools removed by (1) or (2)
stay unavailable. The initial `UNMANAGED` tool ceiling is `effectiveTools(lastMode)`. On reload subtract the new deny set
from the **current** ceiling, narrow and verify the runtime, then install the configuration and narrowed ceiling
together. Lifting a denial cannot widen this ceiling; only a new managed transition establishes a new binding.

## 4. Transition procedure and rollback semantics

### 4.1 Steps

| Step | Action | Pi side effects |
|---|---|---|
| T0 | Guard: `canInitialize()` / `canTransition()` / `canRecover(code)`; state := TRANSITIONING (synchronously, before any `await`) | none |
| T1 | Resolve target from **current** config: model exists, not virtual, credentials configured (V13 wording), thinking supported, required tools registered, endpoint allowed (§5.2) | none |
| T2 | Snapshot runtime: model, thinking, active tools, endpoint fingerprint, binding | none |
| T3 | `setModel` if provider/id differ | appends `model_change`; emits `model_select`; resets thinking (V1) |
| T4 | `setThinkingLevel(configured)` | may append `thinking_level_change`; async event |
| T5 | `setActiveTools(effectiveTools(mode))` (§3.4) | may append system-prompt/tool deltas at next request |
| T6 | Verify complete effective configuration (§5) | none |
| T7 | **Logical commit:** `appendEntry("mode-manager.transition", {ok:true, commitToken, …})`, then read back the active branch (§4.5) | appends custom entry |
| T8 | state := READY(mode) (in-memory, synchronous); then publish: status line, `pi.events.emit("mode-manager:changed")` | UI only |

Failure in T1–T6 ⇒ runtime rollback (§4.2), then `appendEntry("mode-manager.transition", {ok:false, error})`.

### 4.2 Runtime rollback vs. session-history rollback

- **Runtime rollback** re-applies the T2 snapshot (model → thinking → tools) and verifies it. This restores live
  behaviour. It appends further `model_change`/`thinking_level_change` entries.
- **Session history is never rolled back.** Pi's session is append-only; `model_change` and
  `thinking_level_change` entries written by T3/T4 or by rollback remain. They are treated as **non-authoritative
  noise** by the mode manager. The only authoritative record of the logical mode is the last
  `mode-manager.transition` entry with `ok:true` on the active branch.
- The transition is therefore *not* atomic at the Pi level; it is atomic at the **logical** level: either a
  committed transition entry exists (and was written only after T6 verification) or it does not.

### 4.3 Crash during a transition

| Crash after | Persisted | On restart |
|---|---|---|
| T0–T2 | nothing | INITIALIZING; restore per §4.4 |
| T3 | `model_change` to target model | Pi restores the target model; manager ignores it, restores last committed mode (or default), re-applies → `model_change` back |
| T4 / T5 | `model_change` + `thinking_level_change` | same as above |
| T6 (verified, not committed) | same as above | same as above: transition is considered **not** to have happened |
| T7 | committed entry **if** it reached the file (V14: only after the session has a conversation, no fsync) | committed mode restored (subject to §4.4 and §8); if the entry never reached the file, the transition is treated as not having happened |

In every case the manager is INITIALIZING until the restore transition commits, so §6 blocks all requests in that
window.

### 4.4 Restore on `session_start`

| `reason` | Target |
|---|---|
| `startup` | `--agent-mode` if given; else last committed entry on branch if `restoreSessionMode`; else `defaultMode` |
| `resume` | last committed entry if `restoreSessionMode`; else `defaultMode` |
| `new` | `defaultMode` |
| `fork` | last committed entry on the forked branch; else `defaultMode` |
| `reload` | last committed entry on branch; else `defaultMode` |

The committed entry contributes **only `modeId`**. Its `applied` values and any `model_change` entries are never
used to set runtime state. Unreadable protocol ⇒ `BLOCKED(PROTOCOL_UNREADABLE_ENTRY)` (ADR-0001 C3). Removed
mode ⇒ §8.

### 4.5 Commit (T7) and publication (T8) failure semantics

"Committed" means **logical commit**: the transition entry is present on the active branch of the in-memory
`SessionManager`. It does not mean durable on disk. Pi does not fsync (V14), and before the first user/assistant
message the session file does not exist at all, so a crash can lose a logical commit. That is safe: on restart,
everything is re-derived from config, and a lost commit just means the restore uses an older entry or `defaultMode`.
Nothing claims durability that Pi does not provide.

Each commit carries a random `commitToken`. After `appendEntry`:

| Outcome | Detection | Action |
|---|---|---|
| Definitely failed | `appendEntry` threw **and** the read-back of `ctx.sessionManager.getBranch()` does not contain an entry with `commitToken` (Pi removes it from memory on persist failure, V14) | runtime rollback to the T2 snapshot (§4.2); state := previous binding (READY) or BLOCKED if rollback fails; `ok:false` entry is attempted (best-effort; its failure is only logged) |
| Committed | read-back contains the entry with `commitToken` as the branch leaf's latest mode entry (whether or not `appendEntry` threw) | proceed to T8 |
| Unknown | read-back itself throws, or the result is inconsistent (e.g. entry present but not on the active branch) | state := BLOCKED(COMMIT_UNKNOWN); requests denied; recovery = `/mode <id>` or restart, both of which reconcile by re-reading the journal (last readable `ok:true` entry) and re-applying from config |

For a reload, resolve against the candidate without replacing the serving configuration. After the last await,
verify runtime and authorization before T7. Its success entry describes the target, not a READY publication.
Recheck both after read-back; if either fails, preserve the committed entry and block without publishing READY.
Otherwise install the configuration and binding together before publication. A pre-commit failure can restore
READY only after verifying the previous runtime and current source authorization, including on T1 rejection.

T8 (status line, `setStatus`, `pi.events.emit`, notifications) is publication only. A failure there **does not**
change the committed state: the state machine already holds READY(mode). The error is logged, `uiDirty` is set,
and publication is retried on the next state change, `turn_start`, `agent_settled`, and every `/mode status`.

## 5. Complete effective configuration

### 5.1 Verified fields (T6, `agent_settled`, and drift checks)

```ts
interface EffectiveConfig {
  modeId: string;
  provider: string;            // ctx.model.provider
  modelId: string;             // ctx.model.id
  api: string;                 // ctx.model.api
  thinkingLevel: string;       // pi.getThinkingLevel() — must equal configured value exactly
  tools: string[];             // sorted pi.getActiveTools() — must equal effectiveTools(mode) exactly
  transport: string;           // pi.getSettings().transport ?? "auto", captured at initialization (ADR-0003 §4.4)
  endpoint: EndpointFingerprint;
  configHash: string;
}
interface EndpointFingerprint {
  modelBaseUrl: string;                    // ctx.model.baseUrl
  providerBaseUrl?: string;                // ctx.modelRegistry.getProvider(provider)?.baseUrl
  extensionOverride: boolean;              // getRegisteredProviderConfig(provider) or getRegisteredNativeProvider(provider) present
}
```

Credentials, headers and API keys are never read into the fingerprint or logged.

### 5.2 Endpoint policy

- Config may pin `providers.<id>.baseUrl` (exact string). If pinned, `modelBaseUrl` must equal it.
- If not pinned, the fingerprint observed at the first successful transition of the process is recorded and any
  later change ⇒ `BLOCKED(ENDPOINT_CHANGED)`. `/mode status` prints the endpoint so the user can pin it.
- `extensionOverride: true` (another extension re-registered the provider) ⇒ error unless the mode config sets
  `providers.<id>.allowExtensionOverride: true`.
- Model identity alone is not trusted: the same provider/model id behind a different endpoint is a different
  configuration.

### 5.3 Drift detection

`checkDrift()` compares actual `EffectiveConfig` with the binding's expected value. It runs on `model_select`,
`thinking_level_select`, `agent_start`, `turn_start`, inside the `context` hook, and on `agent_settled`.

- Model/thinking/endpoint mismatch ⇒ §3.1 drift rules.
- **Extra active tools** (late registration auto-activation, another extension calling `setActiveTools`):
  re-narrow with `setActiveTools(expected)` (restoring configuration, never widening), append a diagnostic custom
  entry `mode-manager.tool-drift`, notify once per tool. Enforcement does not depend on re-narrowing succeeding:
  `before_agent_start` filters `selectedTools` and the `tool_call` gate blocks anything outside the allowlist,
  including nested calls.
- **Missing required tools** (unregistered/hidden by another extension) ⇒ `BLOCKED(TOOLS_DRIFT)`; never silently
  continue with fewer tools than configured.

### 5.4 Authentication wording

Validation and status say "credentials configured" / "no credentials configured". They never say "authenticated"
or "available". Remote rejection, expired keys, quota or balance problems surface only when a real request is made
by the user's own work, and are reported as provider errors. No probe requests are sent.

## 6. Enforcement layers

| Layer | Hook | Paths covered |
|---|---|---|
| L1 | `input` → `{action:"handled"}` unless READY/RUNNING | interactive, RPC, SDK prompts, `sendUserMessage` |
| L2 | `context` → `checkDrift()` comparing the **actual** `ctx.model`/thinking/endpoint against the binding; on deny `ctx.abort()` | every agent-loop turn incl. steering/follow-up/retries/continuations (V7), for **any** provider, configured or not (e.g. Radius) |
| L3 | `session_before_compact` / `session_before_tree` → `{cancel:true}` on deny | compaction (manual/threshold/overflow), tree summaries |
| L4 | `cache_warming_decision` → `{action:"stop"}` on deny or model mismatch | cache warming |
| L6 | `tool_call` gate + `before_agent_start` tool filter | tool execution (not a request gate) |

L2 is provider-agnostic: it does not intercept providers, it refuses to proceed whenever the session's actual
model is not the expected one, so an unconfigured provider such as Radius is denied by the same comparison.

Not covered by any layer, by design: model calls made by **other extensions** through `ctx.modelRegistry` or
`pi-ai/compat` with a model of their choosing. The MVP does not defend against arbitrary or malicious extensions.

A provider-level gate (`pi.registerProvider(id, {api, streamSimple})`, V12) is **not part of the design**. It would
only cover the providers it wraps (not, for example, Radius unless every registered provider were wrapped), and it
replaces Pi's built-in streaming implementation. It is reconsidered only if M0 shows a concrete path that L1–L4
cannot close and that cannot be closed by disabling the corresponding automatic behaviour.

### 6.1 Guarantee classes

| Session class | Definition | Guarantee |
|---|---|---|
| **Controlled worker** | started by the orchestrator: `--no-extensions` + explicit `-e` list (mode manager, orchestrator, listed extensions), `--mode-protocol`, `--mode-strict` | fail-closed for every path proven in M0; no other extension can issue model calls |
| **Interactive** | any other Pi process with the mode manager installed | best-effort: same layers, but other loaded extensions may call models directly, and the user may run unmanaged Pi processes |

`/mode status` and the README state which class applies.

## 7. Milestone 0 evidence gate

### 7.1 Instrumentation

All automated probes and tests run **without external network access** and with no real credentials:

1. **Network isolation:** Pi processes and the mock server run inside an unprivileged user+network namespace
   (`unshare --user --map-root-user --net`, loopback only). Any external connect fails. If namespaces are
   unavailable, the probe refuses to run (no silent fallback to the host network).
2. **Egress log (every attempt):** a preload module (`NODE_OPTIONS=--require <netlog>`) wraps `net.connect`,
   `tls.connect`, `dns.lookup`, `http(s).request` and `globalThis.fetch`/undici dispatch, appending
   `{ts, pid, kind, host, port, path?}` to a JSONL log. This detects unintended external destinations (including
   OAuth token endpoints and WebSocket connects) even though they fail inside the namespace.
3. **Request counter (every request):** the local mock LLM server counts **HTTP requests** (not connections) per
   method/path, including requests on reused keep-alive connections, and counts WebSocket upgrades **and**
   client→server frames on already-open WebSocket connections.
4. **In-process:** faux provider call counts for paths that do not use HTTP.
5. **Deny marker:** a test helper extension listens for `mode-manager:changed` and posts
   `POST /__mark {state}` to the mock (excluded from counts). Each counted request is classified as
   **pre-deny** (request start before the marker) or **post-deny**. Only post-deny requests are violations. The
   design does not promise cancellation of requests already dispatched before the deny transition.
6. **Positive controls (required in every run):** (a) one permitted prompt in READY produces ≥1 counted request,
   ≥1 egress-log entry to the mock, and the expected faux/HTTP response; (b) a deliberate external connect from
   inside the namespace appears in the egress log and fails; (c) a request on a reused keep-alive connection is
   counted; (d) a WebSocket frame on an open connection is counted. A run without passing positive controls is
   invalid.
7. **OAuth refresh:** a temp `auth.json` with an expired OAuth credential for a provider that uses OAuth; any
   refresh attempt appears in the egress log and counts as outbound traffic.

Built-in provider implementations are exercised by pointing them at the mock via a temporary `models.json`
`baseUrl` override (or `registerProvider(id, {baseUrl})` from a test extension) inside `--agent-dir <tmp>`.


**Amendment 2026-12-14 (ADR-0011 §2.8).** Item 1 applies per platform. Linux: unchanged (user+network namespace,
`PROBE_SANDBOX_BACKEND=netns`). macOS: Seatbelt (`sandbox-exec`) with a profile that denies every network operation
except loopback TCP to mock sockets that the launcher binds and passes in, denies LaunchServices, launchd job
creation and Apple Events, restricts mach-lookup to an allowlist, and is verified by a preflight in every run. A missing backend or a failed preflight
⇒ the suite refuses to run; egress logging (item 2) is never a substitute. Positive control C2 must fail with the
backend's enforcing error (`ENETUNREACH` / `EPERM`). The gate (§7.3) is evaluated per platform; results live in
`tools/probes/results/` (Linux) and `tools/probes/results/darwin/` and record the exact environment.

### 7.2 Matrix (every deny cell must show **0** post-deny HTTP requests, WebSocket frames, egress attempts and faux calls)

Paths × states:

- Paths: P1 interactive prompt (TUI driven through a pseudo-terminal), P2 RPC `prompt`, P3 SDK
  `session.prompt()`, P4 `pi.sendUserMessage`, P5 `pi.sendMessage(..., {triggerTurn:true})`, P6 steering message
  queued before the deny state, P7 follow-up message queued before the deny state, P8 automatic retry after a
  retryable provider error, P9 `turn_end`/`agent_before_settle` continuation, P10 threshold compaction, P11 overflow
  compaction, P12 manual `/compact`, P13 tree summary, P14 cache warming, P15 another extension calling
  `ctx.modelRegistry.complete`, P16 a run that captured its model/config **before** the state became deny and
  continues into a new turn after it.
- States: INITIALIZING, TRANSITIONING, BLOCKED (each code family), RUNNING with drifted model (strict),
  RUNNING with changed endpoint, RUNNING with an unauthorized provider.
- **Unauthorized/unconfigured providers:** the session model is switched (via RPC `set_model`, startup default, or
  resume of a session whose last model is another provider) to (a) a provider not listed in `allowedProviders` and
  not used by any mode, and (b) a Radius-like dynamic provider. Every path P1–P14 must produce zero post-deny
  requests. P15 (another extension calling a model directly) is recorded but expected to be **open** and is
  documented as outside the guarantee (§6).
- Result reporting distinguishes controlled-worker runs from interactive runs (§6.1).

For each layer the probe records which paths it closes. Specific questions:

1. Does `ctx.abort()` inside `context` prevent *all* network I/O (including OAuth refresh in `prepareRequest` and
   WebSocket connects) for built-in provider implementations? Measured at the socket level for each provider api
   used by the user's config (`anthropic-messages`, DeepSeek's api, `openai-codex` transport).
2. For P16, does the run's captured model/config bypass L2? (V7 says `transformContext` runs before each turn's
   stream; verify.)
3. Do requests that were **already dispatched** before the deny marker complete, and are later requests
   (retries, next turns, compaction) denied? Report pre-/post-deny counts separately.
4. With `--exclude-tools x` / `--tools a,b`, can `pi.setActiveTools` activate `x` (probe X-TOOLS)? Determines §3.4 (1).

### 7.3 Decision rule

- If L1–L4 produce zero post-deny requests for every deny cell in controlled-worker runs ⇒ adopt as is.
- Else ⇒ for each open path, first try to disable the automatic behaviour in managed sessions; a provider-level
  gate is considered only if that is impossible, and only with its coverage limits stated. Otherwise the path is
  documented as a limitation and the architecture is revised before M1:
  - disable the uncovered automatic path in managed sessions (e.g. RPC `set_auto_compaction false`, cache warming
    off via `cache_warming_decision`), or
  - restrict orchestrated workers to configurations where the path cannot occur,
  - and the docs must not use the term "fail-closed" for those paths.

### 7.4 Results (Milestone 0, 2026-12-11)

Full evidence: `docs/COMPATIBILITY.md`. Summary:

- L1–L4 (+L6) produced **zero post-deny requests, WebSocket frames and external egress attempts** in every exercised
  deny cell (**23 PASS cells**: RPC, SDK and interactive TUI prompts, extension messages, steering, follow-up, retries,
  continuations, captured-config turns, manual/threshold/overflow compaction, tree summaries, cache warming,
  unlisted and built-in providers, mid-run drift, endpoint change, expired OAuth refresh), each backed by a positive
  control. Stable across repeated runs. (An earlier summary said "24 cells"; that miscounted the 24 numbered
  matrix rows, one of which is D15 — OPEN, not blocked. The two VACUOUS cells D8/D8e are not counted.)
- `ctx.abort()` in `context` runs before auth resolution: no OAuth refresh traffic after deny.
- **Adopted as is; no provider wrappers.**
- Open, documented: direct model calls by other extensions (D15; closed for controlled workers by loading no other
  extensions) and WebSocket transports (not exercised; decision U12, ADR-0003 §4.4). Fail-closed is not claimed for either.
- §3.4 (1) resolved: Pi-level `--tools` / `--exclude-tools` remove tools from the registry; `setActiveTools` cannot
  re-enable them (XT1, XT2). A mode requiring such a tool fails with `TOOL_UNKNOWN`.

## 8. Configuration hash and config changes between sessions

- `configHash = sha256("pi-mode-manager/config-hash/v1\n" + canonicalJson({ config: parsedConfigWithDefaults,
  prompts: [{ path: relativePath, sha256: sha256(fileBytes) }, …sorted by path] }))`, where `canonicalJson` sorts
  object keys, has no insignificant whitespace, and keeps array order. Absolute paths and timestamps are excluded,
  so the same config on the same files produces the same hash.
- Every transition entry records the hash.
- On restore, a hash different from the entry's hash triggers full revalidation of the current config and
  re-resolution of `modeId` against the **current** definition. Historical `applied` values are never restored.
  `/mode status` shows `config changed since this mode was committed (abc123 → def456)`.
- If the committed `modeId` no longer exists ⇒ `BLOCKED(MODE_REMOVED)` with the remedy
  `run /mode <id> to choose a mode (available: …)`. No automatic fallback to `defaultMode`, because that would
  silently change provider/model for a resumed conversation.
- `restoreSessionMode:false` ignores history, so neither rule applies; `defaultMode` is used as configured.

## 9. Consequences

- Users see explicit BLOCKED states with remedies instead of silent substitution.
- Manual `/model` use is off by default; if enabled, it is a visible exit from managed mode, never a mislabelled
  mode.
- The fail-closed guarantee is evidence-based; its scope is published in `docs/COMPATIBILITY.md` after M0.
- Example configs use supported thinking levels (`deepseek/deepseek-v4-pro`: `off | high | max`).

## 10. Required regression tests (in addition to the M0 matrix)

- Recovery reachability: from each recoverable BLOCKED code, `/mode <id>` while runtime idle reaches READY;
  while runtime busy it is rejected with `AGENT_BUSY` and the state stays BLOCKED; non-recoverable codes reject
  `/mode <id>` with the documented remedy. `canInitialize`/`canTransition`/`canRecover` unit-tested for every state.
- Commit semantics: fault-injected `appendEntry` (throw before memory append, throw after memory append, read-back
  throws) yields respectively rollback, committed, BLOCKED(COMMIT_UNKNOWN). Publication failure keeps READY(mode)
  and is retried.
- Tool ceilings: plan → build restores `edit/write/bash`; with `--mode-deny-tools bash` build fails with
  `TOOL_DENIED` (required) or skips it (optional); UNMANAGED never exceeds `effectiveTools(lastMode)`.

- Delayed `thinking_level_select` from an earlier change delivered after commit and during a later TRANSITIONING:
  no false drift, no false verification.
- Partial transition failure at each of T3, T4, T5, T6 (fault injection through `PiPort`): runtime rollback
  verified, `ok:false` entry written, no `ok:true` entry, requests denied while TRANSITIONING.
- Rollback failure ⇒ BLOCKED(ROLLBACK_FAILED), zero requests.
- Crash simulation after each step (kill the RPC worker between steps via a test hook): restart restores the
  committed mode only.
- Late tool registration during READY and RUNNING: re-narrowed, never executed.
- Required tool removed ⇒ BLOCKED(TOOLS_DRIFT).
- Endpoint change via models.json reload / provider re-registration ⇒ BLOCKED(ENDPOINT_CHANGED), zero connections.
- Config changed between sessions: hash change ⇒ revalidation; removed mode ⇒ BLOCKED(MODE_REMOVED).
- `allowManualOverride=false`: simulated `/model` ⇒ BLOCKED(DRIFT), zero connections afterwards.
  `true`: ⇒ UNMANAGED, tools not widened, no mode label shown.
