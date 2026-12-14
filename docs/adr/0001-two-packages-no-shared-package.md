# ADR-0001: Two independently installable packages, no shared package

- Status: **Accepted** (approved in principle with clarifications C1–C6, incorporated below)
- Date: 2026-12-11
- Amended 2026-12-14 by ADR-0011 (Linux and macOS first-class): C2 platform gate; compatibility claims per platform.
- Pi version verified: 1.9.1

## Context

The RFC asks for `pi-mode-manager` and `pi-orchestrator`, with an optional `shared` package. Pi packages load
with **separate module roots** (docs/packages.md: "Installed packages load with separate module roots. Do not rely on
two packages sharing one dependency instance"). A shared runtime package would be duplicated per consumer and
cannot carry shared state anyway.

## Decision

- One npm-workspaces monorepo with exactly two Pi packages: `packages/mode-manager` and `packages/orchestrator`.
- No `packages/shared`. The integration contract is a versioned **wire protocol** (CLI flags, slash command,
  custom session entries delivered via RPC `entry_appended` events and `get_entries`, and RPC `get_state` for
  model/thinking only). See ADR-0003 and `IMPLEMENTATION_SPEC.md` §5.7, §5.8, §14.
- Each package keeps its own copy of the protocol types it needs. Versioned contract fixtures live in
  `contracts/` at the repository root (test data only, never installed, never imported at runtime).
- The mode manager never imports, detects or depends on the orchestrator.

## Clarifications

### C1. Host dependency pinning (verified against the installed release)

Versions read from `~/.pi/agent/install/releases/1.9.1/node_modules/*/package.json` and the `dependencies` of
`@earendil-works/pi-coding-agent@1.9.1`:

| Package | Pinned devDependency | Note |
|---|---|---|
| `@earendil-works/pi-coding-agent` | `1.9.1` | host |
| `@earendil-works/pi-ai` | `1.9.1` | host; used for `getSupportedThinkingLevels` (`/models`) and faux provider in tests |
| `@earendil-works/pi-tui` | `1.9.1` | host; UI components |
| `@earendil-works/pi-agent-core` | `1.9.1` | host; only if types are imported |
| `typebox` | **`1.3.27`** | host-provided, **independent version line**, not Pi's version |

Rules:
- `devDependencies` use exact versions (no `^`/`~`) equal to what the targeted Pi release ships.
- `peerDependencies` use `"*"` as required by docs/packages.md; Pi maps these imports to its own copies.
  Compatibility is enforced at runtime (C2), not by npm ranges.
- Host packages are never in `dependencies`.
- `tools/check-host-pins.mjs` (run in `npm test`) reads the installed Pi release's `package.json` (path from
  `PI_RELEASE_DIR` or the `pi` launcher's `install/current-version`) and fails if any pin differs from the version
  Pi ships. Upgrading Pi therefore means: bump pins, rerun M0 probes, update `SUPPORTED_PI_VERSIONS`.

### C2. Runtime compatibility checks

Each package runs a compatibility check before doing anything else (mode manager: in the factory and again at
`session_start`; orchestrator: control-role startup and before each worker spawn).

1. **Version gate:** `VERSION` from `@earendil-works/pi-coding-agent` must be in the package's
   `SUPPORTED_PI_VERSIONS` (exact list, initially `["1.9.1"]`). An untested version is allowed only with the
   explicit opt-in env var `PI_HARNESS_ALLOW_UNTESTED_PI=1`, and then capability checks (2) must still pass.
2. **Capability probes** (feature detection, no side effects):
   - mode manager: `typeof` checks for `pi.setModel`, `pi.getThinkingLevel`, `pi.setThinkingLevel`,
     `pi.getActiveTools`, `pi.setActiveTools`, `pi.getAllTools`, `pi.appendEntry`, `pi.registerFlag`,
     `pi.getFlag`, `pi.events.emit`; at `session_start`: `ctx.modelRegistry.find`,
     `ctx.modelRegistry.hasConfiguredAuth`, `ctx.isIdle`, `ctx.hasPendingMessages`, `ctx.abort`,
     `ctx.sessionManager.getBranch`; dynamic `import("@earendil-works/pi-ai/models")` exposes
     `getSupportedThinkingLevels`.
   - orchestrator (worker Pi, before trusting it): `pi --version` output parses and is supported; RPC `get_state`,
     `get_entries`, `get_commands` succeed (a `success:false` "unknown command" response means the capability is
     missing); `get_commands` contains `mode` with `source:"extension"` whose `sourceInfo.path` resolves inside the
     configured mode-manager package; worker hello entry (ADR-0003) reports the same Pi version.
3. **Failure behaviour:** never "try anyway".
   - mode manager: state `BLOCKED(PI_UNSUPPORTED | PI_CAPABILITY_MISSING)` (ADR-0002 §3); the `input` gate
     rejects prompts; `/mode status` shows the error.
   - orchestrator: refuses to spawn workers / marks session `start_failed`.
   - Every error is actionable and names: detected version, supported versions, the missing capability, and the
     remedy, e.g.:
     `pi-mode-manager: Pi 1.10.0 is not a tested version (tested: 1.9.1). Install a mode-manager release that
     supports 1.10.0, or keep Pi at a tested version, or set PI_HARNESS_ALLOW_UNTESTED_PI=1 to run with
     capability checks only.`
   - Pi 1.9.1's `pi update` has no option to install a specific version (verified with `pi update --help`).
     The documentation must therefore say: do not run `pi update` / `pi update --all` until a harness release
     lists the new version. Rolling back to a previous managed release is an M0 investigation item
     (`~/.pi/agent/install/releases/` + `install/current-version`); no rollback procedure is documented until verified.

Event names cannot be feature-detected (`pi.on` accepts any string), so event semantics are covered by the version
gate plus M0 probes, not by runtime detection.


**Amendment 2026-12-14 (ADR-0011 §2.1, §2.9).** Compatibility claims are **per platform** (Linux, macOS). The
orchestrator's C2 checks additionally reject any other platform with `PLATFORM_UNSUPPORTED`; the mode manager has no
platform gate. A Pi version is "supported" on a platform only with native evidence on that platform, and the runtime gate is
per platform (`SUPPORTED_PI_VERSIONS_BY_PLATFORM`: Linux 1.9.1 and 1.10.0, macOS 1.10.0; Pi 1.9.1 on macOS is
unverified and refused unless `PI_HARNESS_ALLOW_UNTESTED_PI=1`); the Node
version Pi runs on is recorded with each evidence run (the Pi installer did not install `pi-node` on the macOS host,
so Pi ran on system Node 24.12 there).

### C3. Incompatible wire protocol versions fail closed

- Protocol versions are integers. **Exact match** is required; there is no "best effort" or downgrade.
- Readers validate every contract record with a strict schema (`additionalProperties: false`). Any field addition,
  removal, or semantic change requires a protocol bump. Unknown `customType`s from other extensions are ignored;
  unknown versions of *our* `customType`s are errors.
- Negotiation: the orchestrator starts workers with `--mode-protocol <n>` and a per-launch `--mode-instance`. The
  mode manager appends a `mode-manager.hello` entry (schema and acceptance rules: ADR-0003 §3) that echoes the
  instance id and reports protocol support and the initialization result.
  - requested ∉ supported ⇒ hello `init.state: "BLOCKED"`, code `PROTOCOL_UNSUPPORTED`.
  - orchestrator receives a hello that is BLOCKED, for another instance, for a protocol it does not support, or
    **no matching hello within the handshake timeout** ⇒ stops the worker; session `start_failed` with the reason. The timeout case matters because
    Pi 1.9.1 only prints `Error: Unknown option` for unknown flags and continues with exit code 0 (verified), so a
    missing mode manager is detected only by the absent hello.
- After negotiation, any contract record with a different `protocol` value ⇒ orchestrator quarantines the worker
  (aborts, stops dispatch, requires user action).
- Restoring mode state from session history: the mode manager reads only entries whose `protocol` is in its
  explicit `readableProtocols` list. An unreadable entry ⇒ `BLOCKED(PROTOCOL_UNREADABLE_ENTRY)`
  (no silent fallback to `defaultMode`). Remedy is printed: start a new session or use `/mode <id>` explicitly,
  which writes a fresh entry in the current protocol.

### C4. What `get_state` can and cannot provide (verified)

`RpcSessionState` in Pi 1.9.1 (`dist/modes/rpc/rpc-types.d.ts`) has exactly: `model, thinkingLevel, isStreaming,
isCompacting, steeringMode, followUpMode, sessionFile, sessionId, sessionName, autoCompactionEnabled,
messageCount, pendingMessageCount`. Extensions cannot extend it. It does **not** contain custom entries, mode
metadata, or the active tool set. There is **no** RPC command returning active tools.

Therefore:
- Mode metadata is delivered through custom entries: live via the RPC `entry_appended` event (documented in
  docs/json.md, emitted by `pi.appendEntry`), and on recovery via `get_entries` (returns all session entries,
  including `custom`, across all branches; the reader must walk `parentId` from `leafId` to restrict to the active
  branch).
- `get_state` is used only for independent verification of `model` (provider + id), `thinkingLevel`, `sessionId`,
  `sessionFile`, and `isStreaming`.
- The active tool set is **self-reported** by the mode manager (`applied.tools` in the transition entry) and cannot
  be independently verified over RPC in 1.9.1. This is a documented limitation; the worker-side `tool_call` gate is
  the enforcement point.
- Status-bar text (`setStatus` → `extension_ui_request`) may be displayed but is never used as state.

### C5. Versioned contract fixtures, tested in both directions

```text
contracts/mode-manager/
├── v1/
│   ├── worker-to-orchestrator/     # produced by mode manager, consumed by orchestrator
│   │   ├── hello.ok.json
│   │   ├── hello.blocked.json
│   │   ├── hello.protocol-unsupported.json
│   │   ├── hello.stale-instance.json
│   │   ├── transition.fail.duplicate-request.json
│   │   ├── transition.ok.json
│   │   ├── transition.fail.agent-busy.json
│   │   ├── transition.fail.model-not-found.json
│   │   ├── transition.fail.verify.json
│   │   ├── unmanaged.external-model-change.json
│   │   └── tool-drift.extra-and-missing.json
│   ├── orchestrator-to-worker/     # produced by orchestrator, consumed by mode manager
│   │   ├── argv.start.json         # flags: --agent-mode, --mode-strict, --mode-protocol, --mode-instance, --mode-config
│   │   └── command.switch.json     # "/mode <id> --request <token>"
│   ├── config-hash/                # config + prompt files → expected hash (ADR-0002 §8), both packages
│   ├── get-commands/               # samples: owned, missing, mode:1/mode:2, foreign path
│   ├── sequences/                  # scripted RPC response/event orders for ADR-0003 §10
│   └── invalid/                    # must be rejected by both sides
│       ├── transition.extra-field.json
│       ├── transition.protocol-2.json
│       └── hello.missing-field.json
└── README.md                       # rules: released versions are immutable; new version = new directory
```

Tests:
- Producer tests (mode manager): emitted entries, after normalising `at`/`requestToken`, equal the
  `worker-to-orchestrator` fixtures byte-for-byte (canonical JSON).
- Consumer tests (orchestrator): every `worker-to-orchestrator` fixture parses to the expected typed value; every
  `invalid` fixture is rejected with the expected error code.
- Reverse direction: orchestrator's argv/command builders produce exactly the `orchestrator-to-worker` fixtures;
  the mode manager's flag/argument parser accepts them and rejects malformed variants.
- When v2 exists, both packages run the v1 fixtures to prove they **reject** v1 unless `readableProtocols` lists it.
- Fixtures under a released version directory are immutable (CI compares against git history).

### C6. Date corrected to 2026-12-11.

## Consequences

- Each package installs alone (`pi install ./packages/mode-manager`).
- Pi upgrades are explicit events: pins, supported-version lists, probes, fixtures.
- Small type duplication is accepted instead of a third package.
- The orchestrator cannot independently verify a worker's active tools over RPC (C4).
