# Cross-platform design report: Linux and macOS (pre-M2)

- Status: **design accepted, phase closed** (2026-12-14, ADR-0011 final, including clarifications C1–C8). The feasibility phase
  closes with this report. "Verified on both platforms" for the current revision still requires the native Fedora run
  (§7). The normative design is **ADR-0011** together with the dated amendments to
  ADR-0001, 0002, 0004, 0005, 0006, 0007, 0008, 0010 and `IMPLEMENTATION_SPEC.md`. This report holds the evidence and
  the remaining platform-specific limitations. M2 product implementation does not start before explicit approval.
- Date: 2026-12-14 (first feasibility report 2026-12-13, superseded by this revision)
- Decisions applied: P1–P8 (ADR-0011 §4)
- Native macOS host: macOS 26.2 (25C56), arm64, APFS (case-insensitive), Node 24.12.0, Pi 1.10.0, git 2.50.1,
  `sandbox-exec`, lsof 4.91, BSD `script`. All probes ran with fake credentials, mock providers and temporary
  directories. There were no privileges and no firewall changes. Nothing persistent was left in launchd or
  LaunchServices (transient jobs were booted out and the temporary app bundles unregistered).

## 1. Result

| Area | Outcome |
|---|---|
| Architecture | Unchanged: two packages, same milestones. OS-specific code only in `packages/orchestrator/src/platform/` (locks, processes); everything else shared |
| Locks | Linux: abstract sockets (unchanged semantics). macOS: non-blocking `open(O_EXLOCK)` lock files under `~/Library/Application Support/pi-orchestrator/locks/v1/`, with root validation, a descriptor/path identity check and a documented deletion/replacement window. Worktree and control keys from `(dev, ino)` on both |
| Processes | Linux `/proc`. macOS `lsof` + `pgrep`: no start time, no environment, and **no process-specific lock ownership** (lsof negative control). On macOS only re-verified live children of the current controller are ever signalled; orphans and post-restart command residue need manual recovery (accepted v1 limitation) |
| Occupancy | Filesystem-aware `cwdHolders`: directory-identity walk, Linux descendant bind-alias detection via per-process mountinfo, identity-changing filesystems ⇒ unknown, deleted cwd ⇒ unknown; never "empty" on uncertainty |
| Reservations after restart | automatic release only with git/path workspace evidence, free locks and an established empty occupancy; otherwise `WORKSPACE_IDENTITY_UNKNOWN` and explicit recovery |
| Pi versions | per platform: Linux 1.9.1 and 1.10.0; macOS 1.10.0 (1.9.1 unverified, gated) |
| Paths | `realpathSync.native` for canonical strings; `(dev, ino)` for identity; firmlink spellings fail closed |
| Persistence | Shared; macOS `fsync` = `F_FULLFSYNC` |
| Test isolation | Linux netns (unchanged; D-Bus analogue of G1 pending on Fedora). macOS Seatbelt with socket hand-over, LaunchServices/launchd/Apple Events denied, mach-lookup allowlist, and a preflight; refuses to run otherwise. C2 is backend-specific |
| Mode manager | Containment uses `realpathSync.native` (7 new regression tests; 3 of them failed before the change) |
| Evidence | macOS: M0, M1 and feasibility suites pass natively, with the environment recorded. Linux: historical evidence reconciled; **native Fedora rerun of the current revision is mandatory and pending** |

## 2. Step 1: M1 natively on macOS

`npm ci --include=dev`, `npm run check-host-pins` (ok), `npm run typecheck` (clean), `npx vitest run`:
**311 passed, 1 skipped (12 files)**. The skipped test checks containment on a case-sensitive volume and runs on Linux. The case-sensitive
APFS case is covered natively by `locks-darwin-identity.mjs` with a disk image.

## 3. Native macOS compatibility evidence (final run)

All runs of this section used the hardened Seatbelt profile with the mach-lookup allowlist
(`sandboxProfile: "hardened+mach-allowlist"`), on git revision `5303e2c` plus the uncommitted changes of this
work (`gitDirty: true`, 51 changed or new files, the same diff hash `68186f4e424d…` in all three files: one consistent
tree, 2026-12-14T00:17–00:22Z). Seatbelt profile hash `06abaac53b46…` (without the per-run port lines). Only this report and
`docs/COMPATIBILITY.md` §8.2 were edited afterwards, to fill in these numbers.

| Suite | Result | File |
|---|---|---|
| M0 | 43 PASS, D8/D8e VACUOUS, D15 OPEN, 6 INFO, 2 CONFIRMED, 2 PREVENTED; C2 = `EPERM` (backend `seatbelt`) | `tools/probes/results/darwin/m0-results.json` |
| M1 | 69 PASS, R15 OPEN (expected); R22/R23 through the PTY adapter | `tools/probes/results/darwin/m1-results.json` |
| Feasibility | 107 PASS, 0 FAIL, 45 INFO across 14 probe runs (incl. `procs-in-seatbelt`, `occupancy`, `occupancy-in-seatbelt`; `locks-abstract` and `isolation-gaps-linux` report "linux only") | `tools/probes/results/darwin/feasibility-results.json` |

Compared with the historical Fedora files: identical verdicts for all 56 M0 probes and for the 56 M1 cells present
there. The 14 newer M1 cells have no Linux artifact (COMPATIBILITY.md §8.1).

## 4. Findings

### 4.1 Locks (`locks-flock`, `locks-darwin-identity`, `locks-sockets`, `locks-abstract`)

- `O_EXLOCK`: exclusive across processes and within the holding process; released on SIGKILL; not inherited by an
  ordinary or a `setsid` child; 30 simultaneous racers give exactly one winner; 0.016 ms per acquire/release.
- Lock-root validation rejects wrong modes, symlinked roots and non-local filesystem types (devfs as the negative
  case).
- **Equivalent paths:** exact, case-variant, symlink-alias and **firmlink** (`/System/Volumes/Data/…`) spellings of
  one worktree give the same `(dev, ino)` key, and acquisition through any of them is mutually exclusive.
  `realpath.native` yields **two distinct strings** (firmlink kept), which proves that canonical strings alone are
  not identity. NFC/NFD spellings give the same key.
- **Case-sensitive APFS** (sparse image, attached and detached by the probe): `Repo` and `repo` are distinct
  directories with distinct keys, there is no case folding, and `realpath.native` keeps both spellings.
- **Descriptor/path identity:** after a same-user `unlink`, a second process acquires a new inode (the hazard). The
  holder's next check reports `replaced`, and so does a rename-over. Acquisition never writes or truncates (size 0).
- **Lock-ownership evidence (negative control):** one process holds `O_EXLOCK`, a second opens the same file `O_RDWR`
  without locking. lsof lists both identically (access `u`, lock field blank), because it does not report `flock`
  ownership on macOS. Open-file evidence is therefore **not** ownership evidence: neither process is accepted, and
  automatic signalling of non-children is prohibited on macOS. Linux has the counterpart (LISTEN socket inode ↔ fd,
  connected client rejected) in `locks-abstract.mjs`, pending on Fedora.
- **Probe interference:** under a tight probe loop, a single acquisition attempt failed 1/300 times with `EAGAIN`;
  with the bounded retry (3 × ≤15 ms) it failed 0/300.
- Rejected alternatives: abstract sockets (`EINVAL` on macOS), filesystem sockets (stale `EADDRINUSE` after SIGKILL,
  so takeover would need probe+unlink), loopback TCP (wildcard co-binding possible), native bindings, helper binaries
  and PID files.
- `locks-abstract.mjs` runs the same checklist (including K4) for the Linux backend. **Pending on Fedora.**

### 4.2 Processes (`procs`, also run inside the Seatbelt profile)

- `/bin/ps` is setuid root, and Seatbelt forbids executing setuid binaries (`forbidden-exec-sugid`). The macOS
  inspector therefore uses lsof (pid, pgid, ppid, uid, cwd) and pgrep (pid list and argv matcher), so the integration
  tests exercise exactly the production path. Cost: ≈65 ms for ≈445 processes.
- Discovery: `pgrep -f` for `--mode rpc` ∩ `--mode-instance <id>` finds exactly the worker. A **decoy** whose argv
  contains both tokens is rejected because it is not a group leader. A decoy that is also a group leader would produce
  two candidates, which counts as not verified.
- No argv listing is parsed (argv can contain newlines), and no start time is available.
- Group membership via lsof pgid; `kill(-pgid)` empties the group; an escaped `setsid` child survives (as ADR-0004 W5
  predicts) and the cwd scan reports it until it exits.
- lsof escapes non-ASCII paths under `LC_ALL=C` (`\xc3\x9c`); the decoder handles all escape forms, and anything
  undecodable counts as inside.
- Scope and coverage: processes whose **effective** uid is ours (`pgrep -u`, `lsof -u`). A first version used the
  real uid (`pgrep -U`). It found two persistent gaps: Terminal's setuid `login` processes (euid root), which lsof
  cannot inspect. With the effective-uid scope, every in-scope pid appears in the scan (missing pids are re-checked
  once; exited ones are ignored), and a persistent gap means quarantine. Setuid processes under another effective
  uid are outside the scan on both platforms (limitation L12).
- Inside the hardened profile, `pgrep -f` needs the `com.apple.sysmond` Mach service, which the allowlist therefore
  contains. The probe passes both outside and inside the profile (`procs`, `procs-in-seatbelt`).

### 4.3a Workspace occupancy (`occupancy`, also inside the test profile)

Prototype of ADR-0011 §2.6. On macOS, outside and inside the hardened profile:
- `inside`: exact root, descendant, symlink alias of a descendant, firmlink spelling of a descendant, case-variant
  spelling;
- `outside`: an outside directory, and a string-prefix sibling;
- `unknown`: a deleted cwd, which makes the whole scan `ok:false`;
- no spurious unknowns among ≈340 processes. The `stat` of every lsof-reported cwd matched lsof's own device and
  inode.

lsof reports canonical kernel paths, so on this host string containment would not have missed the firmlink case.
The identity rule removes the dependency on that behaviour, and covers Linux bind aliases where path strings
differ. The Linux bind-alias cases (aliases of the worktree and of a descendant, created unprivileged in a user+mount
namespace) are in the same probe, pending on Fedora.

### 4.3 Filesystem and persistence (`fs`)

The atomic snapshot sequence works and directory `fsync` works. `fsync` costs ≈2.9 ms (`F_FULLFSYNC`).
Permissions are honoured, `link()` refuses to overwrite, symlink loops give `ELOOP`. APFS is case- and
normalization-insensitive. JS `realpathSync` keeps the caller's spelling while `realpathSync.native` returns the
stored one. `os.tmpdir()` is a non-canonical `/var` path.

### 4.4 Test isolation (`isolation-macos`, `isolation-gaps`, `pi-seatbelt-smoke`)

| Check | Base profile `(allow default)` + network rules | Hardened profile (in use) |
|---|---|---|
| TEST-NET-1, `1.1.1.1` (C2), other loopback ports, `::1`, UDP | `EPERM` | `EPERM` |
| DNS | `ENOTFOUND` | `ENOTFOUND` |
| filesystem unix socket to a host service | `EPERM` | `EPERM` |
| **LaunchServices** (`open <app bundle>` that connects to a host trap) | **reached the trap** (gap reproduced; positive control without the sandbox also reaches it) | denied (`-54`), trap not reached |
| **launchd** (`launchctl bootstrap` + `kickstart` of a job that connects to the trap) | refused by launchd for a sandboxed caller ("Bootstrap failed: 5"); the control without the sandbox reaches the trap | refused; `(deny job-creation)` kept as defence in depth |
| Apple Events | not reproduced (it would raise consent prompts) | `(deny appleevent-send)` |
| non-allowlisted Mach service (pasteboard) | reachable | unreachable (mach-lookup allowlist) |
| **port race:** host process squats a reserved-then-released mock port | **reachable from inside** (gap reproduced) | closed: the launcher holds the sockets and hands them over as fds; a host bind on the port gets `EADDRINUSE` |
| Pi 1.10.0 RPC + mock, git, bash, PTY, lsof/pgrep | work | work. Denied without effect during the suites: `com.apple.SystemConfiguration.DNSConfiguration`, `com.apple.coreservices.launchservicesd` |
| residual | — | IPC that bypasses mach-lookup: some tools (e.g. `defaults`, `mdfind`) still work under the allowlist, either through file fallbacks or other mechanisms. Not enumerated; the code under test does not use them |

### 4.5 TUI (`pty`)

BSD `script` rejects socket and FIFO stdin (`EOPNOTSUPP`), so stdin is relayed through `cat -u |` (an anonymous
pipe). TTY 120×40, keys, raw Ctrl-C, unbuffered output and exit status are all verified. R22/R23 pass.

## 5. Remaining platform-specific limitations (to be documented in the READMEs)

| # | Platform | Limitation | Consequence |
|---|---|---|---|
| L1 | macOS | A same-user deletion or replacement of a held lock file allows a second owner until the holder's next check (at the next ownership-dependent operation, or on the nominal 10 s poll; no guaranteed bound) | lock loss ⇒ controller read-only, worker or passive aborted and quarantined; reservations unaffected. The harness never deletes lock files |
| L2 | macOS | Lock files are never cleaned up automatically (one zero-byte file per session, worktree and stateDir) | manual removal while no harness process runs |
| L3 | macOS | No process start time, argv boundaries, environment, or process-specific lock ownership | only re-verified live children of the current controller are signalled (an unobserved `exit` event is not proof against pid reuse; validated in M2) |
| L4 | macOS | Orphaned workers and command processes from a previous controller instance cannot be verified (**accepted v1 limitation**) | never signalled; dispatch blocked and workspace quarantined until the user resolves them (`/orch recheck`, `/workspace recheck`) |
| L5 | macOS | lsof-based scans are slower (≈50–70 ms) and depend on lsof output completeness | incomplete ⇒ quarantine / not quiescent |
| L6 | macOS | Firmlink spellings keep distinct canonical strings | containment fails closed; identity uses `(dev, ino)` |
| L7 | macOS (tests) | `sandbox-exec` is deprecated; residual IPC through mechanisms other than mach-lookup is not enumerated | suites refuse to run if it disappears; guarantee stated as "direct network denied; listed indirect routes denied" |
| L8 | Linux (tests) | netns does not hide filesystem unix sockets (D-Bus `systemd-run --user`) | `isolation-gaps-linux.mjs` must reproduce and close it on Fedora (candidate: private mount namespace hiding `$XDG_RUNTIME_DIR` and `/run/dbus`) |
| L9 | Linux | Abstract names can be pre-bound by another local user (DoS); per network namespace | unchanged (ADR-0006 §3) |
| L10 | both | Process-group termination does not reach `setsid` descendants or Docker containers | unchanged (ADR-0004 W5) |
| L13 | both | A worktree directory replaced by an equivalent worktree (same repository, path and branch) is indistinguishable after a restart | treated as the same workspace; residue of the old directory shows as unknown occupancy ⇒ quarantine |
| L14 | macOS | Pi 1.9.1 has no native macOS evidence | refused (`PI_UNSUPPORTED`) unless explicitly opted in as unverified |
| L12 | both | Setuid/setgid processes under another effective uid are not inspectable | outside the process scan; a privileged process inside a worktree is not detected |
| L11 | macOS (M5) | Docker Desktop: file sharing, ownership mapping and published ports differ from Docker Engine | probed in M5; other engines `ENGINE_UNSUPPORTED` |

## 6. Changes made in this step

- New: `docs/adr/0011-supported-platforms-and-platform-abstraction.md`. Dated amendments in ADR-0001, 0002, 0004,
  0005, 0006, 0007, 0008, 0010, `IMPLEMENTATION_SPEC.md` (header, §1.3, §2, §4, §6.1, §6.4, §6.5, §7.6, M2 item 11,
  M5, §16, §18, §19 rule 11) and `docs/COMPATIBILITY.md` §8 (per-platform status and reconciliation).
- Mode manager: `packages/mode-manager/src/compat.ts` gates Pi versions per platform
  (`SUPPORTED_PI_VERSIONS_BY_PLATFORM`; tests for every cell, including 1.9.1 on macOS ⇒ `PI_UNSUPPORTED`);
  READMEs updated.
- Mode manager: `packages/mode-manager/src/config.ts` uses `realpathSync.native` (2 call sites).
  `test/project-canonical-native.test.ts` (new) covers case spellings, a case-sensitive volume (Linux), NFD,
  symlink aliases, an outside target and a firmlink alias (fail closed). `test/project-canonical.test.ts` now
  injects failures into the native entry point.
- Probe harness:
  - `lib/env.mjs` adds the Seatbelt dispatch, the `netns` backend id, `C2_EXPECTED_ERROR`, sub-probe fd hand-over
    and `runEnvironment()`. `lib/seatbelt.mjs` and `lib/seatbelt-launch.mjs` are new.
  - `lib/mock-llm.mjs` adopts inherited sockets (Linux unchanged).
  - `lib/pty.mjs` is new, and `tui-*.mjs` use it.
  - `run-m0/m1.mjs`: stricter C2; `environment` in results; `--json auto` writes `results/<platform>/` so the
    historical Linux files are never overwritten; sub-probes receive mock sockets.
  - `package.json` scripts use `--json auto`, plus a new `probes:feasibility` script.
  - `feasibility/` is new (including `occupancy.mjs`, `isolation-gaps-linux.mjs`, and lock-ownership negative
    controls); `README.md` updated.

## 7. Closing the feasibility phase

All clarifications of the 2026-12-14 review are resolved in ADR-0011 (C1–C8) and verified natively on macOS where the
platform allows (§3, §4). The following must still happen. **None of it can be done on this macOS host:**

1. **Native Fedora verification of the current revision** (mandatory before "verified on both platforms"; owner: the
   user on Fedora). Commit the working tree first so the recorded revision is exact, then:
   ```bash
   npm ci && npm run typecheck && npx vitest run && npm run check-host-pins
   npm run probes && npm run test:integration   # → tools/probes/results/linux/
   npm run probes:feasibility                    # locks-abstract (incl. owner negative control), procs (/proc),
                                                 # occupancy (bind aliases), isolation-gaps-linux (D-Bus route)
   ```
   If `isolation-gaps-linux` shows that the mount-namespace closure does not hold, the Linux residual must be
   recorded in ADR-0011 §2.9 before Linux release acceptance.
2. M2 starts after that, on the accepted design. Each M2 item in spec §15 has to pass natively on both platforms.
