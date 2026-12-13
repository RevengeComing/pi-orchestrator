# Milestone 0 probes

Evidence for `docs/COMPATIBILITY.md` and ADR-0002 §7. Nothing here is product code.

**Permanent compatibility regression suite** (approved with Milestone 0). Run it before declaring support for any
new Pi version, and update `docs/COMPATIBILITY.md` with the results. Changes to this harness require explicit
approval, like product code.

```bash
npm run check-host-pins        # host devDependency pins == versions shipped by the installed Pi
npm run probes                 # M0 matrix with the prototype gate, writes tools/probes/results/m0-results.json
npm run test:integration       # M1: same matrix + M1 cells against the REAL pi-mode-manager (m1-results.json)
node tools/probes/run-m0.mjs --only D11,D11c   # subset
PROBE_VERBOSE=1 node tools/probes/run-m0.mjs   # print evidence per probe
node tools/probes/tui-probe.mjs                # interactive TUI cell alone
node tools/probes/smoke.mjs                    # harness smoke test
```

The Pi release under test is selected explicitly: `$PI_PROBE_RELEASE`, else the version pinned in the repository
`package.json` (`@earendil-works/pi-coding-agent`). The harness runs that release's binary directly and never
follows `pi update`.

Requirements: Linux with unprivileged user namespaces (`unshare --user --map-root-user --net`), `ip`, util-linux
`script`, a managed Pi install (`~/.pi/agent/install/current-version`). Probes refuse to run without network
isolation.

| File | Purpose |
|---|---|
| `lib/env.mjs` | namespace re-exec, Pi release resolution, temporary `--agent-dir` with providers pointed at the mock |
| `lib/netlog.cjs` | egress logger preloaded into every Node process |
| `lib/mock-llm.mjs` | mock LLM: per-request and per-WebSocket-frame counters, deny markers, scripted responses |
| `lib/rpc.mjs` | minimal RPC client (LF framing) |
| `lib/harness.mjs` | `withPi`, `prompt`, `settled`, `command` |
| `ext/probe-gate.ts` | prototype of ADR-0002 layers L1–L4, L6 plus triggers for every request path |
| `run-m0.mjs` | probes and deny matrix |
| `tui-probe.mjs` | D22: interactive TUI through a pseudo-terminal |
| `ext/trigger.ts` | M1: triggers request paths, injects external drift, posts deny markers from the real mode manager's state events; **no gate logic** |
| `run-m1.mjs` | M1: the 23 deny cells against the real mode manager, DeepSeek, TRANSITIONING (T1–T7, failure, rejection), thinking drift, Codex SSE, and integration criteria I1–I10 |
| `tui-mm.mjs` | R22: interactive TUI cell against the real mode manager |

Verdicts: `PASS`/`FAIL`; `VACUOUS` = the path was not exercised (never counts as PASS); `OPEN` = expected gap
outside the guarantee; `CONFIRMED`/`PREVENTED`/`INFO` = behaviour findings.
