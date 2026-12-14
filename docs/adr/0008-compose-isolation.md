# ADR-0008: Docker Compose environments: validated inputs, generated overrides, Docker-assigned ports, verified ownership

- Status: **Accepted** (revision 3, final; approved 2026-12-11 with decisions E1–E3 and corrections C1–C8;
  clarifications R1–R3 applied 2026-12-11)
- Date: 2026-12-11
- Amended 2026-12-14 by ADR-0011: macOS with Docker Desktop is supported (§2.1); verification per platform (§4).
- Verified locally: Docker Engine 28.1.1, Compose v2.35.1, Fedora 40; context `default` →
  `unix:///var/run/docker.sock`; `DOCKER_HOST` unset
- Scope: trusted local development repositories. No Podman, Kubernetes, remote engines, network sandbox, or general
  container management.

## 1. Context

Several worktrees of one service need separate PostgreSQL/Redis/Kafka instances. A Compose project name alone does
not isolate host ports, fixed names, shared volumes or networks, shared image tags, bind mounts (direct or
indirect), or the engine Compose talks to. Cleanup must touch only resources this orchestrator created. Failed
environments are preserved.

### 1.1 Verified Compose 2.35.1 behaviour (2026-12-11, throwaway files in `/tmp`)

| # | Observation | Consequence |
|---|---|---|
| V1 | `config --format json` adds `name: "<project>_<key>"` to project-scoped volumes and networks that had no explicit name (e.g. `data` → `piorch-t1_data`), and adds the implicit `default` network | a `name` field in normalized JSON is **not** evidence of a global name (§2.4) |
| V2 | volumes and networks that are declared but unused (including `external: true` and explicit `name:`) are **omitted** from the normalized output | declaration-level checks must run on the raw files (§2.3) |
| V3 | `env_file: [../ext/outside.env]` was **read during config loading** and inlined into `environment` | configuration loading itself reads external files; paths must be checked before Compose runs, and normalized JSON may contain secrets |
| V4 | `include: [../ext/other.yml]` silently added a service from outside the worktree (with a fixed `6379:6379` port) | includes are checked before loading; every resulting service is validated |
| V5 | `driver: local` + `driver_opts {type: none, o: bind, device: /etc}` passes normalization unchanged | indirect bind mounts must be rejected explicitly |
| V6 | `depends_on` services are part of the project and are started transitively | validation and overrides cover **all** services |
| V7 | the normalized JSON reloaded from another directory, with the original compose files deleted, round-trips **identically** (`$$` escapes, resolved absolute bind paths, generated names) | the frozen definition is usable for later operations; round-trip is still re-checked per environment (§2.5) |

## 2. Decision

### 2.1 Engine guard (E3)

- Every Docker/Compose invocation runs with a sanitized environment: `DOCKER_HOST`, `DOCKER_CONTEXT`,
  `DOCKER_TLS_VERIFY`, `DOCKER_CERT_PATH`, `DOCKER_CONFIG` and all `COMPOSE_*` variables are removed. The context is
  passed explicitly with `docker --context <ctx>`.
- `<ctx>` defaults to `default`. The orchestrator config may name another context, but its endpoint must be a
  **local Unix socket** (rootful `unix:///var/run/docker.sock` or rootless `unix:///run/user/<uid>/docker.sock`,
  or another `unix://` path owned by the current user or root). TCP, SSH or any other endpoint ⇒
  `ENGINE_NOT_LOCAL`. Remote engines are prohibited.
- **Engine identity** (`docker info --format '{{.ID}}'`) is recorded per environment and **re-validated before
  every mutating operation** (create, recreate, setup, teardown), together with the context endpoint. A mismatch ⇒
  `ENGINE_MISMATCH`, and the operation is not performed.
- Engine type must be Docker Engine. Podman is out of scope for v1 (`ENGINE_UNSUPPORTED`) (E1).
- **Not a security boundary**: a local engine does not prevent containers from reaching production systems over the
  network. The guard prevents the orchestrator from *operating* on a non-local engine; it does not restrict what
  containers connect to.


**Amendment 2026-12-14 (ADR-0011 §2.7, decision P8).** On macOS the only supported engine is **Docker Desktop**:
the context must be Docker Desktop's (`desktop-linux`, or `default` when it points to Docker Desktop's socket),
the endpoint a local `unix://` socket owned by the user (e.g. `~/.docker/run/docker.sock`), and `docker info` must
positively identify Docker Desktop (operating system "Docker Desktop", `OSType linux`). Colima, OrbStack, Rancher
Desktop and Podman machines ⇒ `ENGINE_UNSUPPORTED` (future targets). Engine identity re-validation is unchanged.
Bind mounts work only from Docker Desktop's file-sharing paths, ownership and permission mapping go through the
Desktop VM, and published ports reach the host loopback through Desktop's proxy. These behaviours are verified in
M5 before they are relied on.

### 2.2 Project identity and explicit inputs

- Project name `piorch-<repoSlug>-<last 8 chars of envId>`, lowercase `[a-z0-9-]`, ≤ 63 characters, validated.
- `--project-directory <worktree realpath>`; `-f` only for compose files listed in the repo profile;
  `-f <stateDir>/envs/<envId>/override.yaml`; `--env-file <stateDir>/envs/<envId>/compose.env`. The implicit
  project `.env` is not used. Profile `envFiles` must lie inside the worktree.
- Interpolation sources: the generated env file plus the filtered process environment (ADR-0010).

### 2.3 Pre-load validation of raw files (C3)

Because configuration loading reads external files (V3, V4), the raw compose files are parsed by the orchestrator
**before** any Compose command. YAML is parsed with a pinned YAML library; this is the only parsing of user YAML.
Each listed file, and each file it references, is processed recursively:

| Construct | Rule |
|---|---|
| `include` (any form), `extends.file` | allowed only if the target resolves (realpath) inside the worktree; the target is scanned recursively by the same rules. Otherwise rejected |
| service `env_file`, top-level `configs.*.file`, `secrets.*.file`, `build.secrets` file sources | path must resolve inside the worktree |
| `configs`/`secrets` with `environment:` or `external:` sources | rejected |
| `build.context`, `build.dockerfile`, `build.additional_contexts` | inside the worktree; URL, git, `docker-image://`, `service:` and other non-path contexts rejected |
| top-level `name:` | rejected (the orchestrator sets `-p`) |
| volumes with `external: true`, explicit `name:`, any `driver` other than `local`, or **any `driver_opts`** | rejected (V5: indirect bind mounts and remote storage) |
| networks with `external: true`, explicit `name:`, or a `driver` other than `bridge` | rejected |
| unknown top-level keys or service keys outside the supported set | rejected |

**Supported service keys (v1)**: `image`, `build` (context, dockerfile, args, target, additional_contexts with
paths inside the worktree), `command`, `entrypoint`, `environment`, `env_file`, `ports`, `expose`, `volumes`, `tmpfs`,
`depends_on`, `healthcheck`, `restart`, `working_dir`, `user`, `labels`, `networks`, `ulimits`, `shm_size`,
`stop_grace_period`, `stop_signal`, `init`, `configs`, `secrets`, `profiles`. Everything else requires an explicit
allowlist entry in the repo profile. Each entry is recorded in the environment record.

### 2.4 Validation of the normalized configuration (all services, C1, C2)

`docker --context C compose -p P --project-directory W -f … -f override.yaml --env-file … config --format json`,
then validate **every service in the normalized project**, not only selected services (V6):

| Rejected unless allowlisted | Note |
|---|---|
| `container_name` | global name |
| `network_mode: host`, `container:<x>`; `service:<x>` where `<x>` is not a project service; `pid`/`ipc`/`uts`/`userns_mode` set to `host` or a container/service outside the project | foreign or host namespaces |
| `volumes_from` referencing anything but project services | foreign containers |
| `privileged`, `cap_add`, `devices`, `security_opt` with `unconfined` or `label=disable` | host access |
| bind mounts (`type: bind`) to the Docker socket or outside the worktree realpath; read-write binds into the worktree (E2: profile allowlist `allowWritableBindMounts`) | host access; ADR-0007 evidence |
| any service with more than one replica (`scale`, `deploy.replicas`) | deterministic endpoints (§2.7) |
| published ports remaining that are not `127.0.0.1` with a Docker-assigned host port | after override; proves no fixed host port survived |

**Generated versus global names (V1)**: a volume or network in normalized output is accepted only if its `name`
equals exactly `<project>_<key>` and the raw files did not declare a `name`/`external` for it (checked in §2.3).
Any other name is rejected.

### 2.5 Generated override and frozen definition

`override.yaml` covers **every service** of the normalized project (C1):

- `ports: !override ["127.0.0.1::<containerPort>/<proto>", …]` for each published port, so `depends_on`
  dependencies cannot keep fixed host ports;
- labels `dev.piorch.env`, `dev.piorch.controller`, `dev.piorch.worktree` on every service, project volume, and
  project network;
- `image: piorch-<envId>-<service>:latest` for every service with `build`.

The validated normalized JSON is saved as `compose.normalized.json` (atomic, durable, 0600). **Round-trip check**
(C4): reloading it with `config --format json` from the environment's state directory (not the worktree) must
produce byte-identical canonical JSON. Otherwise `FROZEN_CONFIG_UNSTABLE` and no environment is created. The frozen
file is the only definition used for `up`, `port`, `ps`, `logs`, and the expected-resource list.

### 2.6 Lifecycle and ownership (C4)

**Startable closure (R1).** Validation and the generated override still cover **every** service of the normalized
project (§2.4, §2.5), so nothing Compose could start escapes safety rules. The **expected resources, readiness
checks, and endpoints** are computed only for the **startable closure**: the selected services plus their
transitive dependencies (`depends_on`, `links`, `network_mode: service:`, `volumes_from: service:`), and the volumes
and networks those services use. Optional services outside the closure are neither expected nor reported missing.

**Expected resources** (closure only): containers `<project>-<service>-1`; volumes and networks with their generated
names.

**Resource identity (R3)** — no stronger guarantee than Docker provides:

| Resource | Recorded identity | Strength |
|---|---|---|
| container | immutable container ID + name + labels | ID is unique and immutable for the container's lifetime |
| network | network ID + name + labels | ID is unique per network object; a re-created network gets a new ID |
| volume | **name** + `CreatedAt` + labels (Docker volumes have no separate immutable ID) | a volume removed and re-created under the same name by someone else is detected only through changed `CreatedAt` or missing labels |

| Step | Precondition / durable record | Operation |
|---|---|---|
| collision check | — | no existing container, volume or network has an expected name **or** the project label. Any hit ⇒ `ENV_NAME_COLLISION`, nothing created |
| create | engine re-validated; env record `{envId, project, worktree, engineId, expected resources, status: "creating"}` | `compose -f compose.normalized.json up -d --wait --wait-timeout <s>` (all services, or selected services; their dependencies are covered by §2.4/§2.5 regardless) |
| inventory | — | list actual resources by expected names **and** by project label; every one must carry `dev.piorch.env=<envId>`; record ids |
| ready | all expected resources present, owned, running/healthy, endpoints resolved (§2.7) | `status: "up"`, write `environment.json` (§2.8) |
| failure | `status: "failed"` | bounded `ps` + `logs` capture; environment **preserved** |
| teardown | engine re-validated; `status: "tearing_down"` | ownership verification, then **id-targeted removal** (below) |
| done | — | verify no resource with the env label, expected names, or project label remains; `status: "down"` |

**Teardown ownership verification** — before any removal, enumerate the **actual targets** by every selector
(expected names, project label, env label). Each target must:

1. match the recorded identity: container or network ID; for volumes, name **and** recorded `CreatedAt`;
2. carry `dev.piorch.env=<envId>` and the project label;
3. be on the recorded engine.

If **any** target has uncertain ownership (unlabelled resource with an expected name, foreign label, id not
recorded), **nothing** is removed: `ENV_OWNERSHIP_UNCERTAIN`, with the targets listed. Removal itself uses the
verified identities (`docker rm -f <container ids>`, `docker network rm <network ids>`, `docker volume rm <volume
names>` immediately after re-checking each volume's labels and `CreatedAt`), never a broad
`compose down`, `prune`, or name-pattern deletion. Images are left (removing our built tags is a separate explicit
command).

**Recovery** (controller start): `creating` or `tearing_down` ⇒ inventory by all selectors. The result is
`partial`, `absent`, or (only if every expected resource is present, owned and running) `stopped_unverified`.
**No recovered environment is reported `up`/ready** until a new `up --wait` or health verification succeeds in the
current controller instance. Nothing is removed without an explicit user command.

### 2.7 Endpoint discovery (C5)

- For every published `(service, containerPort, protocol)`:
  `compose -f compose.normalized.json port --protocol <proto> --index 1 <service> <containerPort>`.
  The result must be exactly one `127.0.0.1:<port>` mapping. Zero or several ⇒ `ENDPOINT_AMBIGUOUS` (never
  guessed). Single replicas are enforced by §2.4.
- `environment.json` (schema `environment-v1`):
  `{envId, generation, project, state, endpoints: [{service, containerPort, protocol, host, port, env:
  "PIORCH_EP_<SERVICE>_<PORT>_<PROTO>"}]}`.
- **Services that need advertised addresses** (e.g. Kafka `advertised.listeners`) are handled by repository-specific
  configuration, not orchestrator core. The repo profile may declare a two-phase `endpointSetup` command (a command
  stage, ADR-0007 §6). It runs after phase 1 with `environment.json`, may recreate specific services of this project
  with additional variables (only through the orchestrator's `env recreate <service> --set VAR=value`, which applies
  the same validation, override, ownership and inventory rules), and the orchestrator re-resolves all endpoints
  afterwards. Any port reuse strategy and its race are the repository script's responsibility. A failure leaves the
  environment `failed` (preserved). The orchestrator contains no Kafka-specific logic.

### 2.8 Worker environment lifecycle (C6)

A running worker's process environment never changes after spawn. Endpoint data reaches it as follows:

- **Authoritative file**: `<stateDir>/envs/by-worktree/<h(worktree)>/environment.json` (atomic replace per
  ADR-0005 §5.2), containing the current `generation` and `state` (`up`, `recreating`, `failed`, `down`). Its path
  is given to workers as `PI_ORCH_ENV_FILE`, which never changes.
- **Per-command injection**: the worker role overrides the built-in `bash` tool using Pi's supported
  `createBashTool(cwd, { spawnHook })`. The renderer is inherited (docs/extensions.md "Overriding Built-in Tools").
  For **every** command it re-reads `environment.json`. If `state === "up"`, it injects `PIORCH_EP_*`,
  `PIORCH_COMPOSE_PROJECT` and `PIORCH_ENV_GENERATION`. Otherwise it injects only `PIORCH_ENV_STATE=<state>`, with
  no endpoints, so commands fail loudly instead of using stale endpoints. Orchestrator command stages are spawned
  with the same values.
- Repository scripts and test commands read the variables, or the file, at execution time. Prompts reference the
  file path, never literal ports.
- **Missing variables do not make commands fail by themselves (R2).** Repository integration scripts must check
  explicitly: if `PIORCH_ENV_STATE` is set (`recreating`, `failed`, `down`), or a required `PIORCH_EP_*` variable is
  absent, they must exit non-zero with a clear message and must **not** fall back to default endpoints (e.g.
  `localhost:5432`). The documentation provides a reference check snippet for Go/Make/shell. The orchestrator cannot
  enforce this inside repository code; M5 verifies it with the reference scripts.
- If the bash override cannot be installed (capability check fails), the worker is marked `env_stale` whenever the
  generation changes and is restarted through the normal lifecycle and handshake (ADR-0004), never left running with
  stale endpoints.

### 2.9 Secrets and trust boundaries (C7)

- `compose.env`, `compose.normalized.json` (may contain inlined `env_file` values, V3), and raw logs are stored 0600
  under `stateDir`. They are never inside the worktree and never referenced by agent-facing artifacts or prompts.
- Agent-facing environment artifacts are **derived** copies: redacted logs and `environment.json` (endpoints only).
  Redaction (values from `compose.env`, `secretEnvKeys`, common credential patterns) is **best-effort** and does not
  guarantee that every credential is removed.
- Consistent with ADR-0010, a worker with unrestricted `bash` runs as the same OS user and can read `stateDir`.
  File permissions protect against other users, not against the agent. This is documented, not claimed as a
  boundary.

## 3. Consequences

- Some compose files need small changes, or explicit allowlist entries with recorded consequences.
- All services, including dependencies, get Docker-assigned loopback ports and ownership labels.
- Teardown removes exactly verified resources or nothing.
- Endpoints are deterministic and refreshed per command. Stale endpoints fail loudly.

## 4. Verification (M5 acceptance criteria)

- Transitive dependency with a fixed published port (`depends_on` service with `5432:5432`) ⇒ remapped to
  `127.0.0.1::5432`; host 5432 not bound.
- Valid generated names (`<project>_<key>`) accepted; explicit `name:`, `external:`, foreign names rejected.
- Foreign resource name collision (pre-created volume `<project>_data` without labels) ⇒ `ENV_NAME_COLLISION`; at
  teardown ⇒ `ENV_OWNERSHIP_UNCERTAIN`, nothing removed.
- Indirect bind mount via `driver_opts` ⇒ rejected before `config` runs.
- External `include`, `extends.file`, `env_file`, `configs.file`, and `build.additional_contexts` outside the worktree
  ⇒ rejected before any Compose command (asserted by the orchestrator's command log: no `docker`/`compose`
  process was started for that environment).
- Frozen configuration round-trip (with `$$`, resolved paths, generated names) and teardown after the compose files
  are modified or deleted.
- Engine identity change (different context or daemon) between create and teardown ⇒ `ENGINE_MISMATCH`, no
  operation.
- Partial environment recovery (kill during `up`) ⇒ `partial`, never `up`; no automatic removal.
- Worker endpoint refresh: recreate the environment with new ports ⇒ the next `bash` command in the running worker
  sees the new `PIORCH_EP_*`; during `recreating` it sees `PIORCH_ENV_STATE=recreating` and no endpoints, and the
  reference integration script exits non-zero instead of using a default endpoint.
- Readiness and inventory cover exactly the startable closure; an unselected optional service is not reported
  missing, but is still validated and overridden.
- A volume re-created under the same name with a different `CreatedAt` ⇒ `ENV_OWNERSHIP_UNCERTAIN`.
- Representative integration environment: PostgreSQL, Redis, and Kafka (Kafka via a repository `endpointSetup`
  for advertised listeners). A Go test reaches all three through `PIORCH_EP_*`; two worktrees run simultaneously.

**Amendment 2026-12-14.** Every item above is verified on Linux with Docker Engine and on macOS with Docker
Desktop. Hosted macOS CI runners do not provide Docker Desktop, so the macOS run is a local release gate.
