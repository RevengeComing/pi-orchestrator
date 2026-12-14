# Milestone 0 probes

Evidence for `docs/COMPATIBILITY.md` and ADR-0002 §7. Nothing here is product code.

**Permanent compatibility regression suite** (approved with Milestone 0). Run it before declaring support for any
new Pi version, and update `docs/COMPATIBILITY.md` with the results. Changes to this harness require explicit
approval, like product code.

```bash
npm run check-host-pins        # host devDependency pins == versions shipped by the installed Pi
npm run probes                 # M0 matrix with the prototype gate, writes tools/probes/results/<platform>/m0-results.json
npm run test:integration       # M1: same matrix + M1 cells against the REAL pi-mode-manager (results/<platform>/m1-results.json)
node tools/probes/run-m0.mjs --only D11,D11c   # subset
PROBE_VERBOSE=1 node tools/probes/run-m0.mjs   # print evidence per probe
node tools/probes/tui-probe.mjs                # interactive TUI cell alone
node tools/probes/smoke.mjs                    # harness smoke test
```

The Pi release under test is selected explicitly: `$PI_PROBE_RELEASE`, else the version pinned in the repository
`package.json` (`@earendil-works/pi-coding-agent`). The harness runs that release's binary directly and never
follows `pi update`.

Requirements (probes refuse to run without enforced network isolation; there is no fallback to egress logging;
ADR-0011 §2.8):

- **Linux** (`PROBE_SANDBOX_BACKEND=netns`): unprivileged user namespaces (`unshare --user --map-root-user --net`),
  `ip`, util-linux `script`. On Ubuntu CI runners the AppArmor userns restriction may be lifted **only on disposable
  runners**.
- **macOS** (`PROBE_SANDBOX_BACKEND=seatbelt`): `/usr/bin/sandbox-exec`. `lib/seatbelt-launch.mjs` binds the mock
  sockets itself and passes them in as fds (`PROBE_MOCK_FDS`), writes the hardened profile of `lib/seatbelt.mjs`
  (all network denied except loopback TCP to those sockets; LaunchServices, launchd job creation and Apple Events
  denied) and runs a preflight inside it: TEST-NET and a non-allowlisted loopback service ⇒ `EPERM`, the mock port
  reachable, unix sockets ⇒ `EPERM`, `open`/`launchctl` cannot start anything. Any failure ⇒ exit 2. TUI cells use
  BSD `script` through `lib/pty.mjs`. No privileges or firewall changes. `sandbox-exec` is deprecated by Apple; if
  it disappears, the macOS suites refuse to run (ADR-0011 §2.8).
- Both: a managed Pi install (`~/.pi/agent/install/current-version`).

Positive control C2 must fail with the backend's enforcing error (`ENETUNREACH` / `EPERM`) and be logged.

Results: `--json auto` writes `results/<linux|darwin>/{m0,m1,feasibility}-results.json` with the run environment
(git revision and dirty-tree hash, OS, architecture, Node, Pi, sandbox backend and preflight). The files directly in
`results/` are the historical Linux evidence (COMPATIBILITY.md §8.1) and are not overwritten. Cross-platform
feasibility probes: `npm run probes:feasibility` (see `docs/CROSS_PLATFORM_FEASIBILITY.md`).

| File | Purpose |
|---|---|
| `lib/env.mjs` | namespace re-exec, Pi release resolution, temporary `--agent-dir` with providers pointed at the mock |
| `lib/netlog.cjs` | egress logger preloaded into every Node process |
| `lib/mock-llm.mjs` | mock LLM: per-request and per-WebSocket-frame counters, deny markers, scripted responses |
| `lib/rpc.mjs` | minimal RPC client (LF framing) |
| `lib/harness.mjs` | `withPi`, `prompt`, `settled`, `command` |
| `lib/pty.mjs` | pseudo-terminal adapter for the TUI cells (util-linux `script` / BSD `script`) |
| `lib/seatbelt.mjs`, `lib/seatbelt-launch.mjs` | macOS isolation backend: profile, socket hand-over, preflight |
| `feasibility/` | cross-platform feasibility probes (locks, processes, filesystem, isolation gaps, PTY) |
| `ext/probe-gate.ts` | prototype of ADR-0002 layers L1–L4, L6 plus triggers for every request path |
| `run-m0.mjs` | probes and deny matrix |
| `tui-probe.mjs` | D22: interactive TUI through a pseudo-terminal |
| `ext/trigger.ts` | M1: triggers request paths, injects external drift, posts deny markers from the real mode manager's state events; **no gate logic** |
| `run-m1.mjs` | M1: the 23 deny cells against the real mode manager, DeepSeek, TRANSITIONING (T1–T7, failure, rejection), thinking drift, Codex SSE, and integration criteria I1–I10 |
| `tui-mm.mjs` | R22: interactive TUI cell against the real mode manager |

Verdicts: `PASS`/`FAIL`; `VACUOUS` = the path was not exercised (never counts as PASS); `OPEN` = expected gap
outside the guarantee; `CONFIRMED`/`PREVENTED`/`INFO` = behaviour findings.
