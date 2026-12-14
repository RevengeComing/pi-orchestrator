# Pi Engineering Harness

Deterministic engineering workflows for [Pi](https://docs.pi.dev): exact, verified model/tool configuration per
"mode", and (in progress) a control Pi that orchestrates several Pi workers across Git worktrees, without any LLM
in the control path.

> **Status:** Milestone 1 (`pi-mode-manager`) is implemented and awaiting review. The orchestrator
> (`packages/orchestrator`, Milestones 2–7) is specified but not yet implemented. See
> [`docs/IMPLEMENTATION_SPEC.md` §15](docs/IMPLEMENTATION_SPEC.md).

## Packages

| Package | Status | What it does |
|---|---|---|
| [`pi-mode-manager`](packages/mode-manager/README.md) | M1 implemented | Configuration-defined modes (`plan`, `build`, `test`, `review`, …). Each mode pins an exact provider, model, thinking level, tool allowlist and instructions. Switching applies **and verifies** all of them; anything that cannot be applied exactly is refused, never substituted. Works standalone. |
| `pi-orchestrator` | planned (M2+) | Runs in a dedicated control Pi; spawns Pi RPC workers (one per worktree), dispatches tasks with mode switches, manages worktrees and Docker Compose environments, runs explicit workflows with evidence-based completion. |

The two packages are installed independently and share no code: they talk through a versioned wire protocol
(CLI flags, `/mode` commands, custom session entries). See [ADR-0001](docs/adr/0001-two-packages-no-shared-package.md)
and [ADR-0003](docs/adr/0003-extension-integration-contract.md).

## Requirements

- Pi (managed install), per platform: **Linux 1.9.1 or 1.10.0**, **macOS 1.10.0** (1.9.1 on macOS is unverified).
  Other combinations are refused with `PI_UNSUPPORTED`.
  **Do not run `pi update` until a release of this harness lists the new Pi version.**
- Node 22 (Linux evidence) or the Node your Pi runs on (macOS evidence: Node 24.12).
- Platforms: **Linux and macOS** ([ADR-0011](docs/adr/0011-supported-platforms-and-platform-abstraction.md)); Windows
  is out of scope. Evidence per platform is in [`docs/COMPATIBILITY.md`](docs/COMPATIBILITY.md) §8. The compatibility
  probes refuse to run without enforced test isolation (Linux user+network namespaces, macOS `sandbox-exec`).

## Quick start (mode manager)

```bash
git clone git@github.com:RevengeComing/pi-orchestrator.git
cd pi-orchestrator
npm install

# Try it for one session, using the repository's project config
npm run pi:modes

# Or install it for all sessions
pi install ./packages/mode-manager
cp examples/mode-manager.json ~/.pi/agent/mode-manager.json
mkdir -p ~/.pi/agent/prompts && cp examples/prompts/*.md ~/.pi/agent/prompts/
```

Then in Pi: `/mode` (or `Alt+M`) to pick a mode, `Alt+N` to cycle, `/mode status` to see the state, expected vs.
actual configuration and the guarantee class.

Configuration lookup, project-config trust rules, all commands and flags:
**[packages/mode-manager/README.md](packages/mode-manager/README.md)**.

## What is guaranteed

Terms as defined in [ADR-0010 §4](docs/adr/0010-worker-trust-and-tool-policy-boundaries.md).

| Level | Item |
|---|---|
| **Enforced** | Exact provider/model/thinking/tool application with read-back verification; no fallback model, no clamped thinking level. Model requests denied while initializing, switching or blocked, on the 23 request paths proven in [`docs/COMPATIBILITY.md`](docs/COMPATIBILITY.md) (Linux: Pi 1.9.1 and 1.10.0; macOS: Pi 1.10.0). |
| **Enforced** | Tool allowlist: active tools, prompt tool list, and a `tool_call` gate that also covers nested calls. |
| **Guard rail** | Path policies on Pi's file tools (advisory when `bash` is allowed). Not a security boundary. |
| **Not provided** | Containment of `bash`; blocking of model calls made directly by **other extensions** (cell D15); WebSocket transports (`openai-codex` with `transport` ≠ `"sse"`); protection against prompt injection. |

Interactive sessions are best-effort with respect to other extensions; strict guarantees apply to controlled workers
([ADR-0002 §6.1](docs/adr/0002-mode-transitions-fail-closed.md)). The extension never writes Pi's `settings.json`,
`auth.json`, `models.json`, or your mode configuration.

## Repository layout

```text
packages/mode-manager/      pi-mode-manager extension (TypeScript, loaded by Pi via jiti; no runtime deps)
packages/orchestrator/      pi-orchestrator (planned, M2)
contracts/mode-manager/v1/  versioned wire-protocol fixtures (test data, never installed)
examples/                   example mode configuration and prompts
.pi/mode-manager/           this repository's own project mode config
tools/check-host-pins.mjs   checks devDependency pins against the installed Pi release
tools/probes/               compatibility regression suite (network-isolated, mock LLM; Linux only)
docs/adr/                   architecture decision records 0001–0010 (normative)
docs/IMPLEMENTATION_SPEC.md implementation layout, schemas, milestones
docs/COMPATIBILITY.md       Pi compatibility and fail-closed evidence
```

## Development

```bash
npm run typecheck          # tsc --noEmit
npm test                   # vitest: unit, state machine, config, contract tests (offline)
npm run check-host-pins    # host devDependency pins == versions shipped by the installed Pi
npm run probes             # M0 compatibility matrix (Linux, unprivileged user namespaces)
npm run test:integration   # M1 matrix against the real mode manager
```

All tests run offline with mock providers and fake credentials; nothing sends paid requests or touches
`~/.pi/agent`. Supporting a new Pi version means: bump the exact host pins in `package.json`, rerun the probes,
update `SUPPORTED_PI_VERSIONS_BY_PLATFORM` (per platform, native evidence only) and `docs/COMPATIBILITY.md` ([ADR-0001 C1](docs/adr/0001-two-packages-no-shared-package.md)).

Contract fixtures in `contracts/mode-manager/v1/` may be regenerated with
`UPDATE_CONTRACT_FIXTURES=1 npx vitest run contract` until protocol v1 is released (M2); after that they are
immutable.

## Design documents

| ADR | Topic |
|---|---|
| [0001](docs/adr/0001-two-packages-no-shared-package.md) | Two packages, no shared package; host pins; protocol versioning |
| [0002](docs/adr/0002-mode-transitions-fail-closed.md) | Mode state machine, transitions, fail-closed enforcement |
| [0003](docs/adr/0003-extension-integration-contract.md) | Mode manager ↔ orchestrator contract |
| [0004](docs/adr/0004-rpc-workers-owned-by-control-extension.md) | RPC workers owned by the control Pi |
| [0005](docs/adr/0005-file-persistence-no-sqlite.md) | JSON snapshots + JSONL journals, no database |
| [0006](docs/adr/0006-cooperative-session-and-worktree-leases.md) | Session and worktree ownership |
| [0007](docs/adr/0007-workflow-fsm-evidence-based-completion.md) | Workflow FSM, evidence-based completion |
| [0008](docs/adr/0008-compose-isolation.md) | Docker Compose environments |
| [0009](docs/adr/0009-isolated-stage-sessions-and-artifacts.md) | Stage sessions and artifacts |
| [0010](docs/adr/0010-worker-trust-and-tool-policy-boundaries.md) | Trust model and guarantee levels |

If the spec and an ADR disagree, the ADR wins.

## License

MIT (see `packages/mode-manager/package.json`).
