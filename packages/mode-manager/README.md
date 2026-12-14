# pi-mode-manager

Configuration-defined engineering modes for [Pi](https://docs.pi.dev). Each mode fixes an exact provider, model,
thinking level, tool allowlist and instructions. Switching applies and **verifies** all of them; anything that
cannot be applied exactly is refused instead of being silently substituted.

Standalone: works without the orchestrator in Pi 1.9.1 or 1.10.0 on Linux and Pi 1.10.0 on macOS (supported versions are
per platform; see below).

## Guarantees and limits

| Level | What |
|---|---|
| Enforced | exact provider/model/thinking/tool application with read-back verification; no fallback model or provider; no clamped thinking levels; prompts and provider requests denied while initializing, switching, or blocked |
| Enforced | tool allowlist (active set, prompt tool list, and a `tool_call` gate that also covers nested calls) |
| Verified scope | request blocking proven for 23 request paths over HTTP/SSE (Linux: Pi **1.9.1 and 1.10.0**; macOS: Pi **1.10.0**), and for `openai-codex` over SSE on the tested paths (see `docs/COMPATIBILITY.md`) |
| Guard rail | path policies on Pi's file tools (advisory when `bash` is allowed) |
| Not provided | containment of `bash`; blocking of model calls made directly by **other extensions** (interactive sessions with other extensions are best-effort); WebSocket transports (`openai-codex` with `transport` ≠ `"sse"`) |

The extension never writes Pi's `settings.json`, `auth.json`, `models.json`, or your mode configuration. It never
contacts a provider to "test" credentials: "credentials configured" only means Pi has them.

## Install

Requires a Pi version validated natively on your platform with the full compatibility suite: **Linux: 1.9.1 or 1.10.0; macOS: 1.10.0** (Pi 1.9.1 on macOS is unverified). Other version/platform combinations are refused with an actionable error (`PI_UNSUPPORTED`). For testing only,
`PI_HARNESS_ALLOW_UNTESTED_PI=1` runs capability checks only, and guarantees are then reported as unverified.

Try it for one session without installing:

```bash
pi -e /path/to/pi-model-mode/packages/mode-manager
```

Install for all sessions (writes the package entry to `~/.pi/agent/settings.json`):

```bash
pi install /path/to/pi-model-mode/packages/mode-manager
```

## Configure

The configuration lives at `~/.pi/agent/mode-manager.json`, or at the path given by `--mode-config <path>` or
`PI_MODE_MANAGER_CONFIG`. Start from the example:

```bash
cp examples/mode-manager.json ~/.pi/agent/mode-manager.json
mkdir -p ~/.pi/agent/prompts && cp examples/prompts/*.md ~/.pi/agent/prompts/
vim ~/.pi/agent/mode-manager.json
```

Prompt files are resolved relative to the configuration file (`prompts/plan.md` →
`~/.pi/agent/prompts/plan.md`).

Lookup order: `--mode-config`, `PI_MODE_MANAGER_CONFIG`, the project config `<cwd>/.pi/mode-manager/config.json`,
`~/.pi/agent/mode-manager.json`. The project config:

- is looked up in the working directory only (not in parent directories);
- is used only for an **explicitly trusted** project: save a trust decision with `/trust` (then restart Pi), or start
  Pi with `--approve` (as Pi itself parses it: `--name --approve` names the session and does not approve). Pi trusts folders without Pi settings or extensions automatically; that implicit trust is not
  enough. An untrusted project config is ignored with a notice, and `/mode status` shows it;
- and all its `promptFile`s must stay inside `.pi/mode-manager/` (checked after resolving symlinks);
- is never used with `--mode-strict` or `--mode-protocol` (orchestrated workers always get `--mode-config`);
- if invalid, blocks the session (`CONFIG_INVALID`) instead of falling back to the global file.

A configuration file that exists but cannot be read (permission denied, symlink loop, dangling symlink) blocks the
session (`CONFIG_INVALID`) at every location; only a genuinely missing file lets the lookup continue.

Rules worth knowing:

- `thinkingLevel` must be supported by the model (for example `deepseek-v4-pro` supports only `off`, `high`, `max`).
  Unsupported levels are rejected, never clamped.
- `tools` is required for every mode. `optionalTools` may be absent from Pi (e.g. orchestrator tools).
- `allowManualOverride` defaults to `false`: `/model`, `Ctrl+P` or thinking changes block the session
  (`BLOCKED(DRIFT)`) until `/mode <id>`. With `true`, such changes enter an explicit `UNMANAGED` state with no mode
  label and no tool widening.
- An explicitly configured path that does not exist is an error, never a fallback. Without any configuration file
  (and without `--mode-strict` or `--mode-protocol`) the extension is `DISABLED` and makes no guarantees.
- `/mode reload` reloads modes, prompts and policies. Any change re-applies the active mode (verified); if that
  fails, the previous configuration stays active, unless it is a project config that is no longer trusted (then the
  session is `BLOCKED`). In `DISABLED` (no configuration at startup) `/mode reload` is refused: run Pi's `/reload`.
- Shortcut changes require Pi's `/reload`. After Pi's `/reload`
  to a configuration without any shortcut, Pi may keep consuming the previously bound key (it has no effect).

## Use

| Input | Effect |
|---|---|
| `/mode` or `Alt+M` | select a mode |
| `/mode <id>` | switch (refused while the agent is busy) |
| `Alt+N` | next mode in `cycleOrder` |
| `/mode list` | modes and their validation status |
| `/mode status` | state, expected vs. actual configuration, guarantee class, verified scope |
| `/mode reload` | re-read the configuration |
| `/mode off` | leave managed mode (only with `allowManualOverride: true`) |

Status line: `◆ plan · anthropic/claude-opus-5-5 · high`, `⛔ BLOCKED: <code>`, `… TRANSITIONING`, or
`UNMANAGED · provider/model`.

## Manual test (no paid requests)

Use a throwaway agent directory with a local mock or an offline model so your real settings are untouched:

```bash
export TMPAGENT=$(mktemp -d)
cp examples/mode-manager.json "$TMPAGENT/mode-manager.json"   # or a config pointing at a local model
pi --agent-dir "$TMPAGENT" -e ./packages/mode-manager --offline
```

Then check:

1. `/mode status` shows `READY` and the expected model and thinking level (or `BLOCKED` with a remedy if the agent
   directory has no credentials: no request is sent).
2. `/model` to another model → status `BLOCKED (DRIFT)`; typing a prompt is refused.
3. `/mode plan` → `READY` again.

## Flags (used by the orchestrator)

`--agent-mode <id>`, `--mode-strict`, `--mode-config <path>`, `--mode-deny-tools <a,b>`, `--mode-protocol <n>`,
`--mode-instance <nonce>`. With `--mode-protocol` the extension writes a `mode-manager.hello` session entry after
initialization. Protocol v1 is specified in `docs/adr/0003-extension-integration-contract.md`.

## Test-only environment variables

`PI_MODE_MANAGER_TEST_HOOKS=1` enables `PI_MODE_MANAGER_TEST_HOLD`, `PI_MODE_MANAGER_TEST_FAIL` and
`PI_MODE_MANAGER_TEST_INIT_HOLD_MS`, used by the compatibility suite to hold or fail a transition step. Without
`PI_MODE_MANAGER_TEST_HOOKS=1` they are ignored. Never set them in normal use.
