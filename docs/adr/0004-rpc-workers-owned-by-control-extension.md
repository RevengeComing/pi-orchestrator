# ADR-0004: RPC worker subprocesses owned by a control-Pi extension; no daemon in v1

- Status: **Accepted** (revision 3, final; approved 2026-12-11 with corrections W1–W6 and decisions on §5;
  cross-ADR alignment with ADR-0005 rev 3 and ADR-0006 rev 3 applied)
- Date: 2026-12-11
- Amended 2026-12-14 by ADR-0011: process identity, group and cwd inspection through the platform `ProcessInspector` (§3.2, §3.4, §3.6, §6).
- Pi version verified: 1.9.1
- Revision 2 changes: corrected shutdown semantics (M0 P8); control-Pi session lifecycle; process groups and
  signals; evaluation of in-process SDK sessions (option B′); explicit worker state machine; launcher and version
  binding; resource measurement as M2 criterion.
- Revision 3 changes: W1 workspace release only after verified termination; W2 recovery aligned with ADR-0003;
  W3 strict idle-stop conditions; W4 RPC client robustness; W5 scoped shutdown guarantees; W6 confirmed vs. unknown
  cancellation; orphan refusal at startup; no killing of unverified processes; decisions on §5 recorded.

## 1. Context

The orchestrator must run several independent agent sessions (repository/worktree, mode, conversation) from one
terminal, deterministically and without an LLM in the control path. Constraints from approved decisions:

- ADR-0001: two packages, wire contract only.
- ADR-0002: the mode manager runs inside every agent and enforces mode/model/tools itself.
- ADR-0003: integration via CLI flags, RPC, and session entries, per-launch `instanceId`, handshake and dispatch
  transaction.
- ADR-0010: unattended agents load only an explicit extension list.

Relevant verified facts:

| # | Fact | Source |
|---|---|---|
| E1 | `pi --mode rpc` is a documented JSONL protocol; Pi answers every command; events stream on stdout; stderr is diagnostics only | docs/rpc.md, M0 harness |
| E2 | stdin EOF on a **busy** worker aborts the in-flight run within ~13 ms and persists the assistant message as `aborted`; idle exit ~13 ms | M0 P8 |
| E3 | SIGTERM/SIGHUP start the same orderly shutdown; a second signal exits immediately | docs/rpc.md |
| E4 | No API attaches to a running interactive Pi; no session-file locking | dist source, ADR-0006 |
| E5 | Exported `RpcClient` spawns `node <cliPath>` (default `dist/cli.js`), uses fixed 60 s timeouts, and does not handle `extension_ui_request` | dist/modes/rpc/rpc-client.js |
| E6 | The SDK path (`createAgentSession` + `DefaultResourceLoader`) loads extensions in-process, and the fail-closed layers work there | M0 D21 |
| E7 | In the control Pi, `/new` and `/resume` can be cancelled with `session_before_switch`, `/fork` and `/clone` with `session_before_fork`. `/reload` cannot be cancelled. All four emit `session_shutdown` and recreate the extension instance | docs/extensions.md |
| E8 | The managed launcher `~/.pi/agent/bin/pi` reads `install/current-version` on every start, so a `pi update` changes the version of the *next* spawned worker | launcher script |
| E9 | A dialog requested by a worker extension without `timeout` blocks that worker until answered | docs/rpc-extension-ui.md |

## 2. Options evaluated

| Criterion | A. RPC subprocesses (control extension) | B′. SDK sessions inside the control Pi | B. SDK sessions in a separate daemon | C. Bridge into running interactive Pi |
|---|---|---|---|---|
| API stability | documented RPC protocol (E1) | wide SDK surface (`AgentSessionRuntime`, resource loader) | same as B′ + own IPC | no API (E4) |
| Process isolation | full: cwd, env, crash, memory, kill | none: a worker crash, leak or event-loop stall takes down the control UI and all workers | isolated from UI, not from each other | n/a |
| Per-session cwd/env | native (`cwd`, `env` per spawn) | cwd per session yes; env must be injected per tool (bash `spawnHook`); `process.env` is shared | same as B′ | n/a |
| Extension loading | normal Pi loading with `--no-extensions -e …` | manual `DefaultResourceLoader` per session, nested inside an extension | manual | n/a |
| Control-Pi lifecycle (E7) | children must be stopped or protected on control session changes | sessions die with the extension instance on `/reload` | survives control restarts | n/a |
| Interactive approvals | `extension_ui_request/response` bridge | custom `ExtensionUIContext` per session | custom UI context + IPC | n/a |
| Mode manager integration | ADR-0003 as approved | different code path from ADR-0003 (in-process) | ADR-0003-like over custom IPC | n/a |
| Crash recovery | session file survives; restart with `--session-id` | same | same + daemon recovery | n/a |
| Fail-closed evidence | M0 matrix measured in this configuration | D21 only | not measured | n/a |
| Resource use | one Node process per *active* worker (to be measured, §6) | lowest | low | n/a |
| Complexity | low–medium | medium (UI contexts, env injection, lifecycle) | high (daemon, IPC, auth, permissions) | blocked |

Decision drivers: isolation between sessions, the per-session environment (`PIORCH_EP_*`, filtered env,
ADR-0010), reuse of the approved ADR-0003 contract, and M0 evidence. B′ is cheaper in memory but loses isolation,
needs a second integration path, and shares `process.env`. B adds infrastructure without a current requirement.
C is blocked.

## 3. Decision

### 3.1 Architecture

- Workers are `pi --mode rpc` child processes spawned by the orchestrator extension in the **control** role, inside
  a user-started interactive Pi (`pi --orch-control`). No daemon, socket, or IPC server in v1.
- Exactly one control process may own workers (control lock, ADR-0005). A second control Pi opens read-only.
- The user runs the control Pi inside tmux to keep it alive while detached (documented; not enforced).

### 3.2 Spawning

- Executable: the absolute path of the `pi` launcher, resolved once at control start. The control records
  `pi --version` at start and before each spawn. A version different from the recorded one (E8) ⇒ refuse to spawn
  and report `PI_VERSION_CHANGED` until the control Pi is restarted (ADR-0001 C2 then applies to the new version).
- Arguments: per ADR-0003 §2 and ADR-0010 (`--mode rpc --session-id … --mode-protocol 1 --mode-instance … --mode-config …
  --agent-mode … --mode-strict --no-extensions -e … [--no-approve] …`).
- `cwd` = worktree realpath. `env` = filtered environment + orchestrator variables (ADR-0010).
- `stdio` = pipes. stderr goes to a per-worker log file (0600, rotated at 5 MB). It is never parsed as protocol.
- **Process group**: each worker is spawned as the leader of its own process group (`detached: true`, pipes kept,
  never `unref`). Terminal job-control signals sent to the control's foreground group do not hit workers directly.
  The control is the only party that signals them, so shutdown order stays deterministic. A worker's bash
  subprocesses inherit its group unless they create their own session or group.
- **Limits of process-group termination.** Signalling the group does **not** guarantee termination of descendants
  that called `setsid`/`setpgid` (daemonized tools, `nohup … &` with job control, some test runners), of Docker
  containers (owned by the Docker daemon, not by the worker), or of operations already dispatched to external
  systems. These are outside the worker's process group by construction.
- Spawning follows the crash-safe sequence of **ADR-0005 §4.3**: durable spawn intent (instance id, session id,
  controller instance id, worktree, workspace reservation) → spawn → durable observed identity (`pid`, `pgid` = pid,
  start time from `/proc/<pid>/stat` field 22) → handshake. The worker receives `PI_ORCH_SESSION_ID` and
  `PI_ORCH_WORKTREE` and binds its session and worktree locks in its extension factory (ADR-0006 §5.1). Exit code 75
  means a lock conflict. A process counts as "ours" only if `pid` and start time match **and**
  `/proc/<pid>/cmdline` contains `--mode-instance <instanceId>`. After a crash between spawn and identity
  persistence, the instance id alone is used for discovery.


**Amendment 2026-12-14 (ADR-0011 §2.4).** `/proc` above is the Linux implementation of the platform
`ProcessInspector`. On macOS no start time is available (`/bin/ps` is setuid and unusable in the test sandbox), and
lsof cannot establish which process owns a `flock` lock (ADR-0011 M5). The controller therefore signals on macOS only
its own **live children**, and only after re-verifying them immediately before each signal (ADR-0011 §2.4 rule 1). A
missing `exit` event does not prove that libuv has not already reaped the child. Processes from a previous
controller instance are never signalled automatically there (ADR-0011 §2.4). On Linux, orphans keep the identity rule
above, and when the record's session lock probes *held*, its owner (socket inode ↔ fd) must be the same pid. The
registry field `startTime` becomes `startToken` (`null` on macOS). Process groups (`detached: true` ⇒ `setsid`) and
`kill(-pgid)` are POSIX and shared; a group is re-verified as non-empty immediately before each signal.

### 3.3 RPC client

- Our own client. The exported `RpcClient` is not used (E5).
- Framing: split stdout on LF only, strip one trailing CR, never `readline`. Writes honour `stdin` backpressure.
- Correlation strictly by command `id`; per-command timeouts per ADR-0003 §5 (no fixed global timeout).
- **Bounded buffers**: maximum frame size 64 MiB (large `get_entries` responses fit). A longer frame quarantines the
  worker and closes the channel. Total buffered unparsed stdout is capped at the same bound.
- **Malformed frames**: non-JSON lines and records without a known `type` are logged (first 512 bytes) and counted.
  More than 3 within a worker instance quarantines it. A malformed frame never resolves a pending request.
- **Late responses**: responses whose `id` is no longer pending are logged and passed to the reconciliation logic
  of ADR-0003 §5 (a late `/mode` response is evaluated there). Otherwise they are ignored.
- **Pending-request cleanup**: on worker exit, stdout EOF, or quarantine, all pending requests resolve with
  `WORKER_GONE` and never with success. Timers are cleared and no request outlives its instance.
- **Independent tests**: the client is unit-tested against a fake peer (scripted byte streams): LF/CRLF splitting,
  `U+2028/2029` inside strings, frames split across chunks, oversize frames, malformed lines, out-of-order and
  duplicate responses, late responses, EOF with pending requests, and stdin backpressure.
- `extension_ui_request` dialogs are forwarded to the control's inbox (spec §7.5) and never auto-answered.
  Fire-and-forget UI methods are logged.
- The M0 harness client (`tools/probes/lib/rpc.mjs`) demonstrated framing and correlation against Pi 1.9.1. It is a
  reference, not product code.

### 3.4 Worker state machine (control side)

```text
stopped ──spawn──▶ starting ──handshake ok (ADR-0003 §3)──▶ ready ⇄ busy (dispatch owner, ADR-0003 §7)
   ▲                  │ handshake fail/timeout                 │  │
   │                  ▼                                        │  ├─ transition unresolved ─▶ mode_unknown
   │             start_failed                                  │  └─ contract violation ─────▶ quarantined
   │                                                           ▼
   └── exited ◀── reaping ◀── stopping ◀── stop request / idle timeout / control shutdown
                    ▲
crashed ────────────┘   (unexpected exit or stdout EOF in any state)
```

- **`stopping` from `ready`**: close stdin → wait for exit (10 s) → SIGTERM to the group → 5 s → SIGKILL to the group.
  Signals are sent only to a group whose leader identity was verified (§3.2).
- **`stopping` from `busy`**: only with an explicit `--force` or during control shutdown. Sequence: RPC `abort` →
  wait for `agent_settled` (10 s) → stdin EOF → as above. The task outcome follows W6 (below).
- **`reaping` (W1)**: entered after the worker process exited, normally or by crash. The worker's own locks are
  already gone (kernel-released), but the durable **workspace reservation** (ADR-0006 §4.2) stays `reserved`. It
  becomes `free`, and the session becomes dispatchable again, only when **all** hold:
  1. the worker pid is gone (or no longer has the recorded start time);
  2. no process remains in the recorded process group (scan of `/proc/*/stat`, field `pgrp`, for processes started
     at or after the worker's start time);
  3. no process of the current user has a working directory inside the worktree realpath (`/proc/*/cwd`),
     excluding processes we can positively identify as unrelated, e.g. the control Pi itself.

  If any check fails or cannot be performed (permission error, `/proc` unavailable), the reservation becomes
  **`quarantined`**: no dispatch, no worktree removal, no environment teardown, and every cooperating role,
  passive Pis included, refuses the worktree (ADR-0006 §4.3). Diagnostics list the remaining
  processes. Recovery is explicit: `/workspace recheck <alias>` re-runs the checks, and
  `/workspace release <alias> --confirm` lets the user release it after inspecting the listed processes. Docker
  containers with bind mounts into the worktree are listed from the environment registry (ADR-0008) as information.
  Their termination is not verified by reaping.
- **`crashed`**: the running task is resolved by W6, the worker enters `reaping`, and there is no automatic restart.
- **Recovery paths (W2, aligned with ADR-0003 §5)**:

| State | Allowed recovery |
|---|---|
| `mode_unknown` | `/session resolve <alias>` (re-run reconciliation, read-only, at most once per request) or `/session restart <alias>` |
| `quarantined` | `/session restart <alias>` only |
| `start_failed` | fix the cause, then `/session start <alias>` (new instance) |
| `crashed` | after `reaping` succeeds: `/session start <alias>`; if the workspace is quarantined: workspace recovery first |

- **Idle timeout (W3)** (default 30 min, configurable). A worker is stopped for idleness only when **all** hold:
  state `ready`; no dispatch owner; no queued task; no pending worker dialog; **zero pending RPC requests**; last
  `get_state` shows `isStreaming:false`, `isCompacting:false`, `pendingMessageCount:0`; **no open agent run**, i.e.
  every `agent_start` observed for this instance has a matching `agent_settled` (not `agent_end`, so no automatic
  retry or continuation is pending). A **freshly initialized worker** that has never started a run satisfies this
  with zero runs since the accepted handshake. Also required: no mode transition in flight (no outstanding `/mode`
  request, no unacknowledged transition) and no activity for the full timeout. If any condition fails, the timer
  restarts.
- **Cancellation and terminal outcomes (W6)**: normative in **ADR-0005 §6.2–§6.3**. Summary:
  - **Confirmed cancellation** requires a durable `task.cancel_requested` **and** terminal evidence of an aborted
    run: live `agent_settled {aborted:true}` for the dispatched run, or, after the worker is verified gone, an
    `orchestrator.task-settled {aborted:true}` entry for the task (ADR-0005 §6.3–§6.4). Assistant stop reasons alone
    are never terminal evidence. An RPC
    `abort` acknowledgement alone is never sufficient.
  - An abort without a cancel request (worker killed, controller crash) ⇒ `failed: INTERRUPTED`, only with the same
    terminal evidence.
  - A worker that disappears before cancellation can be reconciled, or any ambiguous evidence (tool calls without
    results, trailing queued messages, cut-off persistence, worker not verified gone) ⇒ `unknown`.
  - In every case, tool side effects (files, processes, external calls) that happened before termination are of
    unknown extent and are never rolled back or replayed automatically.


**Amendment 2026-12-14 (ADR-0011 §2.4, §2.6, §2.7).** Reaping check 2 uses `ProcessInspector.table()`. Check 3 uses
the filesystem-aware `cwdHolders()`, which decides containment by directory identity (identity walk, Linux bind-mount
aliases of descendants, identity-changing filesystems ⇒ unknown) and never reports "empty" when any process cannot
be classified. `ok:false` ⇒ the check "cannot be performed" ⇒ `quarantined`, as above. Reservations of records from
a previous controller are additionally subject to the workspace-identity evidence of ADR-0011 §2.7. No automatic
release on uncertain evidence.

### 3.5 Control-Pi lifecycle (E7)

| Control event | Behaviour |
|---|---|
| `/new`, `/resume` (`session_before_switch`) while workers exist | **cancelled** with a notification ("stop workers first: /session stop --all") |
| `/fork`, `/clone` (`session_before_fork`) while workers exist | **cancelled**, same message |
| `/reload` (not cancellable) | `session_shutdown(reason: reload)`: stop all workers (idle: EOF; busy: abort, outcome per W6), persist task states, run `reaping`. The new extension instance starts with workers `stopped`; anything not reaped is treated as an orphan (§3.6) |
| quit / SIGHUP / SIGTERM of the control | same as `/reload` |
| control killed with SIGKILL or crashes | worker stdin pipes close ⇒ worker Pi processes abort and exit (E2). Until they exit they keep their session and worktree locks (ADR-0006 §4.1). Their descendants outside the process group may survive (§3.2). Workspace reservations stay `reserved`. On next control start: task recovery per ADR-0005 §6.3; orphan check per §3.6; reaping per §3.4 before any reservation becomes `free` |

There is no attempt to keep workers alive across control restarts in v1.

**Scoped shutdown guarantee (W5).** Stopping the control (or a worker) guarantees that the worker Pi processes it
verified as its own receive the stop sequence. It does **not** guarantee termination of detached descendants,
Docker containers or other resources owned by external daemons, or external operations already dispatched (HTTP
calls, database writes, message publishes). Such residues are detected where possible (reaping checks, environment
registry) and reported. They are never cleaned up automatically unless ownership is verified.

### 3.6 Orphaned workers from a previous controller

On start, before accepting any dispatch, the control role checks every worker record from the previous controller
instance (ADR-0005):

- A record is an **orphan** if its process is still alive with matching identity (§3.2), or (for records still in
  `spawning`) a process with its `--mode-instance` is found (ADR-0005 §4.3), or its process group still has members,
  or its session or worktree lock probes *held* or *unknown* (ADR-0006 §3).
- While any orphan is unresolved, **new dispatch is refused for all sessions**. Read-only commands (`/sessions`,
  `/orch`, `/tail` of persisted output) still work. Diagnostics show alias, session id, pid/pgid, start time,
  command line, worktree, and lock state.
- Recovery procedure:
  1. `/orch orphans` lists them.
  2. `/session stop --orphan <alias>` signals the group (SIGTERM, 10 s, SIGKILL) **only if** ownership is verified by
     pid, start time and `--mode-instance` in the command line. Then `reaping` runs as in §3.4.
  3. If ownership cannot be verified (pid reused, `/proc` unreadable, cmdline mismatch), the orchestrator **never**
     signals the process. The user terminates it manually and runs `/orch recheck`.
  4. When all orphans are resolved, dispatch is enabled.


**Amendment 2026-12-14 (ADR-0011 §2.4).** "Ownership verified" in step 2 means the platform identity rule. On
macOS ownership of a process from a previous controller can never be verified, so `/session stop --orphan` refuses
there. The orphan is listed (pid, pgid, argv match, cwd, lock probe) as diagnostics, and the user terminates it and
runs `/orch recheck`.

## 4. Consequences

- If the control Pi stops, the worker Pi processes it owns are stopped. Their in-flight runs end as aborts, not
  drains. Task outcomes are `cancelled` when confirmed (W6), otherwise `unknown`. Nothing is retried automatically.
  Work outside the workers' process groups (W5) may continue and is reported, not assumed stopped.
- `/reload` of the control Pi is expensive (stops workers). The README says so.
- One Node process per active worker; the idle timeout bounds the cost.
- No process or resource whose ownership cannot be verified is killed or destroyed automatically.
- A detached supervisor (option B) can later replace §3.1/§3.5 behind the same worker interface if keeping work
  alive across control restarts becomes a requirement. It is a non-goal for v1.

## 5. Decisions on review questions (2026-12-11)

1. **U1 accepted**: the control Pi owns worker lifecycles in v1; tmux for detached operation; no daemon.
2. **Orphans**: on startup, new dispatch is refused while unresolved orphans from a previous controller instance
   remain alive; diagnostics and the explicit recovery procedure are in §3.6.
3. **Defaults**: `maxWorkers: 3`, idle timeout 30 min, both configurable, kept until the M2 measurements.

## 6. Verification (M2 acceptance criteria)

- Measure RSS and startup time per idle worker with the explicit extension list. Record them in
  `docs/COMPATIBILITY.md`, and set or confirm the `maxWorkers` default from the measurement.
- Process-group behaviour: closing the control's terminal (SIGHUP), quitting, `/reload`, and SIGKILL of the control
  each lead to the §3.5 outcome. No worker survives except the SIGKILL case, where workers exit on stdin EOF.
- `/new`, `/resume`, `/fork` in the control are cancelled while workers exist.
- Forced stop of a busy worker yields a `cancelled` task and an `aborted` assistant message in the session.
- A Pi version change between spawns is detected (`PI_VERSION_CHANGED`) and no worker is spawned.
- Reaping: a worker whose test tool leaves a `setsid` child running inside the worktree → workspace quarantined with
  the child listed; after the child exits, `/workspace recheck` releases it.
- Orphans: SIGKILL the control while a worker runs a long tool; restart → dispatch refused, orphan listed; verified
  `/session stop --orphan` resolves it; a record whose pid was reused (simulated) is never signalled.
- Idle timeout never fires during compaction, automatic retry, a pending `/mode`, a pending dialog, or with pending
  RPC requests.
- Cancellation: confirmed vs. `INTERRUPTED` vs. `unknown` per ADR-0005 §6.2–§6.3, including a worker killed before
  the abort is acknowledged, and an abort acknowledgement without `agent_settled` (must not count as confirmed).
- Idle eligibility of a freshly initialized worker with zero runs.
- RPC client unit tests (§3.3) pass without a real Pi.

**Amendment 2026-12-14 (ADR-0011 §5).** Every item above is verified natively on **both** Linux and macOS. The
RSS and startup measurements are recorded per platform, and `maxWorkers` is confirmed for both.
