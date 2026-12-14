# Pi Engineering Harness — Implementation Specification

- Status: **Final draft for approval** (consistency-audited 2026-12-11). Implementation of Milestone 1 starts only
  after explicit authorization.
- Target platforms (amended 2026-12-14, ADR-0011): **Linux and macOS, both first-class**. Pi **1.10.0** (managed
  install; 1.9.1 also validated). Linux evidence: Fedora 40, Node 22.24, Docker Engine 28.1 / Compose 2.35, git 2.49,
  tmux 3.5a. macOS evidence: macOS 26.2 arm64 (APFS), Node 24.12, git 2.50, Docker Desktop (M5). A platform guarantee
  is claimed only with native evidence on that platform (ADR-0011 §2.9).
- Normative sources: **ADR-0001 … ADR-0011** (ADR-0011 accepted, final, 2026-12-14) and `docs/COMPATIBILITY.md` (Milestone 0 evidence).
  **If this document and an ADR differ, the ADR wins.** This document gives the implementation layout, the final
  schemas and commands, and the milestone plan. It cites the ADR section for every rule it does not restate.

| ADR | Topic | Status |
|---|---|---|
| 0001 | two packages, no shared package; host pins; compatibility checks; protocol versioning; contract fixtures | Accepted |
| 0002 | mode manager: config authority, state machine, transitions, enforcement layers, M0 evidence gate | Accepted |
| 0003 | mode manager ↔ orchestrator contract: instance-bound handshake, transition acknowledgement, dispatch transaction | Accepted |
| 0004 | RPC worker subprocesses owned by the control Pi; lifecycle, reaping, orphans | Accepted |
| 0005 | persistence: JSON snapshots, JSONL journals, durability, crash-safe dispatch, recovery | Accepted |
| 0006 | cooperative session/worktree ownership: kernel-held locks + durable workspace reservations | Accepted |
| 0007 | workflow FSM, fingerprint v2, non-mutating final verification | Accepted |
| 0008 | Docker Compose environments | Accepted |
| 0009 | stage sessions, structured outputs, artifacts | Accepted |
| 0010 | worker trust model, guarantee levels, environment policy, push guard | Accepted |
| 0011 | supported platforms (Linux, macOS); platform lock and process interfaces; path identity; test isolation per platform | Accepted, final (2026-12-14) |

---

## 1. Scope

### 1.1 Goals (v1)

1. A standalone **`pi-mode-manager`** extension: configuration-defined engineering modes with exact
   provider/model/thinking/tool application, fail-closed enforcement, and no configuration drift.
2. A **`pi-orchestrator`** extension, run in a dedicated control Pi, that manages several Pi RPC workers (one per
   worktree), dispatches tasks without any LLM in the control path, manages Git worktrees and Docker Compose
   environments, and runs explicit workflows with evidence-based completion.

### 1.2 MVP

**M0 (done) + M1 + M2**: a usable standalone mode manager, plus a control Pi that creates and adopts sessions, starts
workers, dispatches tasks (with mode switches), streams output, answers worker dialogs, and recovers safely.

### 1.3 Non-goals for v1

LLM routing or supervision; natural-language command parsing; dynamic/generated workflows; daemon or remote
control; database; OS/network sandbox or separate UID; regex shell filtering; Podman, Kubernetes, remote Docker
engines; shared run sessions; concurrent sessions in one worktree; attaching to running interactive Pi processes;
automatic push, merge, deploy, or cleanup of unverified resources; Windows and platforms other than Linux and macOS
(amended 2026-12-14: macOS is a first-class v1 platform, ADR-0011); Docker backends other than Docker Engine (Linux)
and Docker Desktop (macOS).

### 1.4 Future enhancements (not part of any v1 milestone)

OS-level worker isolation (ADR-0010 §5.9); detached supervisor (ADR-0004 §4); WebSocket transport probing and
mock; YAML workflow syntax; shared run sessions if M7 data justifies them; Podman support.

---

## 2. Verified platform facts (summary)

Full evidence: `docs/COMPATIBILITY.md` and the context sections of each ADR. Facts the implementation relies on:

- `pi.setModel` resets the thinking level; `pi.setThinkingLevel` clamps silently; `pi.setActiveTools` ignores unknown
  names silently; late-registered tools auto-activate (ADR-0002 §1).
- Fail-closed layers L1–L4 (+L6) blocked **23** request paths with zero post-deny requests, for HTTP/SSE transports
  and controlled workers. Direct model calls by other extensions are outside the guarantee (D15).
  `openai-codex` modes are **not** strictly covered until the Codex SSE probe exists (ADR-0003 §4.4).
- `get_state` has no mode metadata and no active tools; custom entries arrive via `entry_appended` and `get_entries`
  (ADR-0001 C4).
- Unknown CLI flags only warn (exit 0); `/command` text without an owning extension reaches the model (ADR-0003 §1).
- stdin EOF aborts a busy worker within ~13 ms (M0 P8).
- `--tools`/`--exclude-tools` remove tools from the registry (M0 XT1/XT2).
- Abstract Unix socket binds are exclusive and kernel-released on process death (ADR-0006 §1; Linux).
- macOS (ADR-0011 §1): `open(O_EXLOCK)` lock files are atomic, exclusive, kernel-released and not inherited, but a
  same-user unlink/replace allows a second owner until the holder's next check; `/bin/ps` is setuid (unusable in the
  test sandbox), lsof/pgrep provide no start time and no argv boundaries; APFS is case- and normalization-insensitive
  and firmlinks keep distinct canonical strings (identity = `(dev, ino)`); `fsync` is `F_FULLFSYNC`.
- Compose normalization adds `<project>_<key>` names, reads external files during loading, and round-trips frozen
  JSON (ADR-0008 §1.1).

---

## 3. Architecture

```text
control Pi (pi --orch-control, inside tmux)                 user's other Pi processes
 ├─ pi-mode-manager (installed; control sends no LLM requests) ├─ pi-mode-manager (standalone, interactive class)
 └─ pi-orchestrator [role: control]                            └─ pi-orchestrator [role: passive]
     registry · task journals · run journals · scheduler           session lock; worktree lock in managed
     worker supervisor ─ RPC client (JSONL over stdio)             worktrees; refuses conflicts (ADR-0006 §6)
       │ spawn (own process group, per worktree)
       ▼
 worker: pi --mode rpc --session-id <uuid> --no-extensions -e <mode-manager> -e <orchestrator>
         --mode-protocol 1 --mode-instance <nonce> --mode-config <path> --agent-mode <id> --mode-strict
         [--mode-deny-tools …] [--no-approve|--approve] [--no-context-files] [--no-skills]
   cwd = worktree; env = commandEnv-compatible worker env (ADR-0010 §5.4) + PI_ORCH_* variables
   ├─ pi-mode-manager: strict, enforces ADR-0002 layers
   └─ pi-orchestrator [role: worker]: factory-time session/worktree locks; bash override (endpoints, scrubbing,
      push guard); orch_submit; git_diff; /orch-task; task-begin/task-settled entries
```

Roles (ADR-0006 §2): `control` (`--orch-control` flag), `worker` (env `PI_ORCH_ROLE=worker`, set only by the
control), `passive` (everything else).

Guarantee classes: `controlled`, `controlled-with-extensions`, `controlled-unverified`, optional
`-guardrails-reduced` suffix (ADR-0010 §5.3); `interactive` for standalone/passive use (ADR-0002 §6.1).

---

## 4. Repository layout and packaging (ADR-0001)

```text
pi-model-mode/
├── package.json                    private; workspaces ["packages/*"]; scripts below; exact host devDependency pins
├── tsconfig.base.json              strict, ESM, NodeNext, noEmit (Pi loads .ts via jiti)
├── vitest.config.ts
├── contracts/mode-manager/v1/      versioned fixtures (ADR-0001 C5, ADR-0003 §10); test data only
├── tools/check-host-pins.mjs       ADR-0001 C1 (exists)
├── tools/probes/                   permanent compatibility regression suite (exists; changes need approval);
│                                   isolation backends per platform: Linux netns, macOS Seatbelt (ADR-0011 §2.8)
├── packages/mode-manager/          pi-mode-manager (§5)
├── packages/orchestrator/          pi-orchestrator (§6–§11)
├── examples/                       mode-manager.json, prompts/, orchestrator/config.json, workflows/feature.json,
│                                   repo-profile example, reference endpoint-check snippets (ADR-0008 R2)
└── docs/                           this spec, ADRs, COMPATIBILITY.md, user README(s)
```

- Host packages: `peerDependencies: "*"`; `devDependencies` pinned exactly: `@earendil-works/pi-coding-agent`,
  `pi-ai`, `pi-agent-core`, `pi-tui` = `1.9.1`; `typebox` = `1.3.27`. Never in `dependencies`.
- Runtime dependencies: mode manager **none**. Orchestrator: a pinned YAML parser (only for ADR-0008 §2.3 pre-load
  validation); ULIDs via a tiny internal function using `crypto.randomBytes`.
- Scripts: `typecheck`, `test` (offline unit + integration), `test:docker` (tagged), `probes`, `check-host-pins`.

---

## 5. pi-mode-manager

Standalone: works in any Pi without the orchestrator. Every orchestrator-related input (`--mode-protocol`,
`--mode-instance`, entries) is optional; without them it runs in the `interactive` guarantee class.

### 5.1 Files

```text
packages/mode-manager/src/
  index.ts        factory: compat check (§5.7), config load, flags, commands, shortcuts, handlers
  compat.ts       SUPPORTED_PI_VERSIONS_BY_PLATFORM (ADR-0011 §2.1), capability probes, protocol constants
  config.ts       TypeBox schema (§5.2), location, loading, static validation, config hash (ADR-0002 §8)
  project-trust.ts  explicit project trust for project-local configs (§5.2, ADR-0010 §5.2)
  resolve.ts      registry validation (model, auth configured, thinking supported, tools, endpoint, transport)
  state.ts        ManagerState union + pure reducer next(state, event) → {state, effects}
  transition.ts   T0–T8 (ADR-0002 §4) incl. commit read-back and rollback
  guards.ts       L1–L4, L6, drift checks, tool drift, before_agent_start injection/filtering
  protocol.ts     strict v1 schemas: hello, transition, unmanaged, tool-drift entries; /mode argument parser
  ui.ts           selector, status line, /mode list|status
  pi-port.ts      thin interface over the Pi calls used (unit-test seam)
```

### 5.2 Configuration (final schema)

Location (first found): `--mode-config <path>`, `$PI_MODE_MANAGER_CONFIG`, the **project config**
`<cwd>/.pi/mode-manager/config.json` (conditions below), `<agentDir>/mode-manager.json`.
No file at the **default** locations, and neither `--mode-protocol` nor `--mode-strict` ⇒ `DISABLED` (unmanaged, no
guarantees; startup notice). An **explicitly supplied** path (`--mode-config`, `PI_MODE_MANAGER_CONFIG`) that is missing or
unreadable is an actionable `CONFIG_INVALID` error and never falls back to another location. No file with
`--mode-protocol` or `--mode-strict` ⇒ `BLOCKED(CONFIG_INVALID)`: strict mode never becomes `DISABLED`. `additionalProperties: false` everywhere.

Project config (amended 2026-12-13; ADR-0010 §5.2):

- Only `<cwd>/.pi/mode-manager/config.json` of the session's working directory; no parent traversal, no Git-root
  discovery.
- Never consulted in strict or orchestrated sessions (`--mode-strict` or any `--mode-protocol`): workers always receive
  `--mode-config` (ADR-0003 §8).
- Used only with **explicit project trust**: `ctx.isProjectTrusted()` **and** either a saved affirmative decision in
  Pi's trust store for the directory or a parent (`/trust`), or `--approve`/`-a` **as parsed by Pi** (Pi's exported
  `parseArgs` on the command line without `--agent-dir <dir>`, exactly as Pi's startup does: an option value such as
  `--name --approve` is not approval, the last of `--approve`/`--no-approve` wins, nothing after `--` counts, and a
  command line with parse errors is never approval). Pi's implicit trust (granted by default to directories without
  Pi trust-requiring resources; `.pi/mode-manager/` is not one) and session-only trust are not accepted. A trust-store
  read error is treated as untrusted.
- A present but not explicitly trusted project config is ignored with a startup notice and shown in `/mode status`;
  lookup continues with `<agentDir>/mode-manager.json`.
- A used project config that is invalid is `CONFIG_INVALID`; there is no fallback to the agent-dir config.
- Containment (realpath): the project config itself and every `promptFile` must resolve inside
  `realpath(<cwd>)/.pi/mode-manager/` (`CONFIG_OUTSIDE_PROJECT`, `PROMPT_FILE_OUTSIDE_PROJECT`). If the working
  directory cannot be canonicalized, a trusted project config is `CONFIG_UNREADABLE` (no lexical fallback). Explicit
  and agent-dir configs are not restricted.
- Absence (all locations, amended 2026-12-13): only `ENOENT`/`ENOTDIR` mean "no file". An inaccessible or broken entry
  (permission denied, symlink loop, dangling symlink) is `CONFIG_UNREADABLE` (`BLOCKED(CONFIG_INVALID)`), never a
  fallback to the next location and never `DISABLED`. For an untrusted project or in strict/orchestrated sessions the
  project entry is ignored as before, so such errors do not affect those sessions.
- Recheck project eligibility at activation, including recovery and rollback (ADR-0010 §5.2). A deleted or
  superseded project source is ineligible. This is not continuous trust-revocation monitoring.
- The config hash does not depend on the location (identical content ⇒ identical hash).

```jsonc
{
  "schema": 1,
  "defaultMode": "plan",
  "restoreSessionMode": false,
  "allowManualOverride": false,              // default false (ADR-0002 §2.4); --mode-strict forces false
  "allowedProviders": ["anthropic", "deepseek", "openai-codex"],   // optional
  "deniedTools": [],                         // higher-level deny set (ADR-0002 §3.4); unioned with --mode-deny-tools
  "providers": {                             // optional endpoint policy (ADR-0002 §5.2)
    "anthropic": { "baseUrl": "https://api.anthropic.com", "allowExtensionOverride": false }
  },
  "shortcuts": { "openSelector": "alt+m", "nextMode": "alt+n" },   // null disables either
  "cycleOrder": ["plan", "build", "test", "review"],              // optional; default = key order
  "modes": {
    "<modeId>": {                            // ^[a-z][a-z0-9-]{0,31}$; reserved: list, status, reload, off
      "label": "Planning",                   // 1..40 chars
      "description": "…",                    // optional
      "provider": "anthropic",               // exact
      "modelId": "claude-opus-5-5",          // exact; virtual models rejected
      "thinkingLevel": "high",               // must be supported by the model (no clamping)
      "instructions": "…",                   // optional
      "promptFile": "prompts/plan.md",       // optional; relative to config dir; ≤ 64 KiB UTF-8
      "tools": ["read", "grep", "find", "ls"],       // required (may be [])
      "optionalTools": ["orch_submit"],              // optional; allowed to be unregistered
      "pathPolicy": { "writeScope": "cwd", "denyPaths": [".env"] },  // optional; advisory when bash allowed
      "shortcut": "alt+1",                   // optional
      "color": "accent"                      // accent|success|warning|error|muted|dim
    }
  }
}
```

Example for this machine (`examples/mode-manager.json`; thinking levels verified with `getSupportedThinkingLevels`):

| Mode | Provider / model | Thinking | Tools (required) | Optional |
|---|---|---|---|---|
| `plan` | anthropic / claude-opus-5-5 | high | read, grep, find, ls | orch_submit |
| `build` | deepseek / deepseek-v4-pro | high (supported: off/high/max) | read, grep, find, ls, edit, write, bash | orch_submit |
| `test` | deepseek / deepseek-v4-pro | high | read, grep, find, ls, edit, write, bash | orch_submit |
| `review` | anthropic / claude-opus-5-5 | high | read, grep, find, ls | git_diff, orch_submit |
| `debug` | openai-codex / gpt-6.1-sol | high | read, grep, find, ls, bash | orch_submit |
| `explore` | deepseek / deepseek-flash | low | read, grep, find, ls | — |

`debug` (openai-codex) is accepted in strict workers only with Pi `transport: "sse"`, and is not covered by the
strict guarantee (ADR-0003 §4.4).

### 5.3 Validation

- Static (load): schema; references; prompt files; shortcut conflicts; provider ∈ `allowedProviders`; required tools
  not in the deny set (`TOOL_DENIED`); advisory path-policy warning when `bash` is allowed.
- Registry (session start, reload, each transition): `MODEL_NOT_FOUND`, `MODEL_VIRTUAL`,
  `NO_CREDENTIALS_CONFIGURED` (wording: "credentials configured", never "authenticated"; no probe requests),
  `THINKING_UNSUPPORTED`, `TOOL_UNKNOWN`, `ENDPOINT_MISMATCH`, `ENDPOINT_OVERRIDDEN`, `TRANSPORT_NOT_ALLOWED`
  (strict only).

### 5.4 State machine and transitions

Normative: ADR-0002 §3 (states `DISABLED | INITIALIZING | READY | TRANSITIONING | RUNNING | BLOCKED`; bindings
`mode | unmanaged`; guards `runtimeIdle`, `canInitialize`, `canTransition`, `canRecover`), §3.4 (tool composition),
§4 (T0–T8, rollback, crash table, restore table, commit semantics), §5 (complete effective configuration incl.
endpoint and transport), §8 (config hash).

### 5.5 Enforcement

Normative: ADR-0002 §6: L1 `input`; L2 `context` drift check + `ctx.abort()`; L3 compaction/tree cancel; L4 cache
warming stop; L6 `tool_call` gate and `before_agent_start` tool filtering plus mode instructions in
`sections["mode"]`. No provider wrappers.

### 5.6 Commands, shortcuts, flags

| Input | Behaviour |
|---|---|
| `/mode` | selector (TUI `ctx.ui.custom`; RPC `ctx.ui.select`; no UI: list) |
| `/mode <id> [--request <token>]` | transition (`--request` used by the orchestrator, ADR-0003 §4.6) |
| `/mode list` | modes with provider/model, thinking, tools, validation status |
| `/mode status` | state, binding, expected vs. actual effective config, endpoint, transport, config hash, guarantee class, verified enforcement scope (from COMPATIBILITY.md), advisory warnings |
| `/mode reload` | re-read config (ADR-0002 §3.1 rules), transactionally: any config-hash change re-applies the active mode (verified transition); the new config (instructions, policies, hash, source) becomes active only with that verified binding. On failure the previous config and binding stay, but only while the previous config is still authorized (a project config the current lookup no longer selects is not): otherwise `BLOCKED`. While RUNNING the re-apply is deferred and the config is re-read (trust re-checked) before it is applied. BLOCKED discards pending reloads. Rejected in DISABLED (use Pi's `/reload`), INITIALIZING, TRANSITIONING and restart-required BLOCKED. UNMANAGED reloads can only narrow the current tool ceiling (ADR-0002 §3.4) |
| `/mode off` | only with `allowManualOverride: true`: explicit `UNMANAGED` |
| `alt+m` / `alt+n` / per-mode shortcut | selector / next / direct |

Shortcuts are registered during `session_start` from the configuration actually loaded (after the trust decision of
§5.2). `/mode reload` does not change them; shortcut changes require Pi's `/reload` (verified: R23). Pi keeps the
previous shortcut callback when a new extension instance registers no shortcuts; handlers of a discarded instance are
inert (Pi invalidates its API; the mode manager also guards them).

Flags: `--agent-mode <id>`, `--mode-strict`, `--mode-config <path>`, `--mode-deny-tools <a,b>`,
`--mode-protocol <n>`, `--mode-instance <nonce>`.

### 5.7 Compatibility and protocol

ADR-0001 C2/C3 and ADR-0002 §3.1: supported Pi versions per platform (amended 2026-12-14, ADR-0011 §2.1):
`SUPPORTED_PI_VERSIONS_BY_PLATFORM = { linux: ["1.9.1", "1.10.0"], darwin: ["1.10.0"] }`, `SUPPORTED_PROTOCOLS = [1]`,
`READABLE_PROTOCOLS = [1]`; opt-in `PI_HARNESS_ALLOW_UNTESTED_PI=1` (capability checks still run; class becomes
`controlled-unverified`).

### 5.8 Session entries (protocol v1)

`mode-manager.hello`, `mode-manager.transition` (ADR-0003 §3, §4.5, including `stateAfter`, `applied.transport`,
`commitToken`), `mode-manager.unmanaged`, `mode-manager.tool-drift` (ADR-0002/0003). Strict schemas; fixtures in
`contracts/mode-manager/v1/`.

---

## 6. pi-orchestrator: structure, configuration, state

### 6.1 Files

```text
packages/orchestrator/src/
  index.ts                       role detection; registration per role
  roles/control.ts  roles/worker.ts  roles/passive.ts
  config/  orchestrator.ts (schema)  repo-profile.ts  workflow.ts (schema + static validation, ADR-0007 §4)
  store/   atomic.ts (ADR-0005 §5.2)  journal.ts (§5.3, torn tail, corruption)  registry.ts  ids.ts (validation)
  platform/ index.ts (selection; the only reader of process.platform)  types.ts (LockBackend, ProcessInspector)
           linux/{locks,processes}.ts  darwin/{locks,processes}.ts   (ADR-0011 §2.2–§2.4)
  locks/   registry.ts (process-global handles, self-check loop, loss handling, ADR-0006 §3)  reservations.ts
  rpc/     framing.ts  client.ts (ADR-0004 §3.3)  ui-bridge.ts
  workers/ supervisor.ts (spawn sequence, lifecycle, reaping, orphans; ADR-0004, ADR-0005 §4.3)  identity.ts
           (platform identity rules, ADR-0011 §2.4)
  dispatch/ transaction.ts (ADR-0003 §7)  journal-view.ts (ADR-0003 §6)  ack.ts (§4–§5)  tasks.ts  recovery.ts
  env/     command-env.ts (ADR-0010 §5.4)  push-guard.ts (§5.5)
  workspace/ git.ts  worktrees.ts  fingerprint.ts (ADR-0007 §5)  quiescence.ts
  environments/ preload.ts (ADR-0008 §2.3)  normalize.ts  override.ts  lifecycle.ts  endpoints.ts  engine.ts
  workflows/ engine.ts  stages/{command,agent,approval,end}.ts  verification.ts  approvals.ts
  artifacts/ commit.ts (ADR-0009 §6.2)  submissions.ts (§4)  redact.ts  summaries.ts  prompts.ts
  usage.ts  ui/{dashboard,widget,inbox}.ts
```

### 6.2 Orchestrator configuration (`<agentDir>/orchestrator/config.json`, final schema)

```jsonc
{
  "schema": 1,
  "pi": { "executable": "pi", "supportedVersions": ["1.9.1"] },
  "stateDir": "~/.pi/agent/orchestrator/state",
  "modeManager": { "packageDir": "/abs/path/packages/mode-manager", "configPath": "~/.pi/agent/mode-manager.json" },
  "orchestratorPackageDir": "/abs/path/packages/orchestrator",
  "limits": { "maxWorkers": 3, "maxQueuePerSession": 10, "workerIdleMinutes": 30, "stallSeconds": 600 },
  "worker": { "extensions": [], "builtins": [], "noSkills": false,
              "envDeny": [] },                        // added to the fixed ADR-0010 §5.4 defaults; defaults cannot be removed
  "docker": { "context": "default" },                     // must resolve to a local unix socket (ADR-0008 §2.1)
  "worktrees": { "root": "~/work/worktrees", "branchPrefix": "pi/" },
  "budgets": { "taskMaxCostUsd": 5, "taskMaxTurns": 60, "runMaxCostUsd": 25, "runMaxMinutes": 240 },
  "repos": { "<repoName>": "<repo profile, §6.3>" }
}
```

### 6.3 Repository profile (final schema)

```jsonc
{
  "path": "/home/…/omnibus",                 // repository (main worktree) path; identity via git common dir
  "defaultBase": "origin/main",
  "trusted": false,                          // project .pi resources (ADR-0010 §5.2)
  "contextFiles": null,                      // null ⇒ same as trusted; true/false explicit override
  "skills": true,
  "allowSshAgent": false,                    // ADR-0010 T2
  "envAllow": [],                            // explicit variable names re-allowed for this repo only
  "pushGuard": "on",                         // "on" | "accept-unprotected" | "off" (ADR-0010 §5.5)
  "guardRails": { "allowUnavailable": false },   // ADR-0010 §5.6
  "commands": {                              // argv, no shell; cwd = worktree
    "test": { "argv": ["go", "test", "-json", "./..."], "timeoutSec": 1800, "parse": "go-test-json",
              "mutates": false },
    "migrate": { "argv": ["make", "migrate"], "timeoutSec": 300, "mutates": true }
  },
  "fingerprint": { "includeIgnored": [] },   // ADR-0007 Q1
  "quiescence": { "ignore": ["bash", "zsh", "fish", "sh"] },   // ADR-0007 §5.4
  "environment": {                           // ADR-0008
    "composeFiles": ["deploy/docker-compose.yml"],
    "services": ["app-deps"],                // selected services; closure computed (R1)
    "waitTimeoutSec": 180,
    "envFiles": [],                          // inside the worktree only
    "provide": { "POSTGRES_PASSWORD": "dev" },   // values for compose.env (local dev values only)
    "secretEnvKeys": ["POSTGRES_PASSWORD"],
    "allow": {                               // explicit allowlist entries, recorded per environment
      "serviceKeys": [], "writableBindMounts": [], "containerName": false
    },
    "setup": ["migrate"],                    // command names, run as command stages
    "endpointSetup": null                    // optional command name for two-phase advertised addresses
  }
}
```

### 6.4 State directory (ADR-0005 §3)

`controller.json`, `registry.json`, `tasks/<sessionId>.jsonl`, `tasks/payloads/<taskId>.txt`,
`runs/<runId>/{events.jsonl, run.json, workflow.json, artifacts/, raw/}`,
`envs/<envId>/{override.yaml, compose.env, compose.normalized.json}`,
`envs/by-worktree/<h>/environment.json`, `usage.jsonl`, `logs/<sessionId>/<instanceId>.stderr.log`,
`quarantine/`. Modes 0600/0700. Identifier rules: ADR-0005 §8. `stateDir` must be on a local filesystem of the
platform allowlist (ADR-0011 §2.6). macOS lock files live outside `stateDir`, in
`~/Library/Application Support/pi-orchestrator/locks/v1/{control,session,worktree}/` (ADR-0011 §2.3); Linux locks are
abstract sockets and have no files.

### 6.5 Registry (`registry.json`, schema 1)

```ts
interface RegistryV1 {
  schema: 1;
  sessions: Record<SessionId, { sessionId: string; alias: string; repo: string; worktreeId?: string;
    sessionFile?: string; createdAt: string; origin: "created" | "adopted" | "stage" }>;
  worktrees: Record<WorktreeId, { id: string; repo: string; path: string; branch: string; baseRef: string;
    baseSha: string; createdByUs: boolean; reservation: Reservation /* ADR-0006 §4.2 */; createdAt: string }>;
  workers: Record<InstanceId, { instanceId: string; sessionId: string; worktreeId?: string;
    controllerInstanceId: string; status: "spawning" | "running" | "exited"; pid?: number; pgid?: number;
    platform: "linux" | "darwin"; startToken?: string | null /* Linux: /proc start ticks; macOS: null (ADR-0011 §2.4) */;
    guaranteeClass?: string; spawnedAt: string }>;
  commands: Record<CommandInstanceId, { /* same identity fields as workers, for command stages (ADR-0007 §6) */ }>;
  environments: Record<EnvId, { /* ADR-0008 §2.6 env record */ }>;
}
```

Aliases are lookup metadata only (`^[a-z0-9][a-z0-9-]{0,47}$`).

---

## 7. Sessions, workers, dispatch

### 7.1 Control-Pi behaviour

- Acquires the control lock (ADR-0005 §4.1). On failure, it is read-only (§4.2).
- `input` handler: non-slash text goes to the focused session (`/focus`); without a focus, a hint and `handled`.
  The control Pi never sends user text to its own model.
- `session_before_switch` / `session_before_fork` cancel while workers exist. `/reload` and quit stop workers
  (ADR-0004 §3.5).
- Startup sequence: lock → state verification → task recovery → orphan check (dispatch refused while live orphans
  exist) → reaping → dispatch enabled (ADR-0005 §4.3, ADR-0004 §3.6).

### 7.2 Worker spawn and handshake

Spawn sequence: ADR-0005 §4.3 (durable intent + reservation → spawn → durable identity → handshake). Handshake
acceptance: ADR-0003 §3 conditions 1–10 (instance-bound hello, `READY`, mode id, transport, session-lock entry,
guard-rails entry), command ownership (`mode` and `orch-task`, ADR-0003 §9). The guarantee class is computed from
the effective configuration (ADR-0010 §5.3).

### 7.3 Worker lifecycle

ADR-0004 §3.4: states `stopped, starting, ready, busy, mode_unknown, quarantined, start_failed, stopping, reaping,
exited, crashed`; stop sequences; idle conditions (incl. fresh workers); reaping before reservation release; W6
outcomes via ADR-0005 §6.

### 7.4 Tasks and dispatch

- States: `queued → dispatching → running → completed | failed | cancelled | unknown` (ADR-0005 §6).
- Queue: per-session FIFO, bounded (`maxQueuePerSession`); dedupe key `sha256(sessionId + modeId + payloadSha256)`;
  global `maxWorkers`; one live worker per worktree (ADR-0006 D1).
- Dispatch transaction: ADR-0003 §7 (ownership → optional `/mode` with acknowledgement → effective-state
  verification → `/orch-task` → prompt → `agent_settled` → post-task audit → release).
- Durable writes: ADR-0005 §6.2 (payload, mode intent, dispatch intent, cancel request with reason, terminal).
- Recovery: ADR-0005 §6.3 (task-settled entries only; otherwise `unknown`; no automatic replay).
- Budgets (§12) abort with a durable `task.cancel_requested {reason: "budget"}`.

### 7.5 Extension UI bridge

Worker dialogs (`select|confirm|input|editor`) are queued in the inbox (`/inbox`) and never auto-answered.
Fire-and-forget UI methods are logged per session.

### 7.6 Locks and reservations

ADR-0006: worker-held session and worktree locks (factory time, exit 75 on conflict); passive locks and refusal;
reservation states `free | reserved | quarantined`; tri-state probes; lock-server failure handling; documented
limits. Lock primitive per platform behind `LockBackend` (ADR-0011 §2.3); worktree and control keys from
`(dev, ino)`; macOS lock-root validation and descriptor/path identity checks; the macOS deletion/replacement window
is a documented limitation.

### 7.7 Commands (control role; complete list)

| Command | Purpose | Milestone |
|---|---|---|
| `/orch` | dashboard (sessions, worker state, class, mode, model, stage, queue, inbox, errors, usage) | M2 |
| `/orch orphans` · `/orch recheck` · `/orch doctor [--archive <path>]` | orphan and corruption diagnostics and recovery | M2 / M3 |
| `/sessions` | compact list | M2 |
| `/session create <alias> --repo <name> [--base <ref>] [--branch <name>] [--worktree <path>] [--no-worktree] [--mode <id>]` | register a session (and create/select its worktree, M4) | M2 (worktree options M4) |
| `/session adopt <alias> <sessionId\|file> --repo <name>` | register an existing session if its lock probes *free* | M2 |
| `/session start <alias>` · `/session stop <alias>\|--all [--force] [--orphan]` · `/session restart <alias>` | worker lifecycle | M2 |
| `/session resolve <alias>` · `/session resume <alias>` · `/session status <alias>` | reconciliation, config-hash resume, status | M2 |
| `/focus <alias>` · `/send <alias> [--mode <id>] [--steer\|--follow-up] [--key <k>] <text>` | routing and dispatch | M2 |
| `/cancel <alias> [taskId]` · `/tail <alias>` · `/inbox` · `/task inspect <taskId>` | control and inspection | M2 |
| `/workspace recheck <alias>` · `/workspace release <alias> --confirm` · `/workspace remove <alias>` | reservation recovery; worktree removal (never `--force`) | M2 (recheck/release), M4 (remove) |
| `/env up\|down\|status\|logs\|recreate <alias> [service --set K=V]` · `/env rmi <alias>` (remove this environment's own built image tags) | environments | M5 |
| `/run start <workflow> <alias> [--requirements <file>]` · `/run status [runId]` · `/run pause\|resume\|cancel <runId>` · `/run resolve <runId> <stageId> success\|failure\|rerun\|cancel` · `/run delete <runId>` | workflows | M6 |
| `/approve <runId>` · `/reject <runId> [reason]` | approval stages | M6 |

### 7.8 Worker tools and commands (worker role)

`orch_submit {kind, content}` (returns data only, ADR-0009 §4.1); `git_diff {base?, paths?}` (read-only, truncated);
`/orch-task <taskId>` (ADR-0005 §6.4); `bash` override (endpoints, scrubbing, push guard; ADR-0008 §2.8,
ADR-0010 §5.4–§5.6).

---

## 8. Worktrees (M4)

- Identity: `git rev-parse --path-format=absolute --git-common-dir` (realpath) equals the profile's.
- Per-repository mutex for all worktree operations. Base is resolved explicitly (`rev-parse --verify
  <base>^{commit}`), with no implicit fetch (`--fetch` flag runs `git fetch --no-tags <remote>`).
- Path `<worktrees.root>/<repo>/<alias>`, reserved by non-recursive `mkdir`, then
  `git worktree add <path> -b <branchPrefix><alias> <baseSha>`. Branch collisions fail unless `--reuse-branch`.
- Reuse (`--worktree <path>`) only for paths listed by `git worktree list --porcelain` of the same repository.
- Removal only via `/workspace remove`: reservation `free`, clean `git status --porcelain`, `git worktree remove`
  without `--force`; branch kept. Never `push`, `merge`, `reset --hard`, `clean`.
- Fingerprints and quiescence: ADR-0007 §5.

---

## 9. Environments (M5)

Normative: ADR-0008 (engine guard and identity re-validation; explicit inputs; raw-file pre-load validation;
normalized validation of all services; generated override; frozen round-trip definition; startable closure;
collision checks; id/identity-verified teardown; recovery never reports ready; endpoint discovery; two-phase
`endpointSetup`; per-command endpoint injection; secrets). Environment variables exposed to commands:
`PIORCH_EP_<SERVICE>_<PORT>_<PROTO>`, `PIORCH_COMPOSE_PROJECT`, `PIORCH_ENV_GENERATION`, `PIORCH_ENV_STATE`;
authoritative file `PI_ORCH_ENV_FILE`. Repository scripts must reject unavailable environments (ADR-0008 R2).

---

## 10. Workflows (M6)

Normative: ADR-0007 (outcomes, mutation classes M/V/N, path-based validation, fingerprint v2, verification state,
quiescence, command stages, approvals, frozen definitions, rebinding) and ADR-0009 (sessions, outputs, repair,
artifacts).

### 10.1 Workflow file (JSON, `<agentDir>/orchestrator/workflows/<name>.json`, schema 1)

```jsonc
{
  "schema": 1,
  "name": "feature",
  "start": "workspace",
  "limits": { "maxStageExecutions": 30, "maxMinutes": 240, "maxCostUsd": 25 },
  "stages": {
    "workspace":    { "type": "command", "builtin": "ensure-worktree", "mutates": false,
                      "on": { "success": "plan", "failure": "failed" } },
    "plan":         { "type": "agent", "mode": "plan", "session": "new", "promptFile": "prompts/wf-plan.md",
                      "output": { "artifact": "plan", "kind": "markdown" },
                      "on": { "success": "approve-plan", "failure": "failed" } },
    "approve-plan": { "type": "approval", "artifact": "plan", "maxVisits": 3,
                      "on": { "approved": "implement", "rejected": "plan" } },
    "implement":    { "type": "agent", "mode": "build", "session": "new", "inputs": ["plan"],
                      "promptFile": "prompts/wf-implement.md",
                      "on": { "success": "environment", "failure": "failed" } },
    "environment":  { "type": "command", "builtin": "env-up",
                      "on": { "success": "write-tests", "failure": "env-fix" } },
    "env-fix":      { "type": "agent", "mode": "debug", "session": "new", "inputs": ["env-summary"], "maxVisits": 2,
                      "on": { "success": "environment", "failure": "failed" } },
    "write-tests":  { "type": "agent", "mode": "test", "session": "reuse:implement",
                      "on": { "success": "run-tests", "failure": "failed" } },
    "run-tests":    { "type": "command", "command": "test", "gate": true,
                      "on": { "success": "review", "failure": "fix-tests" } },
    "fix-tests":    { "type": "agent", "mode": "build", "session": "reuse:implement",
                      "inputs": ["test-summary"], "maxVisits": 3,
                      "on": { "success": "run-tests", "failure": "failed" } },
    "review":       { "type": "agent", "mode": "review", "session": "new", "inputs": ["plan"],
                      "output": { "artifact": "review-findings", "kind": "review-findings-v1" }, "maxVisits": 2,
                      "on": { "success": "final-validation", "findings": "final-fix", "failure": "failed" } },
    "final-fix":    { "type": "agent", "mode": "build", "session": "reuse:implement",
                      "inputs": ["review-findings"], "maxVisits": 2,
                      "on": { "success": "run-tests", "failure": "failed" } },
    "final-validation": { "type": "command", "command": "test", "gate": true,
                      "on": { "success": "report", "failure": "fix-tests" } },
    "report":       { "type": "command", "builtin": "final-report", "mutates": false,
                      "on": { "success": "done", "failure": "done" } },
    "done":         { "type": "end", "result": "success" },
    "failed":       { "type": "end", "result": "failure" }
  }
}
```

Notes:

- `review` is N (read-only mode). The path `run-tests(V) → review(N) → final-validation(V) → report(N) → done`
  satisfies the path rule. `final-fix` and `fix-tests` (M) always lead back to a V gate.
- Command stages default to `mutates: true` unless they are gates (default `false`) or declare `mutates: false`.
  Builtins declare their classification: `ensure-worktree` N (it runs before any fingerprint); `env-up` M if any
  of its `setup` commands is `mutates: true` or writable worktree mounts are allowlisted, otherwise N; `env-down` N;
  `final-report` N (writes only artifacts under `stateDir`).
- Agent stages with `output` require `orch_submit` in the mode's tools (required or optional).
- The `debug` mode used by `env-fix` is subject to the Codex transport rule (ADR-0003 §4.4).

### 10.2 Builtins

`ensure-worktree`, `env-up`, `env-down`, `final-report` (deterministic, no LLM), `git-diff-stat`.

### 10.3 Schemas

- `review-findings-v1`: `{schema, verdict: "approve" | "changes_requested", findings: [{id, severity: "blocking" |
  "major" | "minor" | "suggestion", category: "correctness" | "security" | "concurrency" | "performance" | "tests" |
  "style" | "other", file?, line?, title ≤ 120, detail ≤ 2000}]}`; semantic rules in ADR-0009 §4.3.
- `test-results-v1`: `{schema, passed, failed, skipped, failures: [{package, test, output ≤ 4 KiB, redacted}]}`
  (parser `go-test-json`; Python parser `pytest-junit` from JUnit XML).
- `environment-v1` (ADR-0008 §2.7); evidence snapshot `environment.vN.json` (ADR-0009 §6.1).

---

## 11. Artifacts and context (M6)

ADR-0009: controller-only artifact commits (intent → no-overwrite link → written → stage.finished; recovery without
duplicates); agent-facing vs. `raw/`; redaction (best-effort) of test, command and environment logs; prompts
reference artifacts by path and hash; inline only requirements (≤ 16 KiB) and deterministic summaries (≤ 8 KiB);
requirements header in every stage prompt; no additional LLM calls for artifact management.

---

## 12. Usage and budgets (M3 tracking, M7 budgets and measurement)

- Source of truth: Pi session files. `usage.jsonl` is a derived ledger keyed by `(sessionId, entryId)` (ADR-0005 §7),
  attributed to task/run/stage, with `{provider, model, input, output, cacheRead, cacheWrite, reasoning?,
  costEstimateUsd, subscription}`. `subscription = modelRegistry.isUsingOAuth(model)`.
- Display: measured tokens; "≈ $" estimates; `sub` tag for subscription models (estimates are not billing).
- Budgets: task `maxTurns` (count `turn_start`) and `maxCostUsd`; run `maxCostUsd`, `maxMinutes`,
  `maxStageExecutions`. Enforcement at `message_end`/`turn_start`: durable cancel request (`reason: "budget"`), then
  RPC `abort` ⇒ `failed: BUDGET_EXCEEDED`. Limits are approximate (an in-flight request can overshoot). No model
  escalation.

---

## 13. Security and guarantee levels

ADR-0010 §2–§4 (threat model; capabilities of same-user agents; enforced vs. guard rail vs. not provided), §5
(extensions and MCP, trust and context files, guarantee classes, environment policy for bash and command stages,
push guard with coverage inspection, bash-override availability, destructive operations, path policies). README,
`/mode status`, and `/orch` must use these terms exactly. Credential values are never logged.

---

## 14. Contracts and environment variables

| Surface | Definition |
|---|---|
| Mode manager flags | §5.6 |
| Session entries | `mode-manager.hello`, `.transition`, `.unmanaged`, `.tool-drift` (ADR-0003); `orchestrator.session-lock` (ADR-0006 §5.1); `orchestrator.guardrails` (ADR-0010 §5.6); `orchestrator.task-begin`, `.task-settled` (ADR-0005 §6.4); `orchestrator.lock-lost` (ADR-0006 §3) |
| RPC commands used | `prompt`, `abort`, `get_state`, `get_entries`, `get_commands`, `get_session_stats`, `extension_ui_response` |
| Worker env (set by control) | `PI_ORCH_ROLE=worker`, `PI_ORCH_SESSION_ID`, `PI_ORCH_WORKTREE`, `PI_ORCH_ALIAS`, `PI_ORCH_STATE_DIR` (read-only use), `PI_ORCH_ENV_FILE` |
| Command env additions | `PIORCH_EP_*`, `PIORCH_COMPOSE_PROJECT`, `PIORCH_ENV_GENERATION`, `PIORCH_ENV_STATE`, push-guard `GIT_CONFIG_*`, `PI_ORCH_COMMAND_INSTANCE` (command stages) |
| Exit codes | worker `75` = lock conflict (`PIORCH_LOCK_CONFLICT <session\|worktree>` on stderr) |
| Fixtures | `contracts/mode-manager/v1/{worker-to-orchestrator, orchestrator-to-worker, config-hash, get-commands, sequences, invalid}` |

---

## 15. Milestones and acceptance criteria

Each criterion belongs to exactly one milestone. "ADR-x §y" means every item listed in that verification section.
All tests run offline with mock providers, fake credentials, temporary repositories and remotes, and disposable
Docker resources. No paid model calls, real provider authentication, production access, or pushes to real remotes.

| Milestone | Depends on | Delivers |
|---|---|---|
| **M0** (done) | — | compatibility evidence, probe harness, host pins |
| **M1** mode manager | M0 | standalone `pi-mode-manager`, contract fixtures (mode-manager side) |
| **M2** single-session orchestration | M1 | control/worker/passive roles, state store, locks, RPC client, handshake, dispatch, recovery basics, guard rails |
| **M3** multiple workers and recovery | M2 | concurrency, queues, budgets tracking, crash/orphan recovery at scale, usage ledger |
| **M4** worktrees | M2 | worktree creation/reuse/removal, reservations bound to worktrees |
| **M5** environments | M4 | Compose environments |
| **M6** workflows and artifacts | M3, M4, M5 | workflow engine, fingerprint, artifacts, approvals |
| **M7** context and budgets | M6 | budget enforcement, `new` vs. `reuse` measurement |
| **M8** future | — | not scheduled (§1.4) |

### M1 — pi-mode-manager — **implemented 2026-12-12, awaiting review** (evidence: `docs/COMPATIBILITY.md` §6)

1. Implements §5 completely, standalone. Installing it alone (`pi install ./packages/mode-manager`) works without the
   orchestrator. `DISABLED` without config.
2. Unit tests: reducer exhaustive over states × events; transition T0–T8 with fault injection at T3–T7 (rollback,
   `COMMIT_UNKNOWN`, publication failure); guards `canInitialize/canTransition/canRecover`; recovery reachability for
   every recoverable code; config hash vectors (shared fixtures).
3. ADR-0002 §10 regression list (delayed thinking events, partial failures, crash after each step, late tool
   registration, removed required tool, endpoint change, config hash change, removed mode, manual override on/off).
4. Integration against real Pi 1.9.1 with mock providers:
   1000 random switch/cycle sequences end consistent;
   concurrent `/mode` gives exactly one success;
   `/mode` while busy ⇒ `AGENT_BUSY`;
   restart/resume restore rules;
   Pi `settings.json`, `auth.json`, `models.json` and the mode config are byte-identical after 100 transitions.
5. **Compatibility regression suite against the real mode manager** (requires approved harness extension): all 23
   M0 deny cells pass with the real implementation and real states; D15 still reported OPEN.
6. Additional evidence: DeepSeek deny test with control; requests during TRANSITIONING (held at T1–T7, especially
   between `setModel` and commit) ⇒ 0; thinking-level drift alone ⇒ BLOCKED and 0; **Codex SSE probe** before any
   strict claim for `openai-codex` modes (requires approved harness extension).
7. Contract fixtures (mode-manager side, ADR-0001 C5): producer equality, consumer parsing of orchestrator → worker
   fixtures, rejection of `invalid/`.
8. Compatibility: `checkCompat` cases (ADR-0001 C2); protocol mismatch, unreadable protocol entries.
9. README: install, configuration (edited with Vim), `/mode status`, guarantee classes, limitations (D15, WebSocket
   and `openai-codex` coverage, advisory path policies).

### M2 — Single-session orchestration

1. Control role (§7.1), read-only mode, state store (ADR-0005 §10 items for lock, snapshots, journals, payloads,
   identifiers).
2. RPC client unit tests (ADR-0004 §3.3) without Pi.
3. Spawn sequence and handshake (ADR-0003 §3 conditions 1–10, §9 command ownership), including crash between spawn
   and PID persistence (ADR-0005 §10).
4. Dispatch transaction, acknowledgement, timeouts and reconciliation, journal view, config-hash pause: ADR-0003 §10
   (all rows).
5. Worker lifecycle and recovery: ADR-0004 §6 (process groups, `/reload`/quit/SIGHUP/SIGKILL of control, orphans,
   reaping, idle rules incl. fresh worker, cancellation outcomes, version change, RSS and startup measurements
   recorded in COMPATIBILITY.md).
6. Ownership: ADR-0006 §9 items not specific to worktree creation (session lifecycle conflicts, controller death
   while a worker owns a worktree, passive acquisition during orphan recovery, concurrent acquisition among existing
   worktrees, lock-server failure, probe tri-state, CLOEXEC check, pre-extension write enumeration).
7. Task recovery: ADR-0005 §10 terminal-evidence fixtures; **probe that `task-settled` written in `agent_settled` is
   persisted and ordered after the run's entries** (retries, continuations, compaction retries). Until it passes,
   recovery yields `unknown` for crashed running tasks.
8. Guard rails: ADR-0010 §7 (environment policy for bash and command stages, push guard against local temporary
   bare repositories incl. `pushurl`/local-path/competing-rule classification, bash-override unavailability,
   guarantee classes, `--approve` with `--no-extensions` and project packages).
9. UI: `/orch`, widget, `/inbox` (worker dialog answered from the control), `/tail`. Control text input never
   reaches the control model (mock counter 0), **including unknown or mistyped slash commands** (e.g. `/sned …`):
   the control role's `input` handler treats any `/…` text that is not an owned command as `handled` with an error.
10. `/send --mode` failure leaves no task message in the worker session.
11. **Platforms (ADR-0011):** items 1–10 pass natively on Linux **and** macOS, recorded with the run environment.
    Both lock backends pass the ADR-0011 §5 checklist (asynchronous acquisition confirmed by the kernel, K4,
    equivalent paths, a case-sensitive volume, macOS unlink/replace detection and lock-root validation, the
    lock-ownership negative controls). Process inspection passes inside the test sandbox on both platforms: decoy
    rejection, incomplete scan ⇒ quarantine, no non-child ever signalled on macOS. Filesystem-aware occupancy
    (ADR-0011 §2.6) passes for firmlinks (macOS), bind aliases of the worktree and of descendants (Linux), and deleted
    cwd ⇒ unknown. Reservations after restart follow ADR-0011 §2.7 (each failing evidence item ⇒
    `WORKSPACE_IDENTITY_UNKNOWN`). **Live-child signalling (ADR-0011 §2.4 rule 1, C8):** an unobserved `exit` event
    is not treated as proof that the pid is unreaped; every signal is preceded by re-verification. Tests cover a
    child whose exit is pending in the event loop, a simulated pid reuse (never signalled), stop/timeout/forced-stop
    group termination, and a group whose leader exited while members remain. Refusal or quarantine applies whenever
    identity cannot be established. Manual orphan recovery on macOS is an accepted v1 limitation. Static check: no
    `process.platform` outside the allowed files (ADR-0011 §2.2). Release acceptance requires native Fedora and
    native macOS runs of the release revision.

### M3 — Multiple workers and recovery

1. `maxWorkers`, queue bounds, dedupe, cancellation of queued and running tasks (confirmed vs. unknown outcomes).
2. Crash matrix with several workers: kill -9 of workers and of the control at every durable step (ADR-0005 §10
   crash injection) ⇒ no lost or duplicated task records, no automatic resend.
3. Usage ledger keyed by `(sessionId, entryId)`; rebuild twice ⇒ identical; cross-check with `get_session_stats`.
4. Corruption handling: torn tail repaired only by the lock owner; mid-file corruption ⇒ `CORRUPT`, file untouched.

### M4 — Worktrees

1. §8 rules; concurrent creation of 10 worktrees; same alias twice fails cleanly; wrong repository rejected; dirty
   worktree removal refused; static check that no code path runs `push`, `merge`, `reset --hard`, `clean`,
   `worktree remove --force`.
2. ADR-0006 §9 worktree-specific items (mixed worker/passive races on newly created worktrees; reservation lifecycle
   through creation and removal).

### M5 — Environments

ADR-0008 §4 (all items, including transitive fixed ports, generated vs. global names, collisions, indirect binds,
external file references before loading, frozen round-trip and teardown after compose-file changes, engine changes,
partial recovery, worker endpoint refresh, startable closure, volume re-creation detection) plus the representative
PostgreSQL + Redis + Kafka environment (Kafka via repository `endpointSetup`) used by a Go test through `PIORCH_EP_*`,
with two worktrees simultaneously. Reference integration scripts reject unavailable environments. Verified on Linux
(Docker Engine) and on macOS (Docker Desktop, the only supported macOS engine; ADR-0008 §2.1 amendment).

### M6 — Workflows and artifacts

ADR-0007 §11 (fingerprint cases, non-mutating final verification, quiescence with idle worker, interrupted command
stages, approvals across loop iterations, `/run resolve` restrictions, mode-config rebinding) and ADR-0009 §9
(artifact recovery, submission correlation, rejection of unsuccessful submissions, reuse resolution, semantic
validation, redaction, immutable environment evidence, repair lifecycle). The example `feature` workflow passes
static validation and runs end-to-end with mock providers and a temporary Go repository.

### M7 — Context and budgets

1. Budget enforcement per §12 (task and run limits; approximate overshoot documented; `BUDGET_EXCEEDED` outcome).
2. Measurement report: `new` vs. `reuse` on the same workflow (mock providers for correctness; one **manually
   authorized** paid run is the only exception to the no-paid-calls rule, and only if the user explicitly approves
   it at M7).

---

## 16. Test strategy

- Unit (vitest): reducers, validators, schemas, journal folding, fingerprints (temporary git repositories),
  framing, probes tri-state, redaction, prompt rendering (no `raw/` paths).
- Integration: real Pi (pinned release) with `--agent-dir <tmp>`, `--offline`, mock providers from `tools/probes`
  (enforced isolation per platform: Linux network namespace, macOS Seatbelt with preflight; egress log,
  request/frame counters, deny markers, positive controls incl. backend-specific C2, "exercised" predicates). The
  suites refuse to run without enforced isolation (ADR-0011 §2.8).
- Platform matrix (ADR-0011 §2.9): routine CI on `ubuntu-24.04` and `macos-15` runners; release acceptance on native
  Fedora and native macOS. Every result file records git revision (and dirty state), OS, architecture, Node, Pi and
  sandbox backend.
- Contract tests: fixtures in `contracts/mode-manager/v1/`, both directions; released fixture directories immutable.
- Docker tests (`test:docker`): disposable projects with prefix `piorch-test-`; teardown only of resources created by
  the test, verified by labels.
- Static checks: forbidden calls (`setModel(..., {persist`, writes to Pi config files, forbidden git/docker
  subcommands, `git push`), no credential values in logs (planted fake secrets).
- `npm run check-host-pins` and `npm run probes` before declaring support for any new Pi version.

---

## 17. Decisions

### 17.1 Resolved

| # | Decision | Source |
|---|---|---|
| U1 | control Pi owns worker lifecycles; tmux; no daemon | ADR-0004 |
| U3 | `allowManualOverride` default false | ADR-0002 |
| U6 | unsupported Pi ⇒ fail closed; opt-in untested mode is `controlled-unverified` | ADR-0001, ADR-0010 |
| U12 | WebSocket: interactive limitation; workers require SSE for `openai-codex-responses`; no strict claim until probed | ADR-0003 §4.4 |
| — | one live worker per worktree; no shared read locks; passive Pis blocked in owned worktrees | ADR-0006 |
| — | ignored files excluded by default; `GATE_MUTATED_WORKTREE` default; rerun only via `/run resolve` | ADR-0007 |
| — | Podman out of scope; writable worktree mounts by allowlist; default/local docker contexts only | ADR-0008 |
| — | `orch_submit` for all outputs; no shared run sessions; redact test/command logs | ADR-0009 |
| — | push guard on; `SSH_AUTH_SOCK` removed by default; context files follow trust with override | ADR-0010 |
| — | project-local mode config `<cwd>/.pi/mode-manager/config.json`: cwd only, explicit trust (saved decision or `--approve`), realpath containment, never in strict/orchestrated sessions | §5.2, ADR-0010 §5.2 |

### 17.2 Remaining user decisions (defaults apply unless changed; none blocks M1)

| # | Question | Default |
|---|---|---|
| U2 | workflow file format | JSON (YAML is a future enhancement) |
| U5 | worktree root and branch prefix | `~/work/worktrees`, `pi/` |
| U7 | mode for environment troubleshooting (`env-fix`) | `debug` (openai-codex, high; requires `transport: "sse"` in workers) |
| U8 | default budgets | task $5 / 60 turns; run $25 / 240 min |
| U9 | review mode tools | read-only + `git_diff` + `orch_submit` (no `bash`) |
| U11 | repository name | keep `pi-model-mode` |
| U13 | authorization to extend `tools/probes` at M1 (real-mode-manager mode, Codex SSE probe) | requested when M1 starts |

---

## 18. Blockers and pending verifications

No blocker prevents starting M1. The following must be proven before the corresponding claim or behaviour is
enabled. Until then the conservative behaviour applies.

| Item | Milestone | Conservative behaviour until verified |
|---|---|---|
| Codex SSE path (no WebSocket upgrade, deny cells) | M1 — **verified for the tested paths** (CX1–CX4) | strict claim limited to the tested paths (prompt, extension message) |
| Real mode manager passes the 23 deny cells | M1 — **verified** (R1–R22, 2 runs) | — |
| Pi 1.10.0 installed by the user (2026-12-12) | **resolved**: validated 2026-12-12 (COMPATIBILITY.md §7); pins 1.10.0; supported 1.9.1 and 1.10.0 | — |
| `task-settled` persisted and ordered after the run's entries | M2 | crashed running tasks recover as `unknown` |
| `--approve` + `--no-extensions` vs. project packages | M2 | trusted-repo workers are `controlled-unverified` |
| Abstract-socket locks not inherited by descendants (CLOEXEC) | M2 | reservations still block until reaping (no claim relies on it) |
| Pi pre-extension session writes enumerated (passive startup) | M2 | documented as limitation |
| Push-guard coverage of command-line URL forms | M2 | `unprotected` classification for anything not covered |
| Docker engine-type detection string (Podman shim) | M5 | `ENGINE_UNSUPPORTED` unless Docker Engine is positively identified |
| Native Fedora rerun of the current revision (M0, M1 incl. R23/I11–I20, feasibility probes incl. `locks-abstract`) | before claiming both platforms | Linux claims stay tied to the historical runs (COMPATIBILITY.md §8) |
| Linux isolation gap G1 (D-Bus/`systemd-run --user` from inside the netns) | before Linux release acceptance | reproduced and closed on Fedora, or documented as residual |
| macOS residual G1 (IPC outside mach-lookup) | M2 | mach-lookup allowlist in force; remaining routes listed as residual (ADR-0011 §2.8) |
| Setuid processes under another effective uid are not inspectable (both platforms) | M2 | out of scan scope; documented (ADR-0011 §2.4) |
| macOS lsof completeness and untruncated command names | M2 / M6 | incomplete ⇒ quarantine / not quiescent |
| Docker Desktop behaviour (file sharing, ownership mapping, published ports, identity string) | M5 | `ENGINE_UNSUPPORTED` until positively identified |

---

## 19. Implementation rules for the coding agent

1. Implement one milestone at a time, in order, and stop for review after each. Do not start a milestone without
   explicit authorization.
2. Use only APIs present in Pi 1.9.1 `dist/*.d.ts` and the bundled docs, as listed in the ADRs. Missing capability ⇒
   stop and report; never patch Pi.
3. TypeScript strict, ESM, functions + plain data, one state machine per concern (pure reducers + effect runners).
4. Never write Pi's `settings.json`, `auth.json`, `models.json`, `models-store.json`, or the mode config. Never call
   `setModel` with persist options.
5. Subprocesses only via `spawn`/`pi.exec` with argv arrays; never a shell string.
6. Every Pi state mutation is followed by read-back verification. Every durable write is checked (ADR-0005 §5.3).
7. No silent fallbacks. Uncertain outcomes are `unknown`, and nothing is replayed automatically.
8. Tests are offline: mock providers, fake credentials, temporary repositories/remotes, disposable Docker resources.
9. Changes to `tools/probes`, contract fixtures of released versions, or any accepted ADR require explicit approval.
10. Documentation uses Vim in editor instructions, and uses the guarantee-level terms of ADR-0010 §4.
11. OS-specific code only in `packages/orchestrator/src/platform/` (ADR-0011 §2.2); canonical paths with
    `realpathSync.native`, identity with `(dev, ino)`; never claim a platform guarantee without native evidence.
