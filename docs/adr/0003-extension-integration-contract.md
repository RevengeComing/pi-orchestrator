# ADR-0003: Mode manager ↔ orchestrator integration through Pi's own surfaces

- Status: **Accepted** (final, with corrections H1–H7 and clarifications K1–K3, approved 2026-12-11)
- Date: 2026-12-11
- Pi version verified: 1.9.1

## 1. Context

The orchestrator runs in a *control* Pi; each agent runs in a separate *worker* Pi (`pi --mode rpc`, ADR-0004).
The mode manager that matters lives inside the worker, so an in-process API is unreachable, and `pi.events` is
in-process only. This ADR defines the integration using **only** existing Pi surfaces: CLI flags, RPC commands and
events, and custom session entries. No separate RPC framework, socket, or cross-process event bus is introduced.

Verified Pi 1.9.1 facts (docs, `dist/`, M0 probes):

| # | Fact | Source |
|---|---|---|
| F1 | `pi.registerFlag()` flags are readable in `session_start`, including with `--mode rpc --no-extensions -e …` | M0 P7 |
| F2 | Unknown CLI flags print `Error: Unknown option` and Pi continues with exit code 0. A flag proves nothing about which extensions loaded | verified manually |
| F3 | RPC `prompt` with `/name` runs an **extension** command handler to completion before responding `disposition:"handled"`. Handler exceptions are caught and still reported as `handled` | core/agent-session.js `_tryExecuteExtensionCommand`; M0 P5 |
| F4 | If no extension command matches, the `/…` text continues as an **ordinary prompt** (template/skill expansion, then the model) | core/agent-session.js `prompt` |
| F5 | Duplicate command names are renamed `name:1`, `name:2`; the bare name then does not exist and falls under F4 | docs/extensions.md `registerCommand` |
| F6 | RPC `get_commands` returns `{name, description, source: "extension"|"prompt"|"skill", sourceInfo: {path, source, scope, origin, baseDir?}}` | docs/rpc-commands.md; `RpcSlashCommand` |
| F7 | `pi.appendEntry` emits RPC event `entry_appended {entry}` (with `id`, `parentId`); `get_entries {since}` returns entries strictly after `since` in append order across **all** branches, plus `leafId`; unknown `since` ⇒ `success:false` | docs/json.md, rpc-mode.js; M0 P11, P12 |
| F8 | `get_state` is a fixed `RpcSessionState` (model, thinkingLevel, isStreaming, isCompacting, sessionId, sessionFile, pendingMessageCount, …). No custom entries, no mode metadata, no active tools | M0 P14 |
| F9 | The RPC command set has no reload command. A reload can only be started by an extension (`ctx.reload()` in a command context) | docs/rpc-commands.md, docs/extensions.md |
| F10 | `--session-id <uuid>` opens/creates exactly that session | M0 P6 |
| F11 | Ordering of `entry_appended` relative to the command's RPC response was entry-first in M0 P5, but this is not a documented guarantee | M0 P5 |

## 2. Decision: the contract (protocol v1)

| Direction | Surface | Purpose |
|---|---|---|
| orchestrator → worker | `--mode-protocol 1` | requested protocol (exact match) |
| orchestrator → worker | `--mode-instance <nonce>` | **per-launch** worker instance id (H1) |
| orchestrator → worker | `--mode-config <path>` | the exact config file the orchestrator validated |
| orchestrator → worker | `--agent-mode <id>`, `--mode-strict`, `--mode-deny-tools <list>` | startup mode and policy |
| orchestrator → worker | RPC `prompt` `"/mode <id> --request <token>"` | mode switch request (only after H7 checks) |
| worker → orchestrator | entry `mode-manager.hello` | initialization report for this instance (H1) |
| worker → orchestrator | entry `mode-manager.transition` | result of every transition attempt (H2) |
| worker → orchestrator | RPC `get_state` | independent check of session id, model, thinking level, idleness |
| worker → orchestrator | RPC `get_commands` | command ownership (H7) |
| orchestrator → worker | RPC `prompt` `"/orch-task <taskId>"` | task correlation before the task prompt (ADR-0005 §6.4) |
| worker → orchestrator | entries `orchestrator.task-begin`, `orchestrator.task-settled` | crash-recovery evidence (ADR-0005 §6.3–§6.4) |
| orchestrator (read-only) | mode config file | workflow validation and config hash (H6) |

Three concerns stay separate:

- **Protocol compatibility**: exact protocol version, strict schemas (ADR-0001 C3).
- **Runtime verification**: hello/transition correlation plus `get_state` (this ADR).
- **Security enforcement**: the worker-side mode manager layers (ADR-0002). Nothing in this ADR replaces them.
  The active tool set reported in entries is **worker-provided information**, never treated as verified RPC state.

## 3. H1 — Handshake bound to the worker instance

- For every launch the orchestrator generates `instanceId` = 128 random bits, base64url. It is never reused, also
  not for a restart of the same session.
- The mode manager reads `--mode-instance` in `session_start`. If `--mode-protocol` is present and
  `--mode-instance` is missing or malformed, the state is `BLOCKED(PROTOCOL_UNSUPPORTED)`.
- **`mode-manager.hello` is written once per `session_start`, after the initialization attempt has finished**
  (success or failure), so it reports the initialization result, not only that the extension loaded:

```ts
interface ModeHelloEntryV1 {
  protocol: 1;
  instanceId: string;                 // echo of --mode-instance
  sessionId: string;                  // ctx.sessionManager.getSessionId()
  startReason: "startup" | "reload" | "new" | "resume" | "fork";
  requestedProtocol: number;
  supportedProtocols: number[];
  readableProtocols: number[];
  piVersion: string;
  extensionVersion: string;
  configPath: string;
  configHash: string | null;          // null when the config could not be loaded
  init: {
    state: "READY" | "BLOCKED";
    modeId?: string;                  // READY only
    transitionEntryId?: string;       // the committed startup transition entry (READY only)
    transport?: string;               // effective transport captured at initialization (worker-reported, §4.4)
    blockCode?: string;               // BLOCKED only
    message?: string;
  };
  at: string;
}
```

- **Loaded vs. ready**: "loaded" is proven by a hello with a matching `instanceId`; "ready" requires
  `init.state === "READY"` plus the checks below. A hello with `BLOCKED` means loaded but not usable.
- **Acceptance rule.** The orchestrator accepts a hello only if all of these hold:
  1. `instanceId` equals the nonce of **this** launch;
  2. `sessionId` equals the pre-assigned session id and `get_state.sessionId`;
  3. the entry is on the active branch (§6);
  4. `protocol` and `requestedProtocol` are 1 and 1 ∈ `supportedProtocols`;
  5. `piVersion` equals the controller's `pi --version`;
  6. `configHash` equals the hash the orchestrator validated (H6);
  7. `init.state === "READY"`, **`init.modeId` equals the requested startup mode (`--agent-mode`)**,
     `init.transitionEntryId` resolves to an `ok:true` transition entry with the same `instanceId` and the same
     `modeId`, its `stateAfter` is `{state: "READY", modeId: <requested>}`, and its `applied` model and thinking level
     equal `get_state`;
  8. the transport rule of §4.4 holds for the startup mode.
  9. an `orchestrator.session-lock` entry (ADR-0006 §5.1) with `role: "worker"`, the same `instanceId` and
     `sessionId`, `sessionLockHeld: true` and, for managed worktrees, `worktreeLockHeld: true` is on the active branch.
     The worker acquires both locks in its extension factory, before Pi writes anything to the session and before
     `session_start`, so lock acquisition precedes readiness.
  10. an `orchestrator.guardrails` entry (ADR-0010 §5.6) for this `instanceId` reports the guard rails required by
      the repository profile (bash override installed, credential scrubbing, push-guard classification acceptable,
      SSH agent policy), or the profile explicitly disables them; otherwise `GUARDRAIL_UNAVAILABLE` or
      `PUSH_GUARD_UNPROTECTED`.
- Historical hello entries (other `instanceId`) are ignored for authentication and only kept as diagnostics. A
  successful process start, a responsive RPC channel, or an exit code is never evidence of readiness.

## 4. H2 — Transition acknowledgement

### 4.1 Entry kinds

Every transition attempt produces exactly one `mode-manager.transition` entry. Entries are classified as follows:

| Kind | Condition | Effect on the worker's effective state |
|---|---|---|
| **committed** | `ok: true` | mode changed to `modeId` (logical commit, ADR-0002 §4.5) |
| **failed-restored** | `ok: false`, `rolledBack: true`, `stateAfter.state === "READY"` | unchanged: previous committed mode still in force (verified rollback) |
| **failed-blocked** | `ok: false`, `stateAfter.state === "BLOCKED"` (includes rollback failure and `COMMIT_UNKNOWN`) | uncertain or blocked: no dispatch until recovered |
| **rejected** | `ok: false`, rejected before any Pi mutation (`TRANSITION_IN_PROGRESS`, `AGENT_BUSY`, `UNKNOWN_MODE`, `DUPLICATE_REQUEST`, `TRANSPORT_NOT_ALLOWED`, validation errors) | unchanged |

Every entry carries `stateAfter: { state: "READY" | "BLOCKED"; modeId?: string; blockCode?: string }`, the manager's
state right after the attempt. The earlier rule "must be the latest transition entry" is replaced by §4.2
condition 4.

### 4.2 Acknowledgement conditions

A mode switch requested with `(token, instanceId, requestedModeId)` is **acknowledged** only when all hold:

1. **Consumption evidence**, either
   a. the RPC response for this request's `id` is `success:true` with `disposition:"handled"` (proves consumption
      only, F3), or
   b. when the response is missing, the reconciliation evidence of §5.
2. A **committed** entry exists with `requestToken === token`, `instanceId === instanceId`,
   **`modeId === requestedModeId`**, and `configHash` equal to the validated hash.
3. That entry is on the active branch of the current `(sessionId, instanceId)` journal view (§6).
4. **No later attempt leaves the state uncertain**: the **last transition entry of any kind** on the active branch
   for this instance has `stateAfter === { state: "READY", modeId: requestedModeId }`. A later *rejected* or
   *failed-restored* entry (including `DUPLICATE_REQUEST`) is acceptable because it reports the same `stateAfter`.
   A later *committed* entry for another mode, or any *failed-blocked* entry, means the switch is not acknowledged.
5. `get_state`, issued after the evidence of 1 and 2 was observed, shows `sessionId` = expected,
   `model.provider/id` and `thinkingLevel` equal to the committed entry's `applied`, `isStreaming:false`,
   `isCompacting:false`, `pendingMessageCount:0`.

The mode id check (conditions 2 and 4) is required because different modes may share a model and thinking level
while differing in instructions and tool policy. `configHash` binds the mode id to the validated mode definition.
The applied tool list remains worker-reported information (§2).

### 4.3 Dispatch authorization

Condition 4 is re-evaluated immediately before the task prompt is sent (§7). If any transition entry appeared since
the acknowledgement, or `get_state` changed, the dispatch is aborted and the worker is re-verified. Dispatch is
never authorized while the latest `stateAfter` is BLOCKED or does not name the requested mode.

### 4.4 Transport rule (U12)

- Pi 1.9.1 uses WebSocket only in the `openai-codex-responses` API (provider `openai-codex`), whenever the transport
  is not `"sse"` (`pi-ai/dist/api/openai-codex-responses.js`). The agent fixes its transport at session creation from
  the `transport` setting (`core/sdk.js`). RPC does not expose it.
- The mode manager records the effective transport (`pi.getSettings().transport ?? "auto"`, captured once at
  initialization) in `hello.init.transport` and `applied.transport`.
- **Controlled workers (`--mode-strict`)**: a mode whose model api is `openai-codex-responses` with an effective
  transport other than `"sse"` is *rejected* with `TRANSPORT_NOT_ALLOWED` (no Pi mutation). The orchestrator also
  refuses dispatch unless the committed entry reports `applied.transport === "sse"` for such modes.
- **Interactive sessions**: allowed. `/mode status` states "WebSocket transport: not covered by fail-closed
  evidence".
- Neither component ever changes Pi settings. For orchestrated use, the user sets `"transport": "sse"` in Pi
  settings.
- The value is worker-reported, and the SSE path of `openai-codex-responses` is verified by code inspection only, not
  by a probe. So strict enforcement is **not claimed** for `openai-codex` modes until a probe exists (deferred,
  COMPATIBILITY.md §3).

### 4.5 Transition entry schema

```ts
interface ModeTransitionEntryV1 {
  protocol: 1;
  instanceId: string | null;   // null only in standalone (non-orchestrated) use
  ok: boolean;
  modeId: string;
  previousModeId?: string;
  reason: "startup" | "restore" | "user" | "cycle" | "rpc";
  requestToken?: string;       // required for reason "rpc"
  commitToken: string;         // ADR-0002 §4.5
  configHash: string;
  applied?: { provider: string; modelId: string; api: string; thinkingLevel: string; tools: string[];
              transport: string;
              endpoint: { modelBaseUrl: string; providerBaseUrl?: string; extensionOverride: boolean } };
  stateAfter: { state: "READY" | "BLOCKED"; modeId?: string; blockCode?: string };
  error?: { code: string; message: string; field?: string; expected?: string; actual?: string; originalEntryId?: string };
  rolledBack?: boolean;
  at: string;
}
```

### 4.6 Correlation, tokens, duplicates

**Arrival order.** The RPC response and the `entry_appended` event may arrive in either order. The orchestrator keeps
one pending record per request `{rpcId, token, instanceId, response?, entry?}` and matches each item **by identity**:
the response by RPC `id`, the entry by `requestToken` + `instanceId`. The acknowledgement is evaluated when both are
present, or through reconciliation (§5) when the response is missing. Events are never matched by position or "next event". If the response arrives and no entry has been
observed within the response grace period (default 2 s), the orchestrator falls back to `get_entries` (§6) before
deciding.

**Request token format.** `token` = `<taskId>.<attempt>`. `attempt` increments only on an explicit user decision
(§5). The mode manager rejects tokens that are not `^[A-Za-z0-9._-]{1,80}$`.

**Duplicate tokens.** The mode manager keeps the set of tokens seen by this instance (in memory) and also scans the
active branch for transition entries with the same token and instance. A duplicate request is **not executed
again**. The manager appends `ok:false`, `error.code: "DUPLICATE_REQUEST"`, `error.originalEntryId`, and the
orchestrator evaluates the original entry. The duplicate entry is of kind *rejected* and reports the unchanged
`stateAfter`, so it neither acknowledges nor invalidates the original (§4.2 condition 4).

## 5. H4 — Timeouts and recovery

A timed-out RPC command may still have completed. Rules:

- **Never** resend a `/mode` request after a timeout. A token is single-use per instance.
- **Reconciliation** (bounded, default 30 s total), in this order:
  1. Keep waiting for the late RPC response by `id`. Pi responds to every command, so a late response stays valid.
  2. `get_state`: if `isStreaming` or `isCompacting`, wait and re-check. A transition cannot run while busy
     (ADR-0002), so a busy worker means the transition was rejected or has not run.
  3. `get_entries` (§6): look for the entry with `token` + `instanceId`.

| Response | Matching entry | `get_state` | Outcome |
|---|---|---|---|
| received `handled` | committed, §4.2 conditions 2–5 hold | verified | **acknowledged** (normal path) |
| **missing** | committed, §4.2 conditions 2–5 hold | verified, worker idle (`isStreaming:false`, `isCompacting:false`, `pendingMessageCount:0`) | **acknowledged by reconciliation** (§4.2 1b). The committed entry is written only after verification and its logical commit was read back (ADR-0002 §4.5), so it is sufficient evidence that the handler's state change completed. |
| received or missing | rejected / failed-restored | consistent with previous mode | **not acknowledged**: task `MODE_SWITCH_FAILED`; previous mode remains; the worker stays usable |
| received or missing | failed-blocked | — | **not acknowledged**: worker `blocked`, no dispatch |
| received `handled` | none | any | **unknown**: the handler ran but wrote no entry |
| missing | none | any | **unknown** |
| received or missing | committed, but condition 4 or 5 fails | — | **unknown** (a later attempt or state change makes it uncertain) |

- A **late response** that arrives after reconciliation is logged and must be `success:true, handled`. Anything
  else quarantines the worker.
- **Unknown outcome**: the worker is marked `mode_unknown`. **No task is dispatched to it**, and the orchestrator
  never sends another `/mode` to that instance. Explicit recovery:
  - `/session restart <alias>`: stop the worker and start a new instance (new `instanceId`). The mode is re-derived
    from config at startup (ADR-0002 §4.4) and a fresh handshake is required.
  - `/session resolve <alias>`: re-run reconciliation once more, with the same rules.
- Default timeouts: RPC response 15 s, entry grace 2 s after the response, reconciliation 30 s, worker handshake
  30 s.

## 6. H5 — Journal cursors and active-branch reconstruction

The orchestrator keeps one **journal view** per worker instance:

```ts
interface JournalView {
  sessionId: string;        // must equal get_state.sessionId at every use
  instanceId: string;
  entries: Map<EntryId, { id; parentId; type; customType?; data? }>; // metadata only for message entries
  cursor: EntryId | null;   // last entry id received (append order)
  leafId: EntryId | null;   // from the latest get_entries response
}
```

- **Binding.** A cursor is valid only for `(sessionId, instanceId)`. A new instance starts a new view.
- **Incremental sync.** `get_entries {since: cursor}` appends returned entries and updates `leafId`. Live
  `entry_appended` events are merged by `id` (idempotent). They only contain custom entries, so they never replace
  the `get_entries` sync for branch reconstruction.
- **Active branch.** Computed by walking `parentId` from `leafId` over the stored metadata. The view stores
  `id/parentId/type` for **every** entry (not message content), so any branch can be reconstructed without
  re-downloading.
- **Full resync** (`get_entries` without `since`, rebuild the view) when:
  - `since` is rejected (`success:false`, unknown cursor);
  - `get_state.sessionId` differs from the view's `sessionId`;
  - the new `leafId` is not a descendant of the previous `leafId` (branch change, e.g. tree navigation).
- **Session changes.** Managed workers never receive `new_session`, `switch_session`, `fork` or `clone` from the
  orchestrator in v1. Any observed session id change, or a hello with `startReason` other than `startup`, means the
  worker is **quarantined** (no dispatch; user must restart it).
- **Acceptance.** A hello or transition entry is accepted only if it is on the **current active branch** of the view
  for the **current** `(sessionId, instanceId)`. Entries from other sessions, other instances, or inactive branches
  are rejected for decision-making.

## 7. H3 — Dispatch transaction (serialized per worker)

Each worker has exactly one **dispatch owner** at a time, an in-memory mutex in the single control process,
mirrored as `dispatching|running` in the task log (ADR-0005). The complete transaction holds it:

```text
acquire worker ownership (fail fast if held: task stays queued)
 ├─ check: worker READY (handshake accepted, not quarantined, not mode_unknown), get_state idle
 ├─ if task.modeId ≠ current mode:
 │    send "/mode <id> --request <taskId>.<attempt>"  → H2 acknowledgement (or H4 reconciliation)
 ├─ verify effective state: get_state (session, model, thinking, idle) + §4.2 condition 4 (latest stateAfter == {READY, requested mode})
 ├─ for openai-codex-responses modes: applied.transport === "sse" (§4.4)
 ├─ record dispatch cursor (journal leafId) in the task log
 ├─ re-check §4.3 immediately before sending
 ├─ send "/orch-task <taskId>" (ownership-checked; worker appends orchestrator.task-begin, ADR-0005 §6.4)
 ├─ send RPC prompt (task text, no streamingBehavior)
 │    require disposition "started". "handled" ⇒ task failed (consumed by an input handler, e.g. mode manager
 │    blocked); "queued" ⇒ ownership invariant violated ⇒ abort, quarantine
 ├─ wait for agent_settled
 ├─ post-task audit: no transition entry on the branch after the dispatch cursor; else the task is
 │    flagged MODE_CHANGED_DURING_TASK and the worker is quarantined
 └─ release ownership (only after settle, or after cancellation is reconciled: RPC abort → agent_settled{aborted})
```

- Competing tasks for the same worker wait in its queue. They cannot send `/mode` or prompts while ownership is
  held.
- This serialization is coordinator-side only. The worker-side mode manager still enforces ADR-0002 independently:
  `/mode` while busy is rejected (`AGENT_BUSY`), and model drift is denied by L2.

## 8. H6 — Configuration hash drift

- The orchestrator always passes `--mode-config <path>`, so the worker reads exactly the file the orchestrator
  validated. The orchestrator never writes that file or any worker configuration.
- (Amendment 2026-12-13.) The mode manager never consults a project-local configuration
  (`<cwd>/.pi/mode-manager/config.json`, spec §5.2) in strict or orchestrated sessions (`--mode-strict` or any
  `--mode-protocol`). Without `--mode-config` such a worker uses `$PI_MODE_MANAGER_CONFIG` if set, else
  `<agentDir>/mode-manager.json`; if neither exists it is `BLOCKED(CONFIG_INVALID)`. Project-local discovery errors
  never affect it. The wire protocol is unchanged.
- The orchestrator computes the config hash with the algorithm of ADR-0002 §8. The algorithm is part of the
  contract and covered by shared fixtures (`contracts/mode-manager/v1/config-hash/`: inputs and expected hash),
  tested in both packages.
- At handshake and on every transition entry: if `configHash` differs from the hash validated for the current
  workflow run, the orchestrator **pauses dispatch** for that run (`paused: CONFIG_CHANGED`), re-runs workflow
  validation against the current file, and requires an explicit `/run resume <runId>`. Plain session tasks (no
  workflow) are paused for that worker until the user confirms with `/session resume <alias>`.

## 9. H7 — Command ownership

Before the first slash command to a worker instance, and again after any event that could change commands:

- `get_commands` must contain exactly one entry with `name === "mode"`, `source === "extension"`, and
  `sourceInfo.path` inside the configured mode-manager package directory (realpath comparison), and exactly one
  `orch-task` owned by the orchestrator package directory.
- If `mode` is missing, renamed (only `mode:N` present, F5), owned by another path, or ambiguous, the worker is
  `start_failed` or quarantined, and **no `/…` text is ever sent**. Because of F4 a missing command would otherwise
  reach the model as an ordinary prompt.
- The orchestrator sends slash commands only to instances whose hello was accepted (H1). That proves the mode
  manager instance is loaded and initialized in this process.
- **Reloads.** RPC has no reload command (F9). Managed workers load only the mode manager, the orchestrator worker
  role, and explicitly listed extensions, and none of them may call `ctx.reload()`. Reloads are therefore
  prohibited in managed workers. A hello with `startReason: "reload"` (or any non-`startup` reason) quarantines the
  worker.
- Commands are re-checked after quarantine recovery, i.e. only on a fresh instance.

## 10. Contract tests (both packages, fixture-driven; ADR-0001 C5)

| Scenario | Expected |
|---|---|
| Stale handshake: session contains a hello from a previous `instanceId` (`READY`), new instance writes none | handshake times out (`MODE_MANAGER_NO_HELLO`); no dispatch |
| Hello with matching instance but `init.state: BLOCKED` | `start_failed` with the block code; no slash command sent |
| Hello with wrong `sessionId` / off the active branch / other protocol | rejected with the specific code |
| Transition entry arrives before the RPC response, and after it | both acknowledged identically |
| Response `handled` but entry `ok:false` | task `MODE_SWITCH_FAILED`, no prompt |
| Response `handled`, no entry, reconciliation finds nothing | `mode_unknown`; no dispatch; no second `/mode` |
| RPC timeout, entry later found committed and §4.2 conditions 2–5 hold | acknowledged by reconciliation; no resend |
| Duplicate token sent (simulated) | `DUPLICATE_REQUEST` (rejected) entry with unchanged `stateAfter`; orchestrator evaluates the original committed entry; acknowledgement still holds |
| Committed entry followed by a failed-blocked attempt | not acknowledged; no dispatch |
| Committed entry for mode A, later committed entry for mode B, request was for A | not acknowledged |
| Two modes sharing the same model/thinking: requested `review`, committed `plan` | not acknowledged (mode id mismatch) |
| RPC response missing, committed entry + verified idle `get_state` | acknowledged by reconciliation |
| `openai-codex` mode with transport `auto` in a strict worker | `TRANSPORT_NOT_ALLOWED`; no dispatch |
| Duplicate `entry_appended` delivery / same entry via event and `get_entries` | merged once |
| Unknown `since` cursor | full resync, same decisions |
| Branch change (leaf not a descendant) | full resync; transition on the abandoned branch ignored |
| Session id change / hello with `startReason: reload` | quarantine |
| Worker restart | new `instanceId`; old hello/transition entries never satisfy the new handshake |
| `configHash` mismatch at handshake or on a transition | dispatch paused, revalidation required |
| `get_commands` with `mode:1`/`mode:2`, missing `mode`, or `mode` from another path | no slash command sent; quarantine/start_failed |
| Two tasks for the same worker submitted concurrently | second waits; no `/mode` from task 2 between task 1's verification and settle |
| Transition entry appears after the dispatch cursor during a task | task flagged `MODE_CHANGED_DURING_TASK`; worker quarantined |
| Task prompt disposition `handled` or `queued` | task failed / quarantine respectively |

Fixtures live in `contracts/mode-manager/v1/` (hello, transition incl. duplicates and stale instances,
`get_commands` samples, config-hash vectors, scripted event sequences with both arrival orders).

## 11. Consequences

- No new infrastructure: flags, RPC, and session entries only.
- Every dispatch decision is tied to `(sessionId, instanceId, requestToken)` and the active branch; history alone
  never authorizes anything.
- Unknown outcomes stop dispatch rather than being retried.
- Tool sets reported by the worker remain informational; enforcement is the worker's job (ADR-0002).
