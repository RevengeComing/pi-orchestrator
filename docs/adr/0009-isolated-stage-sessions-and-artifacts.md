# ADR-0009: Stage sessions and artifacts

- Status: **Accepted** (revision 3, final; approved 2026-12-11 with decisions A1–A3 and corrections P1–P7)
- Date: 2026-12-11
- Revision 3 changes: idempotent artifact commit and recovery; submission correlation; controller-side schema and
  semantic validation; repair prompts as normal tasks; deterministic session-reuse resolution; immutable evidence vs.
  mutable runtime data; redaction of test and command logs; ADR-0005-compliant session aliases.

## 1. Context

- Provider changes inside one conversation discard the provider prompt cache, and provider-specific thinking
  signatures cannot be reused. Context windows differ (Opus 1M, DeepSeek 1M, Codex 272K–500K).
- Isolation is not automatically cheaper. A new session must re-read code. Cache survival across worker restarts or
  session switches is **not assumed** and is measured in M7.
- Constraints: one live worker per worktree (ADR-0006 D1); the controller is the only writer of `stateDir`
  (ADR-0005); agent-facing data excludes raw files (ADR-0008 §2.9); workflow outcomes and final verification are
  ADR-0007's.

## 2. Decisions on review (2026-12-11)

- **A1** Text outputs, including plans, use `orch_submit`. Deliverables are never inferred from the final assistant
  text.
- **A2** The shared `run` session policy is dropped from v1. Policies: `new`, `reuse:<stageId>`.
- **A3** Test logs and command output get the same best-effort redaction as environment logs. Originals stay in
  `raw/`. Agent-facing summaries are derived from redacted logs and reference redacted full logs, never raw files.

## 3. Session policies

### 3.1 Policies

| Policy | Meaning |
|---|---|
| `new` (default) | a fresh Pi session for this stage attempt |
| `reuse:<stageId>` | continue the session of an earlier attempt of `<stageId>` in the same run, resolved by §3.2 |

Changing the active session on a worktree stops the current worker (ADR-0004 W3 conditions) and starts a worker
for the target session with a new instance and handshake. Session switching inside a managed worker is prohibited
(ADR-0003 §6).

### 3.2 Reuse resolution (P5)

- `reuse:<stageId>` resolves to the session of the **most recent attempt of `<stageId>` in the same run whose stage
  outcome is `success` or `findings`** (i.e. completed with a valid committed output). The resolution is recorded in
  `stage.started {reusedSessionId, fromAttempt}` (durable).
- No eligible attempt, or the session is unavailable (quarantined worker, session lock held elsewhere, session file
  missing) ⇒ stage outcome `failure: REUSE_SESSION_UNAVAILABLE`. A new session is never silently created.
- Static validation (ADR-0007 §4) additionally requires that every path to a `reuse:<X>` stage passes through stage
  *X*.

### 3.3 Session aliases (ADR-0005 identifiers)

Stage sessions are registered with the alias `s-<runId[-8:] lowercase>-<stageId[:24]>-<attempt>`. Stage ids are
validated as `^[a-z][a-z0-9-]{0,23}$`, so the alias always matches `^[a-z0-9][a-z0-9-]{0,47}$`. Storage uses the
session UUID only. Aliases are lookup metadata.

## 4. Structured outputs

### 4.1 Submission tool (worker side)

`orch_submit {kind, content}` with `kind ∈ {markdown, review-findings-v1, test-plan-v1}`, TypeBox schema per kind,
max 256 KiB, `terminate: true`. It performs schema validation only, as fast feedback to the agent, and returns the
content in the tool result `details`. It **never writes files**. The mode's allowlist must include it for stages with
outputs (ADR-0007 §4 rule 6).

### 4.2 Submission correlation and acceptance (P1)

A submission is **eligible** as a stage output only if all hold:

1. It is an `orch_submit` tool result (identified by its session entry id) on the active branch, between the
   `orchestrator.task-begin` and `orchestrator.task-settled` entries of a task of **this stage attempt** (the original
   task or its single repair task, §5), with matching `instanceId`, or observed live through RPC events for that
   task.
2. That task's outcome is `completed` (ADR-0005 §6). Submissions from tasks that are `failed`, `cancelled`,
   `INTERRUPTED`, or `unknown` are **never** eligible, even if valid.
3. `kind` equals the stage's declared output kind.
4. It passes the controller's own schema **and** semantic validation (§4.3).

**Selection**: among eligible submissions of the attempt, the **last** one of the **latest** completed task (repair
task before original) is the output. Selection is deterministic for a given journal, so recovery selects the same
submission.

### 4.3 Controller validation (P2)

The controller re-validates every candidate independently of the worker's check:

| Kind | Schema | Semantic |
|---|---|---|
| `markdown` | UTF-8 string, 1 byte … 256 KiB | not empty after trimming; no NUL; for plan stages, at most 256 KiB and at least one non-heading line |
| `review-findings-v1` | spec §10.3 | `id`s unique; `severity` in the enum; `file` (when present) is repository-relative and normalized (no `..`, not absolute, no NUL), and either exists in the worktree at review time or is changed in `git diff <baseSha>` (deleted files); `line` (when present) is ≥ 1 and ≤ the file's line count in the worktree (not checked for deleted files); `verdict: approve` with any `blocking` finding ⇒ treated as `findings` (conservative) |
| `test-plan-v1` | schema | referenced paths as above |

Invalid ⇒ not eligible. If no eligible submission remains, §5 applies.

A valid review with no blocking findings is **review evidence only**. It is not proof that the implementation is
correct, and it does not replace ADR-0007's final non-mutating verification gate.

## 5. Repair prompt lifecycle (P3)

- At most **one** repair per stage attempt. It is issued only when the original task's outcome is `completed` and no
  eligible submission exists.
- The repair is a **normal task** through the dispatch transaction (ADR-0003 §7): new `taskId` with `repairOf:
  <originalTaskId>`, the same session and mode (mode re-acknowledged), its own budget accounting (counted against the
  stage's budget), timeout, `task-begin`/`task-settled` entries, and crash recovery (ADR-0005 §6).
- Repair outcome `completed` with an eligible submission ⇒ output. `completed` without one ⇒ stage `failure`.
  `failed` ⇒ `failure`. `cancelled`, `INTERRUPTED`, `unknown` ⇒ `needs_reconciliation` (ADR-0007); **no further
  automatic request**.

## 6. Artifacts

### 6.1 Layout

```text
runs/<runId>/artifacts/   agent-facing, immutable, versioned (name.vN.ext)
  requirements.md          plan.vN.md            review-findings.vN.json   test-plan.vN.json
  test-results.vN.json     test-summary.vN.md    test-log.vN.redacted.txt  command-log.vN.redacted.txt
  env-summary.vN.md        environment.vN.json   final-report.md           usage.json
runs/<runId>/raw/         NOT agent-facing: original command/test/environment logs, normalized compose config
```

- `environment.vN.json` is an **immutable evidence snapshot** `{generation, sha256 of the runtime file, endpoints,
  capturedAt}`, captured at the start of each stage that uses an environment (P6). The **authoritative runtime file**
  (ADR-0008 §2.8) stays mutable and is read at command execution time. Evidence never points to the mutable file.
- Lifetime: until `/run delete <runId>` (refused for non-terminal runs). No automatic pruning.

### 6.2 Commit sequence (P1)

Applies to every artifact. Its **source** is either a submission (`{taskId, entryId}`) or command output
(`{commandIntentId, rawLogSha256}`).

| Step | Durable record / action |
|---|---|
| 0 | for command outputs: the raw log is written and `fsync`ed to `raw/<stageId>.<attempt>.log`, with its SHA-256 recorded in `command.output {rawLogSha256}` (durable) **before** any derived artifact or `stage.finished`; redaction and summaries are computed from it deterministically |
| 1 | **dedupe**: if an `artifact.intent` or `artifact.written` with the same `source` already exists, reuse its `name`/`version`; never allocate a new version for the same source |
| 2 | `artifact.intent {name, version, kind, source, sha256}` (durable). `version` = 1 + highest version among existing intents and written records for `name` in this run |
| 3 | write the content to a temp file in `artifacts/`, `fsync`, then create the final name with `link(tmp, final)`, which fails if the name exists, so an artifact is never overwritten; `unlink(tmp)`; `fsync` the directory |
| 4 | `artifact.written {name, version, sha256, path, source}` (durable) |
| 5 | `stage.finished {outcome, artifacts: [{name, version, sha256}]}` (durable) |

**Recovery** (lock owner, in run-journal order):

| State found | Action |
|---|---|
| eligible submission or command output, no intent | redo from step 1 (same selection, §4.2, so the same source) |
| intent, final file absent | rebuild the content from its source (re-read the session entry by `entryId`, or the raw log), verify `sha256`, continue at step 3 |
| intent, final file present with matching SHA-256 | continue at step 4 |
| intent, final file present with **different** SHA-256 | `ARTIFACT_CONFLICT`: run `needs_reconciliation`; the file is never overwritten |
| intent, source no longer reconstructible (session file unreadable, raw log missing or hash mismatch) | `ARTIFACT_SOURCE_LOST`: `needs_reconciliation` |
| written, no `stage.finished` | ADR-0005 §7 rule: derive and append `stage.finished {reconciled: true}` |

Recovery never creates a second version for the same source and never modifies an existing artifact.

## 7. Prompts and secrets (P7)

- Prompts reference artifacts by path and SHA-256. They may inline only `requirements.md` (≤ 16 KiB) and
  deterministic summaries (≤ 8 KiB) derived from **redacted** logs. Full logs are referenced only in their
  `.redacted` form.
- Every stage prompt carries the requirements header (requirements reference, approved plan reference) so isolated
  sessions do not depend on earlier conversation.
- Fix and review prompts reference tool-produced evidence (`test-results`, redacted logs, `review-findings`,
  `git_diff`), not earlier agents' summaries.
- Redaction (values from the environment's `compose.env`, profile `secretEnvKeys`, common credential patterns) is
  **best-effort**, scoped to agent-facing derivatives, and does not guarantee that every secret is removed.
- No rendered prompt, agent-facing artifact, or automatic summary references a path under `raw/` (checked
  statically on every rendered prompt). Raw files are still readable by a same-user worker with shell access. This
  is not claimed otherwise (ADR-0010).
- No additional LLM calls are made for artifact management; summaries are deterministic.

## 8. Consequences

- Artifacts are reproducible from session data and durable raw logs, and are committed exactly once per source.
- Worker restarts happen on every session change within a worktree; their cost is measured in M2 and M7.
- No artifact database, vector store, or automatic context summarization.

## 9. Verification (M6 unless noted)

- Artifact recovery without duplicate versions: crash after each commit step (0–5) ⇒ exactly one version per
  source; an existing final file is never overwritten; a manufactured mismatch ⇒ `ARTIFACT_CONFLICT`.
- Submission correlation across multiple tasks and repair attempts: submissions of other tasks, other attempts,
  other instances, or off-branch entries are ignored; the repair task's submission wins over the original's.
- Rejection of submissions from `failed`, `cancelled`, `INTERRUPTED`, and `unknown` tasks, even if schema-valid.
- Session reuse across retries and loop iterations: picks the latest `success`/`findings` attempt; no eligible
  attempt ⇒ `REUSE_SESSION_UNAVAILABLE`, no new session created.
- Invalid semantic output: absolute or `..` paths, a line beyond EOF, duplicate ids, `approve` + blocking ⇒ treated
  as specified.
- Redacted test logs and summaries: seeded secret values do not appear in any agent-facing artifact or rendered
  prompt; raw logs remain intact in `raw/`.
- Immutable evidence after endpoint changes: recreate the environment ⇒ earlier `environment.vN.json` is unchanged,
  and a new stage captures a new version with a new generation.
- Repair lifecycle: an interrupted repair ⇒ `needs_reconciliation`, no further request.
- M7: per-stage usage for `new` vs. `reuse`, including observed cache-read tokens after worker restarts.
