# ADR-0011: Supported platforms (Linux and macOS) and the platform abstraction

- Status: **Accepted, final** (2026-12-14: decisions P1–P8, four design changes, clarifications C1–C7, the explicit
  macOS limitation and the M2 acceptance criterion of C8, §4). "Verified on both platforms" for a revision
  additionally requires the native Fedora run (§2.10). That is not part of the design approval.
- Date: 2026-12-14
- Evidence: `docs/CROSS_PLATFORM_FEASIBILITY.md`, `tools/probes/feasibility/`, `tools/probes/results/darwin/`
  (native macOS 26.2 arm64). The Linux-only probes are written and pending on Fedora.
- Amends: ADR-0001, 0002, 0004, 0005, 0006, 0007, 0008, 0010 and `IMPLEMENTATION_SPEC.md` (dated amendment notes that
  refer to this ADR).

## 1. Context

v1 originally targeted Fedora only. Several mechanisms were Linux-specific:
- the cooperative locks (abstract-namespace sockets, ADR-0006 §3);
- process inspection (`/proc`, ADR-0004 §3.2–§3.6, ADR-0005 §4.3, ADR-0007 §5.4 and §6);
- the probe isolation (user and network namespaces);
- the TUI probes (util-linux `script`).

The harness is developed and used on Linux and on macOS, and both must be first-class.

Facts verified on macOS 26.2 (APFS, arm64, Node 24.12, Pi 1.10.0) without native modules or privileges:

| # | Fact | Probe |
|---|---|---|
| M1 | `open(2)` with `O_EXLOCK`/`O_SHLOCK` (0x20/0x10) and `O_NONBLOCK` takes a `flock(2)` lock atomically and without blocking. Node passes the numeric flags through. Exclusive across and within processes, released on SIGKILL, not inherited by descendants (`O_CLOEXEC`), 30 racers ⇒ 1 winner | `locks-flock`, `locks-darwin-identity` |
| M2 | A same-user unlink or rename-over of a held lock file lets another process lock a **new** inode. The holder notices only when it next compares `fstat(fd)` with `lstat(path)` | `locks-darwin-identity` |
| M3 | Abstract sockets do not exist (`EINVAL`). Filesystem sockets remain bound after the holder dies (stale), and loopback TCP ports can be co-bound on the wildcard address; both are rejected as lock primitives | `locks-sockets` |
| M4 | `/bin/ps` is setuid root, and Seatbelt forbids executing setuid binaries. `lsof` and `pgrep` are not setuid and work inside and outside the test sandbox. They provide pid, pgid, ppid, cwd path with device and inode, and an argv regex match (`pgrep -f` needs the `com.apple.sysmond` Mach service). They provide **no start time, no argv boundaries and no process environment**. Processes running under another effective uid (setuid, e.g. Terminal's `login`) cannot be inspected | `procs`, `occupancy` |
| M5 | **lsof does not report `flock` ownership on macOS.** A process holding `O_EXLOCK` and a second process that merely opened the same file `O_RDWR` without locking are listed identically (access `u`, lock field blank) | `locks-darwin-identity` (negative control) |
| M6 | APFS is case- and normalization-insensitive by default. `fs.realpathSync` keeps the caller's spelling; `fs.realpathSync.native` returns the stored spelling. A firmlink spelling (`/System/Volumes/Data/…`) keeps a **different** canonical string for the same `(dev, ino)` | `fs`, `locks-darwin-identity` |
| M7 | libuv's `fsync` on Apple platforms is `fcntl(F_FULLFSYNC)` (fallback `F_BARRIERFSYNC`, `fsync`); directory `fsync` works on APFS | `fs` |
| M8 | Seatbelt (`sandbox-exec`) enforces a network policy in the kernel without privileges, and child processes inherit it. With `(allow default)`, a sandboxed process could still have LaunchServices start an unsandboxed process, and a reserve-then-release mock port could be taken by a host process (both reproduced; both closed by §2.9) | `isolation-macos`, `isolation-gaps` |
| M9 | For a process whose cwd was deleted, lsof still reports the old path; `stat` of that path fails | `occupancy` |
| L1 | Pi awaits asynchronous extension factories before `createAgentSession` and `session_start` (`ExtensionFactory = (pi) => void \| Promise<void>`, `core/extensions/types.d.ts:1552`; `loader.js` `await factory(load.api)`). Event handlers may return promises (`types.d.ts:1247`) | Pi 1.10.0 `dist/` |

## 2. Decision

### 2.1 Platforms and Pi versions (P1, C3)

- v1 supports **Linux** and **macOS** as first-class platforms. Any other platform ⇒ `PLATFORM_UNSUPPORTED` in the
  orchestrator (control, worker and passive roles; fail closed).
- **Support is per platform and Pi version, with native evidence only:**

| Pi | Linux | macOS |
|---|---|---|
| 1.10.0 | supported (Fedora 40, historical evidence; current revision pending §2.10) | supported (native, current revision) |
| 1.9.1 | supported (Fedora 40, historical evidence) | **unverified**: refused with `PI_UNSUPPORTED` unless `PI_HARNESS_ALLOW_UNTESTED_PI=1` (then reported as unverified) |

- The runtime gate matches this table exactly. `SUPPORTED_PI_VERSIONS_BY_PLATFORM` lives in the mode manager's
  `compat.ts` and in the orchestrator's compatibility check. Adding a cell requires native evidence on that platform.
- A Linux VM on a Mac is not macOS evidence. macOS evidence comes from macOS on Apple hardware (GitHub's hosted macOS
  runners qualify). Architectures: macOS arm64 verified; Linux x86_64 historical; others unverified.

### 2.2 Platform boundary

- The orchestrator keeps all OS-specific code in `packages/orchestrator/src/platform/`: `index.ts` (selection by
  `process.platform`, once, at role start), `types.ts`, `linux/{locks,processes}.ts`, `darwin/{locks,processes}.ts`.
- The mode manager has no platform module. Its only platform-dependent code is the supported-version table (§2.1).
- A static test enforces that no other file in `packages/*/src` reads `process.platform`, apart from
  `platform/index.ts` and the two `compat.ts` version tables.
- Everything else is shared and portable: snapshots, journals, `fsync`, identifiers, spawn (`detached`), signalling,
  RPC, environment policy, push guard, git, Docker invocation, and the containment logic of §2.6 (which consumes
  platform-supplied data).

### 2.3 Lock interface and backends (P2, C5, C7)

```ts
type LockKind = "control" | "session" | "worktree";
interface LockBackend {
  /**
   * Non-blocking: fails immediately with HELD when another owner exists; never waits for a release, never steals,
   * breaks, deletes or replaces a lock. Resolves { ok: true } only after kernel ownership is confirmed
   * (Linux: the server's 'listening' event; macOS: open(O_EXLOCK) returned a descriptor and the descriptor/path
   * identity check passed). Rejections and errors never leave a partially held lock behind.
   */
  acquire(kind: LockKind, key: string): Promise<{ ok: true; handle: LockHandle } | { ok: false; code: "HELD" | "UNKNOWN" | "LOCK_DIR_UNSAFE"; detail: string }>;
  /** Diagnostics and refusals only; never used to decide that a lock can be taken. Unknown ⇒ treated as held. */
  probe(kind: LockKind, key: string): Promise<"free" | "held" | "unknown">;
}
interface LockHandle {
  /** Synchronous ownership check; called by the nominal poll and synchronously before every ownership-dependent operation. */
  check(): "ok" | { lost: string };
  release(): void;
}
```

- **Asynchronous contract.** Acquisition and probing are asynchronous, because the Linux socket backend completes
  `listen`/`connect` asynchronously. No caller may proceed as owner before `acquire` resolves `ok: true`. Callers can
  await (L1):
  - the worker role acquires its locks in an **async extension factory**, which Pi awaits before the session is
    created or written;
  - the passive role acquires in `session_start` and `session_before_switch` handlers, which may return promises;
  - the control role acquires during its asynchronous startup, before any state read that could lead to a write.
- `check()` stays synchronous on both backends: Linux uses `server.listening` plus the recorded `error`/`close`
  events; macOS uses `fstat` + `lstat`. That makes the pre-operation checks synchronous with the operation they guard.
- **Keys:**
  - `session` = the validated lowercase session UUID;
  - `worktree` = the first 16 hex characters of SHA-256 over `"<dev>:<ino>"` of the worktree root;
  - `control` = the same over `"<dev>:<ino>"` of `stateDir`, taken at acquisition.

  This replaces `h(realpath(…))` of ADR-0006 §3 on both platforms, because equivalent spellings (bind mounts,
  firmlinks, case variants) must map to one lock.
- A process-global registry on `globalThis` per process gives adoption across extension reloads (ADR-0006 §5.1) and
  prevents a second acquisition of a held key within the same process.
- **Loss detection.** Every handle is checked by a nominal **10 s polling interval** and **synchronously before every
  ownership-dependent operation**: spawn, dispatch, `/mode` request, reservation change, worktree or environment
  mutation, and signalling. The interval is a nominal poll, not a guaranteed detection bound: timer delays,
  event-loop stalls and suspension can lengthen it. Correctness relies on the pre-operation checks, not on the poll.
  On loss, the lost-lock handling of ADR-0006 §3 applies:
  - controller ⇒ read-only, no dispatch, no signals;
  - worker or passive ⇒ `ctx.abort()`, all gates closed, `orchestrator.lock-lost` entry, shutdown;
  - the controller quarantines the worker.

  Durable workspace reservations remain the authority for availability (ADR-0006 §4).
- No PID files, no lock timeouts, no stale-lock deletion.

**Linux backend.** Abstract Unix sockets `\0pi-orchestrator/<uid>/<kind>/<key>` as in ADR-0006 §3: `listen` resolves
⇒ owned; `EADDRINUSE` ⇒ `HELD`. A connect probe gives *free* (`ECONNREFUSED`), *held* (connected) or *unknown*.
Scoped per uid and network namespace.

**macOS backend.**

| Aspect | Rule |
|---|---|
| Lock root | `~/Library/Application Support/pi-orchestrator/locks/v1/`, fixed per user, independent of `--agent-dir`, `stateDir` and repository configuration (P2); subdirectories `control/`, `session/`, `worktree/` |
| Root validation (every acquisition, every check) | Every component from `$HOME` down is not a symlink, is owned by the current uid, and is not group- or world-writable. Harness-created directories are mode `0700`. The root's `statfs` type is in the local allowlist (APFS `0x1a`, HFS+ `0x11`). Violation ⇒ `LOCK_DIR_UNSAFE` (fail closed) |
| Acquisition | `open(<root>/<kind>/<key>.lock, O_RDWR\|O_CREAT\|O_NOFOLLOW\|O_NONBLOCK\|O_EXLOCK, 0600)` (libuv adds `O_CLOEXEC`). Then `fstat(fd)` must equal `lstat(path)` in dev and ino, be a regular file owned by the uid, and have `nlink ≥ 1`; otherwise close and `UNKNOWN`. `EAGAIN` is retried at most 3 times within 50 ms (a concurrent probe holds a shared lock for microseconds), then `HELD` |
| Never | unlink, truncate, rename, replace, `chmod` or write lock files during acquisition, release or recovery. Lock files persist (zero bytes each); removing them is a manual action while no harness process runs |
| Probe | `open(path, O_RDONLY\|O_NOFOLLOW\|O_NONBLOCK\|O_SHLOCK)`: `ENOENT` or success ⇒ free (closed immediately), `EAGAIN` ⇒ held, anything else ⇒ unknown |
| Check | the root validation still holds, and `fstat(fd)` and `lstat(path)` agree in dev and ino on a regular file with `nlink ≥ 1` |
| Ownership evidence for other processes | **none** (M5): lsof's open-file listing is not ownership evidence |
| Namespace | all processes of the uid that see the same `$HOME` filesystem |

**Documented limitation (macOS):** a same-user process that deletes or replaces a held lock file makes a second owner
possible until the holder's next check, which runs at the next ownership-dependent operation and on the nominal
poll. Detection is not instantaneous and has no guaranteed bound. The harness never does this; other programs and
manual deletions can. The Linux backend has no such window, but there another local user can pre-bind a name
(denial of service, ADR-0006 §3).

### 2.4 Process inspection and signalling (C1, C2)

```ts
interface ProcessInspector {
  table(): Promise<{ ok: true; procs: ProcInfo[] } | { ok: false; reason: string }>;          // pid, ppid, pgid, startToken | null
  matchArgv(tokens: string[]): Promise<{ ok: true; pids: number[] } | { ok: false; reason: string }>;
  cwds(): Promise<{ ok: true; rows: { pid: number; path: string | null; cwdId: string | null }[] } | { ok: false; reason: string }>;
  ownerOfLock(kind: LockKind, key: string): Promise<{ established: true; pid: number } | { established: false; reason: string }>;
  environHas(pid: number, name: string, value: string): Promise<boolean | "unavailable">;
}
```

| | Linux | macOS |
|---|---|---|
| scope | processes whose **effective** uid is ours (owner of `/proc/<pid>`) | processes whose **effective** uid is ours (`lsof -u`, `pgrep -u`) |
| table | `/proc/*/stat`: pgrp, ppid, start time in clock ticks | `lsof -a -d cwd -u <uid> -n -P -F pgRDin` under `LC_ALL=C`; `startToken = null` |
| argv | `/proc/<pid>/cmdline` (exact) | `pgrep -f -u <uid> -- <escaped literal>` per token, intersected; no argv listing is parsed |
| cwd | `readlink` + `stat` of `/proc/<pid>/cwd` | lsof `n` (decoded; undecodable ⇒ unknown) with `D`/`i` |
| completeness | an unreadable in-scope entry ⇒ `ok:false` | every pid of `pgrep -u <uid> .` must appear in the lsof scan. Missing pids are re-checked once; exited ones are ignored. A persistent gap or an lsof error ⇒ `ok:false` |
| lock owner | **established** from `/proc/net/unix` (LISTEN socket inode for the abstract name) plus exactly one in-scope pid with an fd `socket:[inode]`. A connected client has a different socket and is never accepted (negative control in `locks-abstract.mjs`, pending on Fedora) | **never established** (M5) |
| environment | `/proc/<pid>/environ` of in-scope processes | unavailable |

**When the controller may signal a process.** Signals go to process groups (`kill(-pgid, …)`). The group must be
re-verified as non-empty immediately before every signal. A small time-of-check window to the kernel's group reuse
remains on both platforms (ADR-0004 W5); it is documented, not eliminated.

1. **Live children** (both platforms): a worker or command process spawned by the **current** controller instance.
   This covers stop sequences, timeouts and forced stops (ADR-0004 §3.4, ADR-0007 §6). Two states must be
   distinguished (C8):
   - **reaped by the OS:** libuv reaps the child with `waitpid` in its SIGCHLD handling before the `exit` event is
     delivered to JavaScript;
   - **exit observed by JavaScript:** the `ChildProcess` `exit` event has fired.

   A missing `exit` event therefore does **not** prove that the pid is still unreaped and cannot be reused. Parenthood
   alone is not identity. Immediately before every signal to a live child, the controller re-verifies:
   - **Linux:** start ticks and exact argv equal the spawn record;
   - **macOS:** the spawn's unique argv tokens (`--mode-instance <id>` for workers; the recorded argv for command
     processes) match exactly this pid via `pgrep -f`, and its pgid equals its pid.

   It signals only if the `exit` event has not been observed **and** re-verification succeeds. If either fails, or
   the group cannot be verified as non-empty, it does not signal: the worker or command is treated as exited or
   unverified, and reaping and quarantine rules apply. The remaining window between re-verification and the kernel
   delivering the signal is documented, not eliminated (as for every pid-based signal). **M2 acceptance criterion:**
   the live-child signalling and process-group termination semantics are validated natively on both platforms (§5),
   including a child that exited but whose `exit` event is still pending, and a group whose leader exited while
   members remain.
2. **Processes from a previous controller instance** (orphans, ADR-0004 §3.6; spawn-crash discovery, ADR-0005 §4.3):
   - **Linux workers:** pid, start ticks and exact `--mode-instance <id>` in argv (ADR-0004 §3.2). If the record's
     session lock probes *held*, its established owner must also be that pid. A lock held by any other pid, or an
     owner that cannot be established while the lock is held, ⇒ not verified.
   - **Linux command processes:** pid, start ticks, and `PI_ORCH_COMMAND_INSTANCE=<id>` in its environment.
   - **macOS: never.** Start time, argv boundaries, environment and process-specific lock ownership are all
     unavailable, so ownership cannot be established. The orchestrator lists the candidates (pid, pgid, argv match,
     cwd, whether the record's lock probes held) as diagnostics only. Dispatch stays refused, reservations stay
     `reserved` or become `quarantined`, and recovery is manual: the user terminates the processes, then runs
     `/orch recheck` and `/workspace recheck`.
3. Everything else: never.

**Command stages (ADR-0007 §6).** Command processes hold no Pi session lock and carry no `--mode-instance` argument.
- Their identity is the durable `command.intent`/identity record plus `PI_ORCH_COMMAND_INSTANCE` in their environment.
- While the controller that spawned them lives, rule 1 applies.
- After a controller restart:
  - **Linux:** rule 2 applies (start time + environment); a verified residual group may be stopped only by the
    explicit `/session stop --orphan`-style command.
  - **macOS:** the command processes can never be verified.
- In both cases a command stage found `running` after a restart is `interrupted` (ADR-0007 §6). Its worktree
  reservation stays `reserved` until reaping succeeds, otherwise it is `quarantined`, and the run waits for
  `/run resolve`.
- No command supervision mechanism is added in v1.

**Guarantee statement.** On macOS, automatic signalling is limited to re-verified live children of the current
controller instance. **Every orphan needs manual resolution: this is an explicit, accepted v1 limitation (C8).** Process-group termination has the same `setsid` limits on both
platforms (ADR-0004 W5). Setuid or setgid processes under another effective uid are outside the scan on both
platforms, so a privileged process inside a worktree is not detected.

### 2.5 Filesystem identity

- **Runtime identity** of a file or directory is `(st_dev, st_ino)` (BigInt `stat`). It is used for lock keys,
  occupancy (§2.6) and alias detection: two registry records whose paths resolve to the same `(dev, ino)` ⇒
  `PATH_ALIAS_CONFLICT`, refused.
- **Durable records** store `fs.realpathSync.native(p)` and the git facts of §2.7, never `(dev, ino)` (device numbers
  can change across reboots and remounts) and never a spelling supplied by the user.
- **Configuration authorization** (mode-manager containment, prompt files) compares canonical strings. That fails
  closed on aliases that keep distinct strings (firmlinks): a false rejection, never a false acceptance.
- Names that differ only by case or Unicode normalization (workflow ids, stage ids, artifact names, aliases) are
  rejected at validation.

### 2.6 Filesystem-aware workspace occupancy (`cwdHolders`, C4)

Occupancy must never report an empty workspace because of a path spelling. Each in-scope process is classified as
`inside`, `outside` or `unknown`. **Any** `unknown` makes the result `{ ok: false }` (occupancy cannot be
established), which reaping (ADR-0004 W1), pre-spawn checks (ADR-0006 §4.4) and quiescence (ADR-0007 §5.4) treat as
occupied or quarantined. It is never an empty set.

1. `R` = `(dev, ino)` of the worktree root. If it cannot be determined, the result is `ok:false`.
2. Per process, take the cwd path `P` and cwd identity `C` (§2.4). `stat(P)` must equal `C`. A mismatch or error
   (deleted, renamed, another mount namespace, races) ⇒ `unknown`.
3. **Identity walk:** for `P`, `dirname(P)`, …, `/`, `stat` each ancestor. Any ancestor equal to `R` ⇒ `inside`.
   This covers every alias that preserves identity along the walked path: case and normalization spellings, macOS
   firmlinks, Linux bind mounts of the worktree or of an ancestor. An unreadable ancestor ⇒ `unknown`.
4. **Descendant aliases (Linux):** a bind mount of a worktree *descendant* elsewhere is not on the walked path. The
   process's own `/proc/<pid>/mountinfo` lists every mount with device and in-filesystem root. A mount whose device
   equals the worktree's device and whose root lies inside the worktree's in-filesystem path is an alias of a
   descendant, so a cwd under its mount point ⇒ `inside`. Unreadable mountinfo ⇒ `unknown`. macOS has no
   user-creatable identity-preserving bind mounts; firmlinks are covered by step 3.
5. **Identity-changing filesystems:** if the cwd lies on a filesystem type outside the local, identity-preserving
   allowlist (FUSE such as bindfs or macFUSE, NFS, SMB, overlay, 9p, …), an alias of the worktree cannot be ruled out
   ⇒ `unknown`. Mount types come from `/proc/<pid>/mountinfo` on Linux and the `mount` table on macOS (one read per
   scan).
6. Otherwise ⇒ `outside`.

Verified on macOS, both outside and inside the test profile (`occupancy.mjs`):
- `inside`: exact root, descendant, a symlink alias of a descendant, the firmlink spelling of a descendant, and a
  case-variant spelling;
- `outside`: an outside directory, and a string-prefix sibling (`Work-Tree-other`);
- `unknown`: a process with a deleted cwd;
- no spurious `unknown` on an ordinary host (≈340 processes).

The Linux cases (a bind alias of the worktree, a bind alias of a descendant, both with descendant cwds, created
unprivileged in a user+mount namespace) are in the same probe, pending on Fedora.

### 2.7 Reservation identity after a restart (C6)

The durable reservation (ADR-0006 §4.2) refers to a worktree by its canonical path and git facts. No `(dev, ino)` is
persisted, and no new persistent identity subsystem is added. A reservation without a live lock (after a controller
restart or reboot) may return to `free` **automatically** only when all of these hold:

1. **Workspace identity from existing evidence:**
   - the recorded canonical path resolves to a directory;
   - `git rev-parse --path-format=absolute --git-common-dir` there (realpath) equals the recorded repository's
     common dir;
   - the repository's `git worktree list --porcelain` lists that path;
   - the checked-out branch equals the recorded branch (recorded at registration; M2 existing worktrees included);
   - no other registry record resolves to the same `(dev, ino)` now.
2. The worktree and session locks probe *free* (unknown ⇒ held).
3. `cwdHolders` is established and empty (§2.6). Residue of a replaced or deleted directory shows up as `unknown`
   (stale cwd), never as empty.
4. ADR-0004 W1 checks 1–2 (worker gone, group empty) as far as they can be established on the platform. On macOS,
   W1 checks for an orphaned record rely on 2 and 3, because the old process cannot be identified (§2.4).

If any item cannot be established or contradicts the record (path missing, a different repository, not listed as a
worktree, another branch, an alias conflict), the reservation becomes or stays `quarantined: WORKSPACE_IDENTITY_UNKNOWN`.
It is released only explicitly: `/workspace recheck <alias>` re-evaluates, or the user runs
`/workspace release <alias> --confirm` after inspection.

A directory that was replaced by an equivalent worktree (same repository, path and branch) is indistinguishable from
the original with this evidence and is treated as the same workspace. This is acceptable for v1 because the
reservation guards against residue of the previous worker, and such residue is caught by item 3.

### 2.8 Persistence and Docker (P8)

- ADR-0005 §5 is unchanged and portable. On macOS, `fsync` is a full device flush (M7).
- `stateDir` and the macOS lock root must be on a local filesystem. `statfs` allowlists: Linux ext2/3/4 `0xEF53`,
  btrfs `0x9123683E`, xfs `0x58465342`, tmpfs `0x01021994` (tests only); macOS APFS `0x1a`, HFS+ `0x11`. Anything
  else ⇒ `STATE_DIR_UNSUPPORTED` / `LOCK_DIR_UNSAFE`.
- Docker on macOS: **Docker Desktop only** for v1 (ADR-0008 §2.1 amendment). Colima, OrbStack, Rancher Desktop and
  Podman ⇒ `ENGINE_UNSUPPORTED`. Probed in M5.

### 2.9 Test isolation (P3)

The isolation backends are **test infrastructure only**: `tools/probes/lib/env.mjs`, `lib/seatbelt.mjs`,
`lib/seatbelt-launch.mjs`. The packages never use them (static check). They exist to keep compatibility tests offline.
They are **not** a general-purpose sandbox and are not described as a security boundary for workers or users.

- **Linux (unchanged):** `unshare --user --map-root-user --net`, loopback only, `PROBE_SANDBOX_BACKEND=netns`.
- **macOS:** Seatbelt (`PROBE_SANDBOX_BACKEND=seatbelt`).
  - Profile: `(allow default)`, `(deny network*)`, loopback bind and accept, and outbound TCP only to the mock
    sockets. Also `(deny job-creation)`, `(deny lsopen)`, `(deny appleevent-send)`, and `(deny mach-lookup)` except an
    allowlist (opendirectoryd, notification center, logging, configd, sysmond). Adding a name requires review. The
    profile hash is recorded in every result file.
  - The launcher binds the mock sockets itself and passes them in as file descriptors, so no allowlisted port is ever
    unbound while the suite runs.
  - Preflight inside the profile, every run: TEST-NET-1 and a non-allowlisted loopback service ⇒ `EPERM`; the mock
    port is reachable; a unix-socket connect ⇒ `EPERM`; LaunchServices and launchd cannot start a process. Any failure
    ⇒ exit 2.
- **C2** (external connect) must fail with the enforcing backend's error (`ENETUNREACH` / `EPERM`) and be logged.
- **No downgrade.** A missing backend or a failed preflight ⇒ the suite refuses to run (exit 2). Egress logging is a
  detector only.
- **`sandbox-exec` deprecation.** It is deprecated by Apple but ships and works on macOS 26.2. If it is removed or
  broken, the macOS suites refuse to run and no new macOS evidence can be produced until a replacement is approved
  by ADR amendment. Candidates: a network-less macOS VM on Apple hardware, or a NetworkExtension/Endpoint Security
  filter (privileged, so it needs explicit approval). Existing evidence stays tied to its recorded revisions.
- **Residual limitations (stated precisely):**

| Gap | macOS | Linux | Effect |
|---|---|---|---|
| G1 indirect egress via host services | LaunchServices: reproduced, closed. launchd: refuses sandboxed callers; rule kept. Apple Events: not reproduced (consent prompts); closed by rule. Unix sockets: denied. Mach services: allowlisted (the pasteboard is unreachable, as verified). **Residual:** IPC that does not go through mach-lookup (some system tools still reach their services) is not enumerated | **Open until verified on Fedora:** a network namespace does not hide filesystem unix sockets, so the user D-Bus bus could start a host-network transient unit (`systemd-run --user`). `isolation-gaps-linux.mjs` reproduces it and tests a private mount namespace that hides `$XDG_RUNTIME_DIR` and `/run/dbus`. If the closure fails, the residual is documented here before Linux release acceptance | Direct network access by the code under test is kernel-denied, with positive controls. Indirect access is denied for the listed routes only. The code under test (Pi, mode manager, probe extensions, mock-scripted tools) uses none of the residual routes, but the tests do not prove the absence of every route |
| G2 shared loopback | reproduced (port race); closed by socket hand-over. Residual: during the final milliseconds after a mock closes its socket, the port is free while the sandboxed process exits | n/a (private loopback) | none known |
| G3 the test sandbox is not a worker sandbox | — | — | workers and users run without an OS sandbox in v1 (ADR-0010) |

### 2.10 Evidence, CI and release (P5, P7)

- Every result file records `environment`: git revision, dirty flag, dirty-file count and diff hash, OS name, version
  and build, kernel, architecture, Node, Pi and host versions, sandbox backend, profile hash and preflight. Results
  live in `tools/probes/results/<platform>/` (`--json auto`). The historical Linux files directly under `results/`
  are never overwritten.
- Routine CI:
  - `ubuntu-24.04` runners; the CI-only sysctl `kernel.apparmor_restrict_unprivileged_userns=0` is allowed only on
    disposable runners, and the netns preflight and C2 must still prove enforced isolation;
  - `macos-15` (arm64) runners under Seatbelt.
- Release acceptance and "verified on both platforms" for a revision require:
  - the full native suites on **Fedora** and on **macOS** for that revision: unit, M0, M1, feasibility including
    `locks-abstract`, `occupancy`, `isolation-gaps-linux`;
  - both runs recorded;
  - M5 Docker on macOS (Docker Desktop) as a local gate.

## 3. Consequences

- Two small OS-specific modules (locks, processes); everything else is shared.
- macOS orphans and post-restart command residue always need manual recovery (explicit v1 limitation). Automatic
  signalling there is limited to re-verified live children of the current controller.
- Workspace occupancy is decided by directory identity. When it cannot be established, the workspace is quarantined
  rather than reported empty.
- A macOS lock-file deletion or replacement window exists. It is detected at the next check (pre-operation checks
  plus a nominal 10 s poll), not instantaneously.
- Pi version support is per platform. Pi 1.9.1 on macOS is unverified and gated.

## 4. Decisions

- **P1–P8** (2026-12-14): Linux and macOS first-class; macOS lock root; keep and harden Seatbelt; keep the harness
  changes; Fedora rerun mandatory; mode-manager `realpathSync.native`; Ubuntu CI with Fedora release acceptance;
  Docker Desktop only on macOS.
- **Accepted design changes** (2026-12-14): macOS process inspection with lsof and pgrep; `(dev, ino)` lock keys on
  both platforms; effective-uid scan scope; hardened Seatbelt profile with the Mach lookup allowlist.
- **Clarifications** (2026-12-14):
  - **C1** process-specific lock ownership: none on macOS (negative control), so no automatic signalling of
    non-children there; Linux via the socket inode;
  - **C2** command-stage recovery (§2.4);
  - **C3** per-platform Pi support and gate (§2.1);
  - **C4** filesystem-aware occupancy (§2.6);
  - **C5** asynchronous `LockBackend` (§2.3);
  - **C6** reservation identity after restart (§2.7);
  - **C7** nominal polling interval plus synchronous pre-operation checks (§2.3).
- **Final approval** (2026-12-14):
  - **C8:** manual orphan recovery on macOS is accepted as an explicit v1 limitation; no additional supervision
    mechanism and no native dependency.
  - M2 acceptance criterion: an unobserved `exit` event is not proof that the pid is unreaped. Live-child signalling
    and process-group termination are validated in M2, and refusal or quarantine is kept whenever identity cannot be
    established (§2.4 rule 1, §5).

## 5. Verification

- **Locks**, both backends:
  - exclusivity across processes and within a process; tri-state probe; SIGKILL release; no inheritance (K4); a
    30-way race; equivalent-path exclusivity; loss detection; `acquire` resolves only after ownership is confirmed.
  - macOS also: root validation, unlink/replace detection, no truncation, probe-interference retry, and the
    lsof-ownership negative control.
  - Linux also: the lock-owner negative control (a connected client is never the owner).
- **Live-child signalling (M2, C8)**, natively on both platforms:
  - a child that exits while its `exit` event is still pending (event loop held busy) is not signalled unless
    re-verification succeeds, and a pid reused in that window (simulated by a decoy with the same pid in tests that
    stub the inspector) is never signalled;
  - stop, timeout and forced-stop sequences reach every group member that has not escaped the group;
  - a group whose leader exited while members remain is signalled only after verifying it is non-empty;
  - refusal or quarantine on every unverifiable step.
- **Processes**, inside the test sandbox on both platforms:
  - identity rules, decoy rejection, group membership, the cwd scan with escaped `setsid` residue, group kill, and an
    incomplete scan ⇒ quarantine;
  - macOS: no non-child is ever signalled.
- **Occupancy:** the §2.6 cases, including firmlinks (macOS), bind aliases of the worktree and of a descendant
  (Linux), descendant cwds, and a deleted cwd ⇒ unknown.
- **Reservations after restart:** each item of §2.7 failing individually ⇒ `WORKSPACE_IDENTITY_UNKNOWN`, no
  automatic release.
- **Filesystem identity:** case spellings, a case-sensitive volume, symlink aliases, NFC/NFD.
- **Pi versions:** the gate matches §2.1 for every platform/version cell.
- **Isolation:** the preflight, `isolation-gaps.mjs` (macOS) and `isolation-gaps-linux.mjs` (Fedora).
- **Static checks:** no `process.platform` outside the allowed files; no `sandbox-exec` in the packages.
