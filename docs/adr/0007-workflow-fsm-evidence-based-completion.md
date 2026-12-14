# ADR-0007: Explicit workflow FSM with evidence-based completion

- Status: **Accepted** (revision 3, final; approved 2026-12-11 with decisions Q1–Q3 and corrections F1–F6)
- Date: 2026-12-11
- Amended 2026-12-14 by ADR-0011: §5.4 process check through the platform `ProcessInspector`.
- Revision 3 changes: fingerprint v2 (independent index and worktree hashing, symlinks not followed, framed
  serialization, unborn HEAD, recursive submodules); final verification must be a non-mutating gate after the last
  possible mutation; practical quiescence; command-stage interruption; path-based validation; per-iteration
  approvals; mode-config rebinding; task-settled evidence (with ADR-0005).

## 1. Context

Workflows automate repeatable stages. Requirements: explicit transitions; no false success; bounded loops;
approvals bound to approved content; no silent re-execution after crashes; model claims are never evidence.
Constraints: ADR-0003 §7 (dispatch), ADR-0004 (process lifecycle, reaping), ADR-0005 (durability, task outcomes,
reconciliation), ADR-0006 (one worker per worktree, reservations).

The fingerprint is **evidence of the covered workspace content** at verification time. It is not a guarantee of
application correctness or of external environment reproducibility.

## 2. Decisions on review (2026-12-11)

- **Q1** Ignored files are excluded by default; `fingerprint.includeIgnored` lists opt-in paths.
- **Q2** `GATE_MUTATED_WORKTREE` is the default failure. Build and test caches should live outside the fingerprint
  scope (outside the worktree, or in ignored paths) rather than declaring test gates as mutating.
- **Q3** Interrupted stages are rerun only through an explicit `/run resolve … rerun`. No one-key rerun, no automatic
  replay.

## 3. Model

- A workflow is a directed graph of stages of type `command`, `agent`, `approval`, `end`, with explicit transitions
  per outcome. There is no implicit ordering.
- Stage outcomes and their transition behaviour:

| Type | Outcomes that follow edges | Outcomes that never follow edges (→ `needs_reconciliation`) |
|---|---|---|
| `command` | `success`, `failure` (see §6 for when timeouts/signals count as failure) | `interrupted`, `unknown` |
| `agent` | `success`, `failure`, `findings` | `cancelled`, `INTERRUPTED`, `unknown` |
| `approval` | `approved`, `rejected` | — |
| `end` | — | — |

- **Agent stage mapping** (from the task outcome, ADR-0005 §6):

| Task outcome | Stage outcome |
|---|---|
| `completed`, required output artifact present and valid | `success`, or `findings` if the review schema has ≥ 1 blocking finding |
| `completed`, output missing or invalid after the single repair prompt | `failure` |
| `failed` (run error, input refused, mode switch failed, budget exceeded) | `failure` |
| `failed: INTERRUPTED`, `cancelled`, `unknown` | no edge; `needs_reconciliation` |

  An agent's statement that it succeeded or that tests pass is never an outcome.

- **Mutation classification** of a stage (used statically and at runtime):
  - **M (may mutate)**: an agent stage whose mode's effective tools include `edit`, `write` or `bash`; a command
    stage declared `mutates: true` (including mutating gates); environment builtins with read-write bind mounts into
    the worktree (ADR-0008); and at runtime any stage attempt whose outcome is `interrupted`, `INTERRUPTED`,
    `cancelled` or `unknown`, plus every manual reconciliation decision.
  - **V (verification)**: a `gate: true` command stage that is not `mutates: true`, and only when it ends `success`
    with before == after fingerprints (§5.3).
  - **N (neutral)**: approvals; agent stages whose mode has none of the mutating tools; non-gate command stages
    declared `mutates: false` (the default for commands that are not gates is `mutates: true`).

## 4. Static validation (at load, at run start, and on config rebinding)

1. Schema valid; `start` exists; every target exists; outcome keys valid per stage type.
2. Every stage reachable from `start`; at least one `end{success}` and one `end{failure}` reachable.
3. Every cycle contains a stage with explicit `maxVisits`; a global `maxStageExecutions` is required.
4. **Path-based verification rule.** Search the product graph *(stage, verifiedSinceLastMutation)*. Traversing an M
   stage sets the flag false. Traversing a V stage **via its `success` edge** sets it true. N leaves it unchanged.
   Every reachable `(end{success}, flag)` state must have `flag = true`. A workflow where any path can reach
   `end{success}` without a successful non-mutating gate after the last M stage is rejected. The check is on paths,
   not on the presence of a gate node.
5. Approval consumers: every path from a producer of artifact *X* to a stage that consumes *X* as an approved input
   passes through an approval stage for *X* via its `approved` edge **after the last visit to any producer of X**. A
   loop that regenerates *X* therefore requires a new approval in the same iteration.
6. Agent stages reference existing modes and required tools; command stages reference repo commands or builtins.

## 5. Evidence

### 5.1 Fingerprint v2 (read-only)

All git invocations use `git --no-optional-locks -c core.fsmonitor=false -c core.untrackedCache=false
-c core.quotePath=false` with `GIT_OPTIONAL_LOCKS=0`, so no index refresh, untracked-cache, or fsmonitor writes or
hooks occur. No objects are written (`git hash-object` is not used). Content is read from the filesystem with
`lstat` and is never followed through symlinks.

Components, each computed independently:

| Component | Source | Captures |
|---|---|---|
| `head` | `git rev-parse --verify --quiet HEAD^{commit}`; empty ⇒ literal `unborn` | commits |
| `index` | raw output of `git ls-files --stage -z` (mode, object id, stage number, path), including unmerged entries | staged state, independent of HEAD and the worktree (detects a staged change hidden by an opposite unstaged change) |
| `tracked` | for each unique path from `git ls-files --cached -z`: `lstat` the worktree path ⇒ `absent` / `symlink` + raw `readlink` bytes / `file` + executable bit + SHA-256 of raw bytes / `gitlink` (submodule, §5.2) / `other:<type>` | unstaged state, independent of git's diff heuristics, stat cache and assume-unchanged/skip-worktree flags |
| `untracked` | each path from `git ls-files --others --exclude-standard -z`, hashed as in `tracked` | new files, contents, symlink targets |
| `ignored` | each path under `fingerprint.includeIgnored` (enumerated with `lstat`, not following symlinks), hashed as in `tracked` | opt-in ignored content (Q1) |
| `submodules` | §5.2 | submodule content |

An untracked **directory** entry (an untracked nested repository reported as `dir/`) is not hashable as content.
The fingerprint fails with `FINGERPRINT_UNSUPPORTED: untracked nested repository <path>` unless the path is ignored
or registered as a submodule.

**Serialization**: `fingerprint = SHA-256( "pi-orchestrator/fingerprint/v2" ‖ record* )`, where each record is
`tag (1 byte) ‖ uint64-BE length ‖ bytes`. Component order is fixed: head, index, tracked, untracked, ignored,
submodules. Within a component, entries are sorted by raw path bytes (byte order, not locale). Each entry is the
concatenation of framed fields (path, kind, payload). No delimiters can be confused with content.

### 5.2 Submodules

For each `gitlink` (mode 160000) in the index: if the submodule is initialized (has a `.git` entry), the same
fingerprint v2 is computed **recursively** inside it (head, index, tracked, untracked, its own submodules) and
recorded with the submodule path. An uninitialized submodule is recorded as `uninitialized` + the gitlink object id.
Failure to read an initialized submodule ⇒ `FINGERPRINT_UNSUPPORTED`. Coverage is therefore complete for
initialized submodules and explicit (gitlink id only) for uninitialized ones.

### 5.3 Gates and final verification

- A gate computes a quiescent fingerprint (§5.4) **before** and **after** its command.
- Non-mutating gate (`mutates` not set): exit 0 and before == after ⇒ `success`; durable
  `gate.passed {fingerprint, stageId, attempt}`. Exit 0 and before ≠ after ⇒ `failure: GATE_MUTATED_WORKTREE`.
  Non-zero ⇒ `failure` (durable `gate.failed`).
- Mutating gate (`mutates: true`): treated as an **M** stage. Its success never establishes verification.
- **Runtime verification state** (in the run journal; recomputed by folding events):
  - any M event (including mutating gates, `interrupted`/`unknown`/`cancelled` attempts, and every
    `/run resolve` decision) ⇒ `stale`;
  - a non-mutating `gate.passed` ⇒ `verified(fingerprint)`;
  - a `gate.failed` of any gate ⇒ `failed` (a previously passing gate is masked by the later failure).
- **`end{success}` is allowed only if** the state is `verified(fp)` and a fresh quiescent fingerprint equals `fp`.
  Otherwise the run ends `failed: UNVERIFIED_CHANGES` or `failed: VERIFICATION_FAILED`.
- **Manual reconciliation cannot bypass verification**: `/run resolve` sets the state to `stale`, and a gate stage
  can be resolved only as `failure`, `rerun`, or `cancel`, never as `success`.

### 5.4 Quiescence

A fingerprint is computed only when all hold, combining cooperative ownership, dispatch state, and process checks:

1. **Ownership**: the worktree's reservation is `reserved` for this run's worker instance or `free`, and the
   worktree lock is held by that worker or probes *free* (ADR-0006).
2. **Dispatch state**: no task `dispatching`/`running` for that worker; the worker is `ready` with `get_state` idle
   and no open agent run; no other stage of the run is executing.
3. **Process check** (`/proc/*/cwd` of the current uid inside the worktree realpath). The following are
   **positively identified and excluded**:
   - the run's own idle worker process (pid + start time + `--mode-instance` verified);
   - the fingerprinting git processes (children of the controller with known pids);
   - processes matching `quiescence.ignore` entries in the repo profile. Each entry matches by executable name and
     must be an interactive shell or similar with **no child processes** (default list: `bash`, `zsh`, `fish`, `sh`,
     a shell sitting in the directory).

   Any other process, including any member of the worker's process group other than the worker itself, ⇒ not
   quiescent.
4. If not quiescent within the stage timeout ⇒ `failure: WORKTREE_NOT_QUIESCENT`, with the processes listed.

The cwd scan is a **conservative heuristic**, not proof. Processes with cwd elsewhere that write into the worktree,
containers writing to bind mounts, editors, and other users are not detected. No filesystem monitoring or sandbox is
introduced in v1.


**Amendment 2026-12-14 (ADR-0011 §2.4, §2.6).** The process check uses the filesystem-aware `cwdHolders()` (containment
by directory identity; unknown ⇒ not quiescent). The run's own idle worker is excluded only when it is a verified
process: on both platforms, a live child of the current controller, re-verified as in ADR-0011 §2.4 rule 1. Executable names for `quiescence.ignore` come from the platform table. On macOS, lsof's
command-name field may be truncated, so how the untruncated name is obtained is an M6 verification item, and a name
that cannot be established exactly is never ignored. An incomplete scan (`ok:false`) is "not quiescent".

## 6. Command stages: execution and interruption

- Spawned in their own process group with filtered env, `cwd` = worktree, argv without a shell. The spawn follows the
  same durable sequence as workers: `command.intent` (durable) → spawn → durable identity → run (ADR-0005 §4.3
  pattern, with a `commandInstanceId` in the environment `PI_ORCH_COMMAND_INSTANCE` for discovery).
- After the main process exits, the controller waits up to 10 s for the process group to empty, then applies the
  reaping checks (ADR-0004 W1, scoped to the group).

| Situation | Outcome |
|---|---|
| exit 0, group reaped | `success` (gate rules §5.3 apply) |
| non-zero exit, group reaped | `failure` |
| timeout or signal → controller kills the group (SIGTERM, 10 s, SIGKILL) → group reaped, no residue | `failure: TIMEOUT` / `failure: SIGNALED` |
| any exit, but group members remain or reaping cannot be verified | `interrupted: RESIDUAL_PROCESSES` (no edge) |
| controller crash with `command.intent` and no `stage.finished` | `unknown` (no edge; the command is never re-run automatically) |
| spawn error | `failure: SPAWN_ERROR` |

Residue keeps the worktree reservation `reserved` or `quarantined` per ADR-0004/0006 until explicit recovery.


**Amendment 2026-12-14 (ADR-0011 §2.4, clarification C2).** Command processes hold no Pi session lock and carry no
`--mode-instance` argument. While the spawning controller lives, they are its live children. The timeout and kill
rules above apply on both platforms after the re-verification of ADR-0011 §2.4 rule 1. After a controller restart:
- **Linux:** a command process is verified by pid, start time and `PI_ORCH_COMMAND_INSTANCE` in `/proc/<pid>/environ`.
- **macOS:** a command process can never be verified, because neither start time nor environment is available.

In both cases the stage is `interrupted`, the worktree reservation stays `reserved` until reaping succeeds (else
`quarantined`), nothing unverified is signalled, and the run waits for `/run resolve`. No command supervision
mechanism is added in v1.

## 7. Approvals

- `approval.granted {artifact, version, sha256, stageAttempt}` and `approval.rejected` are durable.
- Artifacts are immutable and versioned. When a producer writes version *n+1*, all approvals for earlier versions of
  that artifact are **superseded**, including within loops.
- Before dispatching a consumer, the orchestrator requires an approval for **exactly the latest version**, with a
  matching re-computed SHA-256, granted after that version was written. Otherwise `failure:
  APPROVAL_INVALIDATED`, and the user may approve the current version explicitly.

## 8. Frozen definitions and mode-config rebinding

- The workflow definition is copied to `runs/<runId>/workflow.json` (durable) and its hash recorded in
  `run.created`, together with the mode-config hash. Later edits to the workflow file never affect the run.
- A mode-config hash change pauses the run (ADR-0003 H6). On `/run resume`:
  1. the frozen workflow is re-validated (§4) against the **new** mode config, including recomputed mutation
     classification of every agent stage;
  2. invalid ⇒ the run cannot resume (`cancelled` via `/run cancel`, or stays paused);
  3. valid ⇒ durable `run.config_rebound {oldHash, newHash}`, and the verification state becomes `stale` (a new
     non-mutating gate is required before success).

  Completed stage outcomes are kept.

## 9. Run invariants

- One active stage attempt per run; **at most one active run per worktree**.
- Limits (`maxVisits`, `maxStageExecutions`, `maxMinutes`, `maxCostUsd`) end the run as `failed` with a specific
  reason. No automatic escalation.
- Pause takes effect only at stage boundaries.

## 10. Consequences

- Success requires a non-mutating verification gate after the last possible mutation, plus an unchanged fingerprint
  of the covered content.
- Fingerprints cost one full read of tracked and untracked files per gate (acceptable for Go/Python service
  repositories, and measured in M6).
- Uncertain outcomes stop the workflow for a human decision. Nothing is replayed.

## 11. Verification (M6 acceptance criteria)

- Staged change hidden by an opposite unstaged change (stage A→B, restore worktree to A) ⇒ fingerprint changes.
- Untracked symlink retargeted to another file with identical content ⇒ fingerprint changes.
- Unborn HEAD; dirty initialized submodule (tracked edit, staged edit, untracked file inside); uninitialized
  submodule; untracked nested repository ⇒ `FINGERPRINT_UNSUPPORTED`.
- No index or object writes: index mtime and object count unchanged; no fsmonitor hook invoked.
- A command that runs tests successfully and then modifies source ⇒ `GATE_MUTATED_WORKTREE`; a mutating gate followed
  directly by `end{success}` ⇒ rejected statically.
- A previously passing gate followed by a failed required gate ⇒ the run cannot complete successfully.
- Fingerprinting with the idle managed worker present ⇒ quiescent; with a leftover process in the worker's group ⇒
  `WORKTREE_NOT_QUIESCENT`.
- Interrupted command stage with unresolved descendants ⇒ `interrupted: RESIDUAL_PROCESSES`, no edge followed,
  reservation not released.
- Approval invalidation across loop iterations: plan v1 approved, rejected loop regenerates v2 ⇒ consumer refuses
  until v2 is approved.
- `/run resolve` cannot resolve a gate as `success` and always leaves the verification state `stale`.
- Mode-config rebinding: a mode gains `bash` ⇒ revalidation; a workflow that becomes invalid cannot resume.
