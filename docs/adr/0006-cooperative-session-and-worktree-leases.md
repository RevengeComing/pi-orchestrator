# ADR-0006: Cooperative session and worktree ownership (kernel-held locks + durable workspace reservations)

- Status: **Accepted** (revision 3, final; approved 2026-12-11 with decisions D1–D5 and corrections O1–O6)
- Date: 2026-12-11
- Amended 2026-12-14 by ADR-0011: the lock primitive is platform-specific behind one interface (Linux: abstract sockets; macOS: `O_EXLOCK` lock files); worktree and control keys use `(dev, ino)`; macOS facts and limitations; verification on both platforms.
- Pi version verified: 1.9.1

## 1. Context and verified facts

Pi 1.9.1 has no session-file locking. Only Pi processes that load the orchestrator extension can participate in any
protection, so all protection here is **cooperative**.

| # | Fact | Source |
|---|---|---|
| K1 | Startup order: open/create the session (`--fork` writes a new file; `--name` appends `session_info`) → extension factories run (`resourceLoader.reload`) → `createAgentSession` appends initial `model_change`/`thinking_level_change` (new session: in memory only until a conversation exists; existing session missing a thinking entry: written to the file) → `bindExtensions` → `session_start` | `dist/main.js` (~610–790), `core/sdk.js`, `core/agent-session.js` |
| K2 | Session replacement (`/new`, `/resume`, `/fork`, `/clone`, `/reload`) emits `session_shutdown` and recreates the extension instance in the **same process**. `session_before_switch` (new/resume, with `targetSessionFile` for resume) and `session_before_fork` can cancel. `/reload` cannot be cancelled | docs/extensions.md, `core/agent-session-runtime.js` |
| K3 | Abstract-namespace Unix socket bind is atomic and exclusive (`EADDRINUSE`), and is released by the kernel when the process dies, including SIGKILL | verified locally 2026-12-11 |
| K4 | Listening sockets created by Node/libuv on Linux are expected to be close-on-exec, so child processes do not inherit (and do not prolong) a lock | to be verified in M2 (§9) |
| K5 | The `pi` launcher `exec`s into Node; the spawned PID is the worker Pi process | `~/.pi/agent/bin/pi` |
| K6 | The abstract socket namespace is per **network namespace** and Linux-specific | Linux semantics |


**Amendment 2026-12-14 (ADR-0011 §1).** K3–K6 describe the **Linux** backend. macOS facts are ADR-0011 M1–M5:
`O_EXLOCK` lock files are atomic, exclusive, kernel-released and not inherited (K4 holds); they are scoped to the
uid's `$HOME` filesystem rather than a network namespace (K6 does not apply).

## 2. Decisions on review (2026-12-11)

- **D1** One live worker per worktree, regardless of its current mode.
- **D2** No shared read leases, lock upgrades, or concurrent review and implementation in one worktree.
- **D3** Passive interactive Pi execution inside a worktree owned by another managed process is **completely
  blocked**.
- **D4** No acknowledgement-based bypass of an actively held worktree lock. The user stops the owner or completes
  explicit workspace recovery first.
- **D5** Passive Pi sessions also acquire cooperative worktree ownership (protection in both directions).

## 3. Lock primitive (O5)

- **Names** (canonical identities; all cooperating processes must compute them identically):

```text
\0pi-orchestrator/<uid>/control/<h(realpath(stateDir))>
\0pi-orchestrator/<uid>/session/<sessionId>              sessionId: lowercase UUID, validated
\0pi-orchestrator/<uid>/worktree/<h(realpath(worktree))>  realpath of the worktree root, UTF-8 bytes
```

  `h` = first 16 hex characters of SHA-256 over the UTF-8 bytes.
- **Acquisition is the atomic bind only.** A preliminary connect check is never used to decide that a lock can be
  taken.
- **Probing** (connect to the name) is used **only** for diagnostics and for refusing operations. It is tri-state:
  `ECONNREFUSED` ⇒ *free*; connected ⇒ *held*; **any other error** (e.g. `EACCES`, `EAGAIN`, timeout) ⇒ *unknown*,
  which is treated as **held** (fail closed). A probe never steals or breaks a lock.
- **The lock server accepts no protocol**: every incoming connection is closed immediately without reading. It is
  not an IPC channel, and no separate locking daemon exists.
- **Kernel-held ownership is separate from metadata.** Ownership exists if and only if the bind is held by a live
  process. Metadata (`registry.json` reservations, `controller.json`, session-lock entries) describes intent and
  history for diagnostics and recovery, and never substitutes for the bind.
- **Lock-server failure**: if a held server emits `error` or `close` unexpectedly, or a periodic self-check
  (`server.listening`, every 10 s) fails, ownership is considered **lost**:
  - controller: switch to read-only immediately (ADR-0005 §4.2); stop dispatch; do not signal workers;
  - worker or passive: `ctx.abort()`, gate all input and requests (§6), append an `orchestrator.lock-lost` entry,
    request shutdown. The controller treats a worker with lost locks as `quarantined`.
- **Limitations**:
  - Linux only.
  - All cooperating processes must run as the same uid in the **same network namespace**. Processes in containers,
    `unshare --net`, or another netns do not see these locks.
  - Abstract names have no filesystem permissions: another local user can pre-bind a name, which causes a visible
    "lock unavailable" error (denial of service, never unsafe).
  - The locks are cooperative: external editors, scripts, unmanaged Pi processes (`pi --no-extensions`,
    extension not installed), and other programs ignore them. No protection against those is claimed.


**Amendment 2026-12-14 (ADR-0011 §2.3).** The rules of this section are the shared semantics of the platform
`LockBackend`. Linux keeps the abstract-socket names above. macOS uses
`~/Library/Application Support/pi-orchestrator/locks/v1/<kind>/<key>.lock`, acquired by a non-blocking
`open(O_EXLOCK)` and probed tri-state with `O_SHLOCK`. On both platforms the `worktree` key is
`h("<dev>:<ino>")` of the worktree root directory instead of `h(realpath(worktree))`, so all spellings of one
directory map to one lock. The macOS backend validates the lock root (owner, `0700`, no symlinks, local filesystem),
never deletes, truncates, renames or replaces lock files, and checks that the descriptor and the path still name the
same object (dev, ino). On both platforms the "every 10 s" self-check above is a **nominal polling interval**, not a
guaranteed detection bound. Every handle is also checked **synchronously before every ownership-dependent operation**
(spawn, dispatch, `/mode`, reservation change, worktree or environment mutation, signalling). A mismatch is lock
loss, handled as above: controller read-only, worker or passive aborted, gated and quarantined. Acquisition is
asynchronous (`LockBackend.acquire(): Promise`, ADR-0011 §2.3): the worker acquires in an async extension factory,
which Pi awaits before the session is used, and no role proceeds as owner before kernel ownership is confirmed.

Additional limitation (macOS backend): a same-user process that deletes or replaces a held lock file makes a second
owner possible until the holder's next check, at the next ownership-dependent operation or on the nominal poll.
Detection is not instantaneous and has no guaranteed bound. The harness never does this. Durable reservations (§4.2)
are unaffected and still block every cooperating role. Lock files are not ownership evidence for other processes
(lsof does not report `flock` ownership on macOS, ADR-0011 M5).

## 4. Ownership model (O1: worktree ownership across controller crashes)

### 4.1 Who holds what

| Resource | Kernel lock held by | Durable metadata (written only by the lock-owning controller, ADR-0005) |
|---|---|---|
| Control | the controller | `controller.json` |
| Session | the Pi process running the session (worker or passive) | worker records in `registry.json`; `orchestrator.session-lock` session entries |
| Worktree (managed) | the Pi process running an agent in it (worker or passive) | **workspace reservation** in `registry.json` |

The controller does **not** hold worktree locks. A worker holds its worktree lock for its entire life, so a
controller crash does not release the worktree while the worker lives.

### 4.2 Workspace reservation (durable)

Each managed worktree record in `registry.json` has `reservation`:

```ts
type Reservation =
  | { state: "free" }
  | { state: "reserved"; instanceId: string; sessionId: string; controllerInstanceId: string; since: string }
  | { state: "quarantined"; reason: string; since: string; processes?: Array<{ pid: number; cmd: string }> };
```

- `reserved` is written durably **before** a worker is spawned (spawn intent, ADR-0005 §4.3). It stays `reserved`
  through worker execution, controller crashes, and worker termination.
- It returns to `free` only after **reaping** has verified that nothing of that worker remains
  (ADR-0004 §3.4 W1): worker gone, process group empty, no user process with a cwd inside the worktree.
- `quarantined` is set when reaping cannot verify termination. Only explicit recovery
  (`/workspace recheck`, `/workspace release --confirm` after inspection) returns it to `free`.
- Passive Pis do not write the registry (single writer). Their ownership is the kernel lock only (§4.3), and their
  residue is caught by the controller's pre-spawn workspace check (§4.4).

### 4.3 Acquisition rules (all roles)

A process may run an agent in a managed worktree only if **all** hold:

1. `registry.json` is readable and its reservation for that worktree is `free`, or is `reserved` for **this**
   process's own `instanceId` (workers only). If the registry is unreadable, corrupt, or has an unsupported schema,
   and the cwd is inside the configured worktrees root ⇒ refuse (fail closed).
2. The worktree lock bind succeeds.
3. The session lock bind succeeds (§5).

Any failure ⇒ refuse to run (worker: exit before the session is used, §5.2; passive: blocked and shut down, §6).
"Managed" means the cwd's worktree root appears in `registry.json`. Repositories that the orchestrator does not
manage are not affected, so ordinary use of several Pi sessions in one normal checkout is unchanged.

### 4.4 Controller pre-spawn and recovery checks

Before writing a reservation and spawning a worker, the controller verifies that the reservation is `free`, the
worktree lock probes *free* (an *unknown* probe counts as held), and no user process has a cwd inside the worktree
(this catches residue of passive sessions too). Any failure ⇒ `WORKTREE_BUSY` with the processes listed.

| Situation | Outcome |
|---|---|
| Controller crashes, worker alive | worker still holds the worktree and session locks; reservation `reserved`; passive Pis refuse; the new controller sees an orphan (ADR-0004 §3.6) |
| Worker dies, descendants alive, controller dead | locks free (K4), reservation still `reserved` ⇒ passive Pis refuse (rule 1); the new controller reaps and quarantines if residue remains |
| Passive Pi holds the worktree, controller wants to spawn | pre-spawn probe *held* ⇒ `WORKTREE_BUSY`. If a race lets the spawn proceed, the worker's bind fails and it exits (§5.2); the controller reaps, then resets the reservation to `free` and reports `WORKTREE_LOCKED` |
| Workspace `quarantined` | every role refuses until explicit recovery |

## 5. Session ownership (O4)

### 5.1 Lifecycle coverage and ordering

Rule: **acquire before release, never a gap for the session that continues; release only what is no longer used.**
Locks are kept in a process-global registry (`globalThis`), so they survive extension-instance replacement (K2)
within the same process.

| Event | Worker (controlled) | Passive |
|---|---|---|
| Startup | **extension factory** acquires session and worktree locks from controller-provided env (`PI_ORCH_SESSION_ID`, `PI_ORCH_WORKTREE`, validated). This happens before `createAgentSession` writes anything (K1). On failure: write `PIORCH_LOCK_CONFLICT <session\|worktree>` to stderr and `process.exit(75)` (fail fast, no session mutation by Pi after open) | `session_start` acquires the session lock and, if in a managed worktree, the worktree lock (rules §4.3). On failure: §6 |
| `/new` | not used in managed workers (ADR-0003 §6: quarantine) | new session id is unknown before the switch; acquire at the new instance's `session_start` (fresh id, conflict only on UUID collision ⇒ §6) |
| `/resume <file>` | not used | `session_before_switch`: read the target's session id from its file header (read-only), **bind its lock** in the global registry; failure ⇒ cancel the switch. Old lock released in `session_shutdown` only after the new one is held |
| `/fork`, `/clone` | not used | new session id; acquire at `session_start`; failure ⇒ §6 |
| `/reload` | prohibited (ADR-0003 §9) | locks kept in the global registry across the reload; the new instance adopts them (verifies ids) |
| Quit / SIGTERM / SIGHUP | release in `session_shutdown(quit)` | same |
| Crash / SIGKILL | kernel releases (K3); reservation stays (worker) | kernel releases |

The handshake condition ADR-0003 §3 (9) is satisfied only by an `orchestrator.session-lock` entry written in
`session_start` **after** the factory-time acquisition succeeded, i.e. lock acquisition precedes worker readiness:

```ts
// customType: "orchestrator.session-lock"
interface SessionLockEntryV1 { protocol: 1; role: "worker" | "passive"; instanceId: string | null; sessionId: string;
  sessionLockHeld: boolean; worktree: string | null; worktreeLockHeld: boolean | null; pid: number; at: string; }
```

### 5.2 Worker failure on conflicts

A controlled worker that cannot acquire either lock never reaches `session_start`. It exits with code 75 and a
`PIORCH_LOCK_CONFLICT` stderr line. The controller maps that to `start_failed: SESSION_LOCKED | WORKTREE_LOCKED` and
reaps before touching the reservation.

### 5.3 Pi lifecycle limitations (documented, not solvable by an extension)

Before any extension code runs (K1), Pi may already have:

- created a new session file (`--fork` CLI flag);
- appended `session_info` (`--name`) to an existing session file;
- for **passive** startup only: appended `thinking_level_change` to an existing session that lacks one (older
  sessions), and possibly other startup metadata (to be enumerated by the M2 probe in §9).

These pre-extension writes are small metadata appends, but they can happen while another process owns the
session. For controlled workers they do not occur: the orchestrator never passes `--name` or `--fork` for existing
sessions, and the sessions it creates always contain a thinking entry. Passive protection therefore starts at
`session_start` and is documented as such.

## 6. Enforcement for refused passive sessions (O4, D3, D4)

The input gate alone is not enough. A passive Pi that is refused (session conflict, worktree owned, reservation not
`free`, quarantine, unreadable registry in a managed path, or lock lost) immediately:

1. notifies the user with the owner diagnostics and the recovery path (stop the owner or complete workspace
   recovery);
2. applies the same request gates that M0 proved effective: `input` → `handled`, `context` → `ctx.abort()`,
   `session_before_compact` / `session_before_tree` → cancel, `cache_warming_decision` → `stop`, `user_bash` →
   handled with an error result, `tool_call` → block;
3. calls `ctx.shutdown()` (interactive: immediately when idle, as at startup).

There is no acknowledgement-based bypass. Requests issued by other extensions in that process before shutdown
completes are outside the guarantee (ADR-0002 §6, D15).

## 7. Consequences

- Worktree ownership survives controller crashes (the worker holds it) and process death (the durable reservation
  holds it until reaping).
- Session conflicts and occupied managed worktrees are hard failures for every cooperating Pi.
- One worker per worktree serializes stages on that worktree; parallelism comes from multiple worktrees.
- Protection is cooperative, Linux-only, and same-uid/same-netns. Unmanaged repositories are unaffected.

## 8. Not protected

External editors, shells and scripts; Pi processes without the extension; processes that left the worker's
process group (ADR-0004 W5); Docker containers with bind mounts; processes in other network namespaces; another user
pre-binding names.


**Amendment 2026-12-14.** On macOS, lock files of this ADR are also unaffected by `unshare`-style namespaces; the
"other network namespaces" item applies to Linux only. Lock files deleted or replaced by other same-user programs are
covered by the ADR-0011 §2.3 limitation.

## 9. Verification (M2 acceptance criteria; M4 for worktree-specific cases)

- Controller SIGKILL while a worker owns a worktree: passive Pi in that worktree is refused (lock held); after the
  worker is stopped, the passive Pi is still refused while the reservation is `reserved`; after reaping it is
  allowed.
- Passive-session acquisition during orphan recovery: refused until the reservation is `free`.
- Controller death between worker spawn and PID persistence (ADR-0005 §4.3): the instance is discovered by
  `--mode-instance`, and the reservation is never released before reaping.
- Concurrent worktree acquisition: two workers, two passive Pis, and mixed worker/passive racing for one worktree:
  exactly one wins and the others refuse cleanly.
- Session lifecycle conflicts: startup, `/resume`, `/new`, `/fork`, `/clone`, `/reload`, quit, crash, as in §5.1,
  including no gap for a session across `/reload` and switch.
- Lock release and reacquisition: SIGKILL ⇒ immediate rebind; `/reload` keeps locks; quit releases.
- Unexpected lock-server failure (simulated `close`): controller → read-only; worker → aborted, gated, quarantined;
  passive → refused and shut down.
- Probe tri-state: injected probe errors are treated as held.
- K4: a bash descendant of a worker does not keep the lock bound after the worker exits; the reservation still
  blocks until reaping.
- Enumerate Pi's pre-extension session writes for passive startup paths (§5.3) and record them in
  `docs/COMPATIBILITY.md`.

**Amendment 2026-12-14 (ADR-0011 §5).** Every item above is verified natively on Linux and macOS. Additional
items: equivalent-path exclusivity (case spellings, symlink aliases, macOS firmlinks, Linux bind mounts), a
case-sensitive volume, lock-root validation, descriptor/path identity after unlink and replace (macOS), and the
probe-interference retry (macOS). The K4 item is verified for both backends.
