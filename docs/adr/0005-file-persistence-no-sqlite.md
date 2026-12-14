# ADR-0005: JSON snapshots + append-only JSONL journals; no database in v1

- Status: **Accepted** (revision 3, final; approved 2026-12-11). Revision 2: S1–S6. Revision 3: worker-held
  worktree ownership with durable reservations (with ADR-0006), crash-safe spawn sequence, terminal-evidence rules,
  task payload persistence, journal durability details, lock semantics alignment
- Date: 2026-12-11
- Amended 2026-12-14 by ADR-0011: platforms Linux and macOS (§1); control lock via the platform lock backend (§4.1); discovery via `ProcessInspector` (§4.3); macOS durability (§5); path identity (§8); verification on both platforms (§10).
- Platform: Fedora 40, Node 22.24, local filesystem (ext4/btrfs/xfs) under `$HOME`

## 1. Context

State volume is small (tens of sessions, hundreds of tasks and stage transitions). The goal is crash safety and
explicit recovery, not throughput. Constraints:

- no database, daemon, distributed lock service, or event-sourcing framework;
- one writer at a time (the lock-owning controller);
- Pi session files remain the only store of conversation history, and the orchestrator reads them, never writes them;
- no native Node modules (`pi install` and Pi upgrades must keep working).


**Amendment 2026-12-14 (ADR-0011 §2.1, §2.6).** Platforms: Linux (ext4/btrfs/xfs) and macOS (APFS/HFS+). `stateDir`
must be on a local filesystem of the platform's `statfs` allowlist, otherwise `STATE_DIR_UNSUPPORTED`.

## 2. Decision summary

- Authoritative state is a small set of **JSON snapshots** (atomic replace, durable where stated) and **append-only
  JSONL journals** (durable writes for a defined set of events).
- Exclusive controller ownership uses an **OS-level lock**: an abstract-namespace Unix socket bind, which is
  kernel-atomic and released by the kernel when the process dies (S1). Lock semantics, names, probing, failure
  handling and limitations are normative in ADR-0006 §3.
- Dispatch intent is durable **before** any RPC that can cause work (S2).
- Storage paths use immutable ids only (S4). Cross-journal consistency follows fixed reconciliation rules instead
  of transactions (S5). Corruption is surfaced, never silently repaired except for a torn final line (S6).

## 3. Storage layout

```text
<stateDir>/                              0700   default ~/.pi/agent/orchestrator/state
├── controller.json                      snapshot: current/previous controller instance metadata (diagnostics)
├── registry.json                        snapshot: sessions, worktrees, environments, worker records
├── tasks/<sessionId>.jsonl              journal per session (UUID); aliases never appear in paths
├── tasks/payloads/<taskId>.txt          task payloads > 64 KiB (immutable, durable, referenced by sha256)
├── runs/<runId>/events.jsonl            journal per workflow run (ULID)
├── runs/<runId>/run.json                derived snapshot (rebuildable from events.jsonl)
├── runs/<runId>/artifacts/…             immutable artifacts (ADR-0009)
├── usage.jsonl                          derived ledger (rebuildable from Pi session files)
├── logs/<sessionId>/<instanceId>.stderr.log
└── quarantine/                          torn fragments and unreadable files moved aside (never deleted)
```

All files 0600, directories 0700. Every JSON record and snapshot carries `"schema": <int>`.

## 4. S1: Atomic cross-process ownership

### 4.1 Control lock

- **Mechanism**: the controller binds a Unix socket in the Linux abstract namespace,
  `"\0pi-orchestrator/<uid>/control/<sha256(realpath(stateDir))[:16]>"`.
  - The bind is atomic and exclusive: a second bind fails with `EADDRINUSE` (verified locally, 2026-12-11).
  - The kernel releases it when the process exits for any reason, including SIGKILL (verified: rebind succeeded
    immediately after SIGKILL). There is no stale-lock cleanup and no PID-based takeover race.
  - The server accepts no protocol: every incoming connection is closed immediately without reading. It is a lock,
    not an IPC channel.
  - Abstract sockets have no filesystem permissions. Another local user could pre-bind the name and cause a
    visible "lock unavailable" error (denial of service only, never a safety violation). The name includes the
    uid. This is acceptable for a personal single-user workstation and is documented.
  - The abstract namespace is per network namespace. The controller must run in the host network namespace. Probe
    runs, which use private namespaces, use their own temporary `stateDir`.
- **Metadata** (not the lock): after acquiring the lock, the controller writes `controller.json` (atomic, durable)
  with `{controllerInstanceId, pid, startTime, acquiredAt, piVersion}` and keeps the previous instance's record
  as `previous`. This supports diagnostics and orphan detection (ADR-0004 §3.6). PID and start time are never used
  to decide ownership.
- Lock acquisition happens before any read that could lead to a write. If the bind fails, the controller runs
  **read-only**. If the held lock server fails later, the controller becomes read-only immediately
  (ADR-0006 §3).


**Amendment 2026-12-14 (ADR-0011 §2.3).** The control lock is acquired through the platform `LockBackend` (Linux:
the abstract socket above; macOS: an `O_EXLOCK` lock file under `~/Library/Application Support/pi-orchestrator/locks/v1/control/`).
Its key is derived from `(dev, ino)` of `stateDir`, not from a path string. Acquisition is asynchronous and resolves
only after kernel ownership is confirmed; no state read that could lead to a write happens before that. Semantics are
unchanged: non-blocking, atomic, kernel-released, metadata separate, read-only on failure or loss.

### 4.2 Read-only controller

A read-only controller **must not**: write or replace any snapshot, append to any journal, truncate or repair any
file, move files to `quarantine/`, run schema upgrades, acquire session or worktree locks, start, signal, or stop
workers, touch git worktrees or Docker resources. It may read state, render dashboards, and read Pi session files.
Every mutating command fails with `READ_ONLY: controller lock held by <instance> (pid …)`.

### 4.3 Session and worktree ownership across controller crashes; crash-safe spawning

Ownership model: ADR-0006 §4. **Sessions and managed worktrees are locked by the worker process itself**, not by
the controller. Durable **workspace reservations** in `registry.json` keep a worktree unavailable after the
worker's death until reaping succeeds.

**Spawn sequence** (each durable step is a `registry.json` snapshot write per §5.2):

| Step | Action | Durable state after the step |
|---|---|---|
| 1 | pre-spawn checks (ADR-0006 §4.4) | — |
| 2 | **spawn intent**: worker record `{instanceId, sessionId, controllerInstanceId, worktree, status: "spawning"}` **and** workspace reservation `reserved` for that `instanceId` | intent recorded; worktree reserved |
| 3 | spawn the worker (`--mode-instance <instanceId>`, env `PI_ORCH_SESSION_ID`, `PI_ORCH_WORKTREE`); the worker binds its session and worktree locks in its extension factory (ADR-0006 §5.1) | — |
| 4 | record observed `{pid, pgid, startTime}` (`/proc/<pid>/stat` field 22), `status: "running"` | identity recorded |
| 5 | handshake (ADR-0003 §3, including the session-lock entry) | — (dispatch allowed only now) |

**Recovery by last durable step** (new controller, after acquiring the control lock):

| Last durable state | Recovery |
|---|---|
| no worker record | nothing to recover |
| `spawning` (crash between steps 2 and 4) | **discover by instance id**: scan `/proc/*` of the current uid for a process whose `cmdline` contains both `--mode rpc` and `--mode-instance <instanceId>`. Found ⇒ verified orphan (record its pid/pgid/startTime, ADR-0004 §3.6). Not found ⇒ no worker process; reaping (cwd scan) before the reservation may become `free`. A process that cannot be matched by `instanceId` is never signalled |
| `running` | verify identity (pid + startTime + `--mode-instance` in cmdline). Alive ⇒ orphan (ADR-0004 §3.6). Gone ⇒ reaping |
| `exited` | nothing (reservation already `free` or `quarantined`) |

The new controller enables dispatch only after task recovery (§6), orphan resolution, and reaping. All
cooperating roles (passive Pis included) respect `reserved` and `quarantined` reservations (ADR-0006 §4.3), not
only the controller.


**Amendment 2026-12-14 (ADR-0011 §2.4).** Discovery "by instance id" uses `ProcessInspector.matchArgv`
(`/proc/*/cmdline` on Linux, the `pgrep` matcher on macOS). On macOS a discovered process is **never** verified (no start
time, no process-specific lock ownership; ADR-0011 §2.4). The record is an unverified orphan: dispatch stays refused,
nothing is signalled, and the reservation is not released until the user has resolved the process and the
workspace evidence of ADR-0011 §2.7 holds.

## 5. S3: Persistence guarantees

### 5.1 Definitions

- **Atomic replacement**: readers see either the old or the new complete file, never a mix. It does not imply the
  new content survives a power loss.
- **Durable**: the data has been flushed to stable storage (`fsync`) and survives a crash or power loss, within the
  guarantees of the filesystem and disk.

### 5.2 Snapshot write sequence (atomic + durable)

1. `open(<dir>/.<name>.tmp-<random>, O_WRONLY|O_CREAT|O_EXCL, 0600)` in the **same directory** as the target.
2. Write the complete content; `fsync(fd)`; `close`.
3. `rename(tmp, <dir>/<name>)` (atomic on the same filesystem).
4. `open(<dir>, O_RDONLY)` + `fsync(dirfd)`, so the rename itself is durable.

On failure before step 3, the temp file is removed. Leftover `.tmp-*` files found at startup are moved to
`quarantine/` by the lock owner and reported, never read as state.
Derived snapshots (`run.json`) use steps 1–3 only (atomic, not durable), because they can be rebuilt.


**Amendment 2026-12-14 (ADR-0011 §2.6, M6).** On macOS, Node/libuv `fsync` issues `fcntl(F_FULLFSYNC)` (fallback
`F_BARRIERFSYNC`, then `fsync`), so "durable" means a device cache flush there too; directory `fsync` works on APFS.
The sequence above is shared code on both platforms.

### 5.3 Journal append

- Each record is one line: `JSON + "\n"`, written with a **single** `write()` call on an fd opened with `O_APPEND`.
  The maximum record size is 1 MiB; larger payloads go to artifacts and are referenced by path and hash.
- **Journal creation**: open with `O_WRONLY|O_APPEND|O_CREAT`. If the file did not exist, `fsync` the new file
  **and its parent directory** before the first durable record is considered written. The same applies to
  newly created directories (`runs/<runId>/`, `tasks/`, `tasks/payloads/`): `fsync` the parent after `mkdir`.
- **Write checking**: the number of bytes written must equal the record length. A short write, a write error, or
  an `fsync` error means the record is **not** written:
  - the dependent external operation (RPC prompt, `/mode` request, spawn, git/Docker command, stage start) is **not**
    performed;
  - the affected scope (session or run) becomes `JOURNAL_WRITE_FAILED`: no further writes or dispatch for it in this
    controller instance, because `fsync` errors cannot be safely retried;
  - on the next start, the torn-tail rule (§8) applies to any partial line.
- Each record has `{schema, id (ULID), seq, at, type, …}`. `seq` is strictly increasing per journal; `id` is
  globally unique.
- **Durable records** (`fsync(fd)` after the write, before the caller proceeds):

| Journal | Durable record types |
|---|---|
| tasks | `task.queued`, `task.dispatch_intent`, `task.mode_request_intent`, `task.terminal` (completed/failed/cancelled/unknown), `task.reconciled` |
| runs | `run.created`, `stage.started`, `command.intent`, `command.output`, `artifact.intent`, `artifact.written`, `stage.finished`, `approval.granted`, `approval.rejected`, `gate.passed`, `run.paused`, `run.resumed`, `run.reconciled`, `run.finished` |
| registry (snapshot) | every change to session, worktree, environment or worker records (resource ownership changes, §4.3) |

- **Non-durable records** (no fsync; may be lost on crash): `task.started` (disposition observed), `task.progress`,
  streaming summaries, UI notifications, usage records. Their loss must only degrade diagnostics, never correctness.
  Every decision that depends on them has a durable or reconstructible source (§7).
- Streaming events from workers are **not** persisted by the orchestrator. Pi's own session file holds the
  transcript.

## 6. S2: Crash-safe dispatch ordering, payloads and recovery evidence

Task states: `queued → dispatching → running → completed | failed | cancelled | unknown`.

### 6.1 Payload persistence

- `task.queued` contains the **full task payload** when ≤ 64 KiB: `{text, images?: none in v1}` plus
  `payloadSha256`.
- Larger payloads are first written to `tasks/payloads/<taskId>.txt` (atomic + durable, §5.2). Then `task.queued`
  records `{payloadRef, payloadSha256, payloadBytes}`.
- A queued task is executable after any restart. Before dispatch the payload is re-read and its hash verified;
  mismatch or missing ⇒ `failed: PAYLOAD_CORRUPT` (never dispatched).

### 6.2 Dispatch sequence

| Step | Durable write before proceeding | Then |
|---|---|---|
| 1 | (payload file if large) → `task.queued {taskId, sessionId, payload or payloadRef, payloadSha256, modeId, dedupeKey}` | task visible in queue |
| 2 | — | acquire dispatch ownership (ADR-0003 §7) |
| 3 | `task.mode_request_intent {token, instanceId}` (only if a mode switch is needed) | send `/mode` RPC |
| 4 | `task.dispatch_intent {instanceId, dispatchCursor (journal leafId), payloadSha256}` | send `/orch-task <taskId>` (worker records `orchestrator.task-begin`, §6.4), then the task `prompt` RPC |
| 5 | `task.started` (non-durable) | wait for `agent_settled` |
| 5c | `task.cancel_requested {reason: "user" \| "budget" \| "timeout"}` (durable) | send RPC `abort` |
| 6 | `task.terminal {outcome, evidence}` | release ownership |

**Live terminal evidence** (worker alive and connected): the outcome is decided only on the `agent_settled` event for
the dispatched run. `agent_end`, an assistant `stopReason`, or an RPC `abort` acknowledgement alone are never terminal
evidence.

- `agent_settled {aborted:false}` ⇒ `completed`, or `failed` if the last assistant message of the run has
  `stopReason:"error"`.
- `agent_settled {aborted:true}` after a durable `task.cancel_requested {reason:"user"}` ⇒ `cancelled` (confirmed);
  with `reason: "budget"` or `"timeout"` ⇒ `failed: BUDGET_EXCEEDED` / `failed: TIMEOUT` (the orchestrator stopped
  the run deliberately and termination is confirmed).
- `agent_settled {aborted:true}` without a cancel request ⇒ `failed: INTERRUPTED`.

### 6.3 Recovery after a controller or worker crash

Journal evidence is read from the worker's Pi session file (read-only, active branch, ADR-0003 §6). It is
considered only when **the worker process is verified gone** (reaped or verified dead). A live or unresolved orphan
means the outcome stays `unknown` until the orphan is resolved, after which recovery re-runs.

**Terminal evidence is the task-correlated `orchestrator.task-settled` entry (§6.4), and nothing else.** A
terminal-looking assistant message is *not* evidence, because a continuation, retry, compaction-retry, or queued
message may still have been pending when the process died.

| Evidence on the active branch after `dispatchCursor` | Recovered outcome |
|---|---|
| no `dispatch_intent` (last durable record `task.queued`) | `queued` (nothing was sent) |
| last durable record `task.mode_request_intent` | `queued` with `modeSwitchUnresolved` (mode re-established by a fresh instance) |
| `task-begin` and `task-settled` for this `taskId` + `instanceId`, `aborted:false`, `lastStopReason:"stop"` | `completed` (`evidence: task-settled`) |
| same, `aborted:false`, `lastStopReason:"error"` | `failed` |
| same, `aborted:true`, durable `task.cancel_requested {reason:"user"}` exists | `cancelled` (confirmed) |
| same, `aborted:true`, durable `task.cancel_requested {reason:"budget"\|"timeout"}` exists | `failed: BUDGET_EXCEEDED` / `failed: TIMEOUT` |
| same, `aborted:true`, no cancel request | `failed: INTERRUPTED` |
| anything else: no `task-settled`, mismatched ids, more than one `task-begin` for the task, entry off the active branch, session file unreadable, worker not verified gone | `unknown` |

- Recovered outcomes are written as `task.reconciled {outcome, evidence}`.
- **No automatic replay.** `unknown` tasks are never re-sent. The user may enqueue a new task (new `taskId`) after
  `/task inspect <taskId>` shows the evidence. Tool side effects of any non-`queued` task are of unknown extent.

### 6.4 Task-correlated session entries (worker role)

Using only existing surfaces (an extension command and session entries; ADR-0003):

- `/orch-task <taskId>` (command owned by the orchestrator package, ownership-checked like `/mode`, ADR-0003 §9) is
  accepted only while the worker is idle and owned by a dispatch transaction. The worker role stores `taskId` in
  memory and appends:

```ts
// customType: "orchestrator.task-begin"
interface TaskBeginEntryV1 { protocol: 1; instanceId: string; taskId: string; at: string; }
// customType: "orchestrator.task-settled" — appended from the worker role's agent_settled handler
interface TaskSettledEntryV1 { protocol: 1; instanceId: string; taskId: string; aborted: boolean;
  lastStopReason: "stop" | "error" | "aborted" | "length" | "toolUse" | null; at: string; }
```

- `task-settled` is written in the `agent_settled` handler for the first run that starts after `task-begin`.
  `agent_settled` is Pi's final, notification-only "will not continue automatically" event. The in-memory task id
  is then cleared. A prompt that is consumed without starting a run (`disposition: handled`) produces no
  `task-settled`; the controller observes that live and records `failed`.
- Live dispatch still decides outcomes on the RPC `agent_settled` event (§6.2). The entries exist for crash recovery.
- **To be verified in M2** (probe before relying on it): `pi.appendEntry` from `agent_settled` is persisted to the
  session file, and is ordered after all entries of the run. Until verified, recovery treats a missing or
  unverified `task-settled` as `unknown`.

## 7. S5: Authoritative sources and cross-journal reconciliation

| State | Authoritative source | Derived copies |
|---|---|---|
| Sessions, worktrees, environments, worker records | `registry.json` | dashboard |
| Conversation, model/mode history, usage per assistant message | Pi session file (read-only) | `usage.jsonl` |
| Task lifecycle | `tasks/<sessionId>.jsonl` | dashboard, run view |
| Workflow lifecycle, approvals, gates | `runs/<runId>/events.jsonl` | `run.json` |
| Usage accounting | Pi session files | `usage.jsonl` (cache) |

Ordering rules for writes that span journals (no transactions):

1. A workflow stage that runs a task writes `stage.started {taskId}` (run journal, durable) **before**
   `task.queued` (task journal, durable).
2. The task reaches `task.terminal` **before** the run writes `stage.finished`.

Reconciliation at startup (lock owner only), in this fixed order: registry → tasks → runs → usage.

| Inconsistency found | Rule |
|---|---|
| `stage.started {taskId}` but no such task in the task journal | the stage never dispatched anything; stage attempt → `not_dispatched`; run → `needs_reconciliation` (user decides; no automatic re-run) |
| task `task.terminal` but run lacks `stage.finished` | append `stage.finished {outcome derived from task, reconciled:true}` (the task journal is authoritative for execution) |
| task `unknown` | stage → `unknown`; run → `needs_reconciliation` |
| task references a run that does not exist | task kept; reported as `ORPHAN_TASK`; no action |
| registry record `spawning`/`running` for a worker | ADR-0004 §3.6 orphan check, then reaping |
| registry resource `creating` (worktree/environment) | inspect git / Docker for the recorded identifiers; mark `present` or `absent`; **never** delete; absent+creating → `failed` |

- **Usage identity**: each usage record's key is `(sessionId, entryId of the assistant message)`. For nested usage
  (`pi.appendUsage`), it is the usage entry id. The ledger is rebuilt or extended by scanning session files and
  skipping existing keys. Replay or recovery cannot double-count. Missing usage records are recomputed from the
  session file.

## 8. S6: Corruption handling and schema versions

- **Torn final record**: the last line of a journal without a trailing `\n`, or one that is not valid JSON, is
  treated as a torn write. Only the **lock-owning** controller may repair it: copy the fragment to
  `quarantine/<journal>.<ts>.torn`, `fsync`, then `ftruncate` the journal to the end of the last complete line,
  `fsync`. The repair is logged and shown in the dashboard once.
- **Any other corruption** (invalid JSON or schema violation in a non-final line, `seq` gap or regression, duplicate
  `id`): the journal is **left untouched**. The affected scope (that session's tasks, or that run) is marked
  `CORRUPT`, and dispatch and workflow progress for it are refused. `/orch doctor` shows file, line, and reason.
  Recovery is manual: the user inspects the file, then either fixes it or moves it aside with
  `/orch doctor --archive <path>` (moves to `quarantine/`, never deletes). History is never silently discarded.
- **Unknown schema versions**: a file or record whose `schema` is newer than supported is not read for decisions and
  never modified. The scope is marked `SCHEMA_UNSUPPORTED`, and the remedy is to upgrade the orchestrator.
- **Schema upgrades**: performed only by the lock owner and never in place:
  1. Write the upgraded snapshot under a new name (`registry.v2.json`) using §5.2.
  2. Durably write a marker `upgrade.json {from, to, completedAt}` (§5.2).
  3. Only then stop reading the old file; it stays as `registry.v1.json.bak` until the next successful start.

  An interrupted upgrade (no marker) restarts from the untouched old file. Journals are never rewritten: new records
  use the new schema, and readers support all listed versions.
- **Identifier validation** (S4): `sessionId` UUID (`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`),
  `runId`/`taskId`/`envId`/`controllerInstanceId` ULID (`^[0-9A-HJKMNP-TV-Z]{26}$`), `instanceId` base64url
  (`^[A-Za-z0-9_-]{22}$`). Aliases (`^[a-z0-9][a-z0-9-]{0,47}$`) are lookup metadata in `registry.json` only. Every
  path is built with `path.join(stateDir, …)` from validated ids and checked to resolve inside `stateDir` (realpath
  prefix check) before use. Anything else is `INVALID_ID`.


**Amendment 2026-12-14 (ADR-0011 §2.5).** The realpath check uses `fs.realpathSync.native`; `stateDir` identity for
the control lock uses `(dev, ino)`. Identifiers are validated case-exactly (UUIDs lowercase, ULIDs uppercase), so
case-insensitive volumes cannot make two valid ids collide.

## 9. Consequences

- Small implementation: atomic-write helper, journal append/read with torn-tail handling, abstract-socket lock,
  reconciliation rules. No database or framework.
- `fsync` cost is paid only for a handful of decision-critical records per task or stage, never per streaming
  event.
- Some outcomes stay `unknown` by design. The user decides, and nothing is replayed.
- Revisit if concurrent writers, multi-machine use, or querying across many runs become requirements.

## 10. Verification (acceptance criteria for the milestones that implement it)

- Lock: two controllers started concurrently → exactly one owner; SIGKILL of the owner → a new controller acquires
  the lock immediately; the read-only controller performs zero writes (checked with file hashes and mtimes over the
  whole `stateDir`); simulated lock-server failure → read-only immediately.
- Spawn crash injection: kill the controller after step 2 and after step 3 of §4.3 (before PID persistence) →
  the instance is discovered via `--mode-instance`, the reservation stays `reserved` until reaping, and no
  unidentified process is signalled.
- Queued task payloads (inline and file-referenced) survive restarts and execute with a verified hash; a corrupted
  payload file → `PAYLOAD_CORRUPT`, never dispatched.
- Ambiguous terminal evidence: fixtures for each "anything else" row of §6.3 → `unknown`; a terminal-looking
  assistant message without `task-settled` → `unknown`; `task-settled` from another instance or task → `unknown`.
- M2 probe: `task-settled` appended in `agent_settled` is persisted and ordered after the run's entries, including
  after retries, continuations, and compaction retries.
- Journal durability: new journal file and new run directory are fsynced (file and parent); injected short write
  and `fsync` failure → no dependent RPC/spawn/git/Docker operation happens, and the scope is
  `JOURNAL_WRITE_FAILED`.
- Crash injection at every step of §6 (kill the controller between each durable write and the next RPC) → the
  recovered outcome matches the table; no task is re-sent.
- Snapshot writes: kill during each step of §5.2 → old or new file intact, never partial; leftover temp files
  quarantined.
- Journals: torn last line repaired only by the lock owner; a corrupted middle line → scope `CORRUPT`, file
  unchanged; unknown schema → untouched.
- Usage rebuild from session files twice in a row → identical ledger (no double counting).
- Path traversal attempts (`../`, absolute paths, NUL, alias as path) → `INVALID_ID`.
- Probe to establish whether Pi persists a user message before any provider request or tool execution (informs the
  "no message ⇒ not delivered" rule in §6; until then that rule stays `unknown`).

**Amendment 2026-12-14 (ADR-0011 §5).** Every item above is verified natively on Linux and on macOS.
