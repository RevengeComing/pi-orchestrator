# ADR-0010: Worker trust model; enforced guarantees vs. guard rails vs. non-goals

- Status: **Accepted** (revision 3, final; approved 2026-12-11 with decisions T1–T3 and corrections G1–G5)
- Date: 2026-12-11
- Amended 2026-12-14 by ADR-0011: personal Linux or macOS workstation (§1); Docker Desktop wording (§3); platform isolation options (§5.9).
- Revision 2 changes: explicit threat model and capability table for same-user agents; guarantee classes aligned
  with ADR-0002 §6.1; extension, MCP and project-trust rules verified against Pi 1.9.1 docs; context files as
  untrusted input; environment scrubbing at two levels (worker process, per bash command); optional git push guard;
  Docker-group exposure; secrets alignment with ADR-0008/0009; future isolation options.
- Revision 3 changes: decisions T1–T3; push-guard coverage inspection and limits (G1); required guard rails
  fail readiness unless explicitly disabled (G2); guarantee class from the effective loading configuration (G3);
  one environment policy for worker bash and command stages, with per-repository exceptions (G4); verification
  without real credentials or remotes (G5).

## 1. Context

- The harness runs on a personal Fedora workstation as the user. There is **no OS sandbox in v1**: a worker agent
  with the `bash` tool has the user's full privileges.
- Verified Pi 1.9.1 facts (docs/security.md, docs/configuration.md):
  - project `.pi/` resources (settings, extensions, skills, prompts, `SYSTEM.md`, `mcp.json`, project packages)
    load only with project trust; `--approve`/`--no-approve` override per run;
  - **context files (`AGENTS.md`, `CLAUDE.md`, overrides) load regardless of trust**, from the agent directory, the
    working directory, and its parents. They must be treated as untrusted input;
  - `--no-extensions` disables extension discovery (including built-in `codemode`/MCP); explicit `-e` paths still
    load (M0 P7);
  - Pi documents prompt injection from untrusted content and the lack of a built-in sandbox as outside its security
    boundary.
- Approved constraints: ADR-0002 (model and tool enforcement, guarantee classes), ADR-0004 W5 (process groups do not
  contain everything), ADR-0008 §2.9 and ADR-0009 §7 (secrets are protected from other users, not from same-user
  agents).


**Amendment 2026-12-14 (ADR-0011).** "Personal Fedora workstation" reads "personal Linux or macOS workstation". The
absence of an OS sandbox applies to both. The macOS Seatbelt profile of ADR-0011 §2.8 is test infrastructure only
and is not a worker sandbox.

## 2. Threat model

| Considered | Not considered (non-goals for v1) |
|---|---|
| model mistakes and misunderstandings | a malicious local user, or malware already running as the user |
| prompt injection through repository content, context files, issue text, test output, dependencies | kernel or container escapes |
| accidental use of the wrong model or provider (ADR-0002) | arbitrary malicious Pi extensions deliberately installed by the user |
| accidental production access through inherited credentials | network-level exfiltration prevention |
| accidental pushes, deletions, or cross-worktree edits | guaranteeing correctness of generated code |

## 3. What a same-user agent with `bash` can do (not prevented in v1)

- read `~/.pi/agent/auth.json` (API keys, OAuth tokens), `~/.ssh`, `~/.aws`, `~/.kube`, browser profiles, and every
  file in `stateDir` (raw logs, normalized compose config with inlined env files);
- modify any file the user can modify, including other worktrees and the main checkout;
- open network connections to any host, including sending source code to services other than the configured model
  providers;
- run `git push`, `gh`, cloud CLIs, and `kubectl` if credentials are reachable;
- run Docker commands. **If the user is in the `docker` group, that is root-equivalent on the host**: privileged
  containers, host mounts. Rootless Docker limits this to the user's own privileges.


**Amendment 2026-12-14 (ADR-0011 §2.7).** With Docker Desktop on macOS, Docker access gives root inside the
Desktop VM plus read/write access to the shared host paths (default `/Users`). That is not root on the host, but it
is still far beyond the worker's intended reach. The same "not prevented" statement applies.

## 4. Guarantee levels

| Level | Item | Basis |
|---|---|---|
| **Enforced** (within the stated scope) | Pi model requests in controlled workers use only the configured provider, model, endpoint and thinking level; requests are denied in non-ready states (proven paths only) | ADR-0002, `docs/COMPATIBILITY.md` |
| Enforced | Pi tool calls outside the mode's allowlist are blocked (`setActiveTools`, `selectedTools` filtering, `tool_call` gate incl. nested calls) | ADR-0002 §6, M0 P9/P10 |
| Enforced | The orchestrator's own deterministic operations never push, merge, deploy, prune, force-remove worktrees, or remove unverified resources | ADRs 0004–0008 |
| Enforced (cooperative) | session and worktree ownership among cooperating Pi processes | ADR-0006 |
| **Guard rail** (reduces accidents; bypassable by the agent) | environment scrubbing (§5.4); git push guard (§5.5, on by default); path policies on Pi file tools; redaction of agent-facing logs; `--no-approve` for untrusted repos; production-name heuristics in `envDeny` | this ADR |
| **Not provided** | containment of `bash` (filesystem, network, credentials, Docker); protection against prompt injection; protection of secrets from same-user agents | §3 |

Documentation, `/mode status`, and `/orch` must use these levels. A guard rail is never described as a security
boundary.

## 5. Decisions

### 5.1 Extensions and MCP in workers

- Workers start with `--no-extensions -e <mode-manager> -e <orchestrator>` plus `worker.extensions` from the user's
  orchestrator config (never from repositories).
- **Guarantee class**: with no additional extensions, the worker is a *controlled worker* (ADR-0002 §6.1). With any
  additional extension, it is reported as *controlled with extensions*: the model-request guarantee then excludes
  model calls made directly by those extensions (M0 D15), and those extensions run with full user privileges.
- Built-in MCP and codemode stay disabled unless listed (`-e builtin:mcp`). MCP servers are separate processes with
  their own access, and their tools remain subject to the mode's tool allowlist.

### 5.2 Project trust and context files (T3)

- **Two independent repository settings**:
  - `trusted` (default `false`) controls project `.pi` resources: settings, extensions, skills, prompts,
    `SYSTEM.md`, MCP servers, packages. `false` ⇒ `--no-approve`; `true` ⇒ `--approve`.
  - `contextFiles` (default: equal to `trusted`) controls `AGENTS.md`/`CLAUDE.md` loading. `false` ⇒
    `--no-context-files`. An explicit per-repository value overrides the default in either direction, so
    context files can be enabled for an untrusted repository, or disabled for a trusted one, without changing
    trust.
- Context files are untrusted input even when enabled.
- **Amendment 2026-12-13 (project-local mode configuration).** pi-mode-manager may read
  `<cwd>/.pi/mode-manager/config.json` (spec §5.2). That file selects providers, models and policy, so it is a
  repository resource and must not be taken from an unapproved repository:
  - Pi grants trust **implicitly** to directories without Pi trust-requiring resources (verified in Pi 1.9.1 and
    1.10.0: `trustStore.get(cwd) ?? !hasTrustRequiringProjectResources(cwd)`), and `.pi/mode-manager/` is not such a
    resource. `ctx.isProjectTrusted()` alone is therefore not evidence of approval.
  - The project config is used only with `ctx.isProjectTrusted()` **and** an explicit approval: a saved affirmative
    decision in Pi's trust store (`/trust`, nearest entry) or `--approve`/`-a` as parsed by Pi's own `parseArgs`
    (an option value such as `--name --approve` is not approval; ambiguous command lines never grant trust).
    Session-only trust is not accepted until its provenance is observable through Pi's API.
  - The config and its prompt files must resolve (realpath) inside `<cwd>/.pi/mode-manager/`; failed
    canonicalization or an inaccessible entry blocks instead of falling back.
  - Project activation (including manual recovery) and restoration require a fresh authorized lookup selecting
    the same project path. Deletion, source switching, missing authorization callbacks and lookup errors do not
    authorize restoration. These are activation checks, not continuous monitoring of trust revocation.
  - Strict and orchestrated sessions never consult it; workers always receive `--mode-config` (ADR-0003 §8). This is
    independent of the worker `trusted` setting above.
- `worker.noSkills` / per-repo `skills: false` passes `--no-skills`.

### 5.3 Guarantee class from the effective configuration (G3)

The class is computed from the **effective** launch configuration and recorded in the worker record and in
`/orch`:

| Effective configuration | Class |
|---|---|
| supported Pi version, `--no-extensions`, only the two harness extensions, `--no-approve` | `controlled` |
| as above but `--approve` (trusted repository) | `controlled-unverified` until M2 verifies that `--no-extensions` also suppresses project-package extensions under `--approve`; afterwards `controlled` or `controlled-with-extensions` per the result |
| any additional `-e` extension or `builtin:` extension | `controlled-with-extensions` (model calls by those extensions excluded, M0 D15) |
| `PI_HARNESS_ALLOW_UNTESTED_PI=1` in effect | `controlled-unverified` regardless of the above: enforcement claims are shown as unverified, never as verified |
| a required guard rail disabled by configuration (§5.6) | the class gets the suffix `-guardrails-reduced` |

### 5.4 Environment policy (G4; one function for worker bash and command stages)

`commandEnv(repoProfile)` is computed by one function and used for **every subprocess that runs repository code**:
worker `bash` tool commands (via the `bash` override, §5.6) and orchestrator command stages (ADR-0007 §6),
including environment setup commands (ADR-0008).

1. Start from the controller's environment minus `envDeny` patterns. Defaults: `AWS_*`, `GOOGLE_*`, `GCP_*`,
   `CLOUDSDK_*`, `AZURE_*`, `KUBECONFIG`, `VAULT_*`, `DOCKER_HOST`, `DOCKER_CONTEXT`, `DATABASE_URL`,
   `*_DATABASE_URL`, `*PROD*`, `GH_TOKEN`, `GITHUB_TOKEN`, `GITLAB_TOKEN`, `NPM_TOKEN`, `PYPI_TOKEN`, all Git config
   injection variables (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_*`, `GIT_CONFIG_VALUE_*`, `GIT_CONFIG_PARAMETERS`,
   `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_NOSYSTEM`).
2. Remove model-provider credential variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, and
   provider env names from Pi's provider registry where available). The **Pi worker process** keeps the provider
   credentials it needs; only subprocess environments lose them.
3. `SSH_AUTH_SOCK` is removed unless the repository profile sets `allowSshAgent: true` (T2).
4. Add per-repository exceptions from `envAllow` (explicit variable names; never patterns that re-enable whole
   families), applied after steps 1–3 for that repository only. Global defaults are never weakened.
5. Add orchestrator variables (`PIORCH_*`, ADR-0008 §2.8) and the push-guard variables (§5.5).

Values are never logged. Logs and diagnostics list variable **names** only.

### 5.5 Git push guard (T1: on by default; G1: limits)

- **Mechanism**: per-command Git configuration through environment variables (`GIT_CONFIG_COUNT`,
  `GIT_CONFIG_KEY_n`, `GIT_CONFIG_VALUE_n`) adding `url.piorch-no-push://.pushInsteadOf` for the prefixes `https://`,
  `http://`, `ssh://`, `git://`, `git@`, `file://`. Inherited Git config injection variables are removed first
  (§5.4 step 1), so ours are the only ones.
- **Known limits** (`pushInsteadOf` does not apply to them, or cannot match them):
  1. explicit `remote.<name>.pushurl` values (verified by the user: not rewritten);
  2. remotes given as local filesystem paths (`../repo.git`, `/srv/repo.git`), which no URL prefix matches;
  3. competing `url.<x>.pushInsteadOf` / `insteadOf` rules in the user's or repository's Git configuration (the
     longest match wins, so a more specific existing rule can take precedence);
  4. URLs typed explicitly in a command line and other forms not covered by the prefixes (to be characterized in M2);
  5. deliberate bypass (`git -c`, unsetting variables, other tools).
- **Coverage inspection**: before a worker becomes ready and before each command stage, the controller inspects the
  worktree's effective Git configuration read-only (`git config --get-regexp '^remote\..*\.(url|pushurl)$'`,
  `git config --get-regexp '^url\..*\.(pushinsteadof|insteadof)$'`, including includes) and classifies:
  - `protected`: every remote has no `pushurl`, a URL matching a guarded prefix, and no competing rewrite rule that
    would win;
  - `unprotected:<reasons>`: any `pushurl`, a local-path remote, or a competing rule.
- **Policy**: `unprotected` ⇒ worker readiness is refused (`PUSH_GUARD_UNPROTECTED`, with the reasons and remotes
  listed) unless the repository profile sets `pushGuard: "accept-unprotected"`. That setting makes the class
  `-guardrails-reduced` (§5.3) and shows the reasons in `/orch`. `pushGuard: "off"` disables the guard explicitly,
  with the same downgrade.
- It remains a **bypassable guard rail**, not command filtering. No shell-command parsing is added. The orchestrator
  itself never pushes.

### 5.6 Bash override availability (G2)

- Endpoint injection (ADR-0008 §2.8), subprocess credential scrubbing (§5.4) and the push guard (§5.5) all depend
  on the worker role overriding `bash` with `createBashTool(cwd, { spawnHook })`.
- At worker startup the worker role checks this capability and records it in the handshake entry
  `orchestrator.guardrails` (ADR-0003 §3 condition 10):
  `{protocol:1, instanceId, bashOverride: bool, credentialScrub: bool, pushGuard: "protected"|"unprotected"|"off",
  sshAgent: "removed"|"kept", contextFiles: bool, trusted: bool}`.
- If the override cannot be installed, **readiness is refused** (`GUARDRAIL_UNAVAILABLE`). A worker never silently
  runs an unrestricted `bash`. The only alternative is an explicit configuration decision
  (`guardRails.allowUnavailable: true` in the repository profile), which starts the worker with the guard rails off,
  the class `-guardrails-reduced`, a visible status warning, and workers restarted on every endpoint change
  (ADR-0008 §2.8).
- A worker restart restores endpoints but **not** scrubbing or the push guard. Restarts are therefore never used as a
  substitute for an unavailable override.

### 5.7 Destructive operations

- Orchestrator operations that delete or stop things (workspace removal, environment teardown, orphan stop,
  workspace release) are explicit user commands with ownership verification (ADRs 0004–0008).
- Agent `bash` commands are not filtered. There is no regex filtering and no interactive approval in unattended
  workers. Mitigations are recoverability: one worktree per task, git history, preserved environments, no automatic
  cleanup.

### 5.8 Path policies

Path policies constrain only Pi's `read/write/edit/grep/find/ls` arguments. If a mode allows `bash`, validation
output and `/mode status` state "path policy is advisory: bash is enabled".

### 5.9 Future isolation (out of scope for v1)

Running workers under bubblewrap, rootless Podman, or a separate UID with only the worktree mounted would turn
several guard rails into boundaries (filesystem, credentials, Docker). It requires a separate ADR. The current
design keeps the worker spawn in one place (ADR-0004 §3.2) so a wrapper can be added later. No OS sandbox, separate
UID, network sandbox, daemon, database, regex shell filtering, or other security infrastructure is part of v1.


**Amendment 2026-12-14 (ADR-0011).** Future worker isolation options per platform: bubblewrap or rootless Podman on
Linux; Seatbelt profiles or a separate user on macOS. Each needs its own ADR. None is part of v1.

## 6. Consequences

- Users get an accurate picture: enforced model and tool routing within Pi, cooperative ownership, deterministic
  orchestrator operations, and clearly labelled guard rails around an unsandboxed shell.
- Some workflows need adjustments when guard rails are on (private Go modules over SSH without `SSH_AUTH_SOCK`,
  intentional pushes from inside an agent).

## 7. Verification (all with fake credentials, mock providers, temporary repositories and remotes, and isolated environments; no real provider authentication, paid calls, production access, or pushes to real remotes; G5)

- M2: workers launched with no extra extensions report *controlled worker*; with one extra extension they report
  *controlled with extensions*; `--no-approve` ignores a project `.pi/settings.json` and `.pi/extensions`; behaviour
  of `--approve` with `--no-extensions` and project packages recorded in `COMPATIBILITY.md`.
- M2: a worker bash command and a command stage both lack `envDeny` variables, provider key variables (fake values
  planted), Git config injection variables, and `SSH_AUTH_SOCK`; with `allowSshAgent: true` and `envAllow` the
  listed variables are present for that repository only; the Pi process still authenticates against the mock
  provider; no log contains a planted value.
- M2 (local temporary bare repositories only): `git push` over `file://`, `https://` (unreachable local mock
  remote), and `ssh://`-style URLs fails with the rewritten-URL error; a remote with explicit `pushurl`, a
  local-path remote, and a competing `pushInsteadOf` rule are each classified `unprotected` and refuse readiness
  unless `accept-unprotected`; the orchestrator never invokes `git push` (static source check).
- M2: simulated unavailable `bash` override ⇒ `GUARDRAIL_UNAVAILABLE`; with `allowUnavailable` ⇒ class suffix
  `-guardrails-reduced` and visible warning.
- M2: guarantee class computed for each row of §5.3 (including `--approve` and `PI_HARNESS_ALLOW_UNTESTED_PI`).
- M1: path-policy advisory text appears whenever `bash` is allowed.
- Documentation review: every guarantee statement in README, `/mode status`, and `/orch` uses the levels of §4.

## 8. Decisions on review (2026-12-11)

- **T1** Git push guard enabled by default (with the coverage inspection and limits of §5.5).
- **T2** `SSH_AUTH_SOCK` removed by default; per-repository `allowSshAgent: true` opt-in.
- **T3** Context files disabled by default for untrusted repositories, enabled for trusted ones, explicit
  per-repository override; independent of project-resource trust.
