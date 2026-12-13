# Contract fixtures — mode-manager protocol v1

Versioned test data for the wire protocol between `pi-mode-manager` and its consumers (ADR-0001 C5, ADR-0003).
Never installed and never imported at runtime.

| Directory | Producer → consumer | Status |
|---|---|---|
| `worker-to-orchestrator/` | mode manager → orchestrator (hello, transition, unmanaged, tool-drift entries) | M1: produced and verified by `packages/mode-manager/test/contract.test.ts` |
| `orchestrator-to-worker/` | orchestrator → mode manager (start argv, `/mode` commands) | M1: consumed by the mode-manager tests; M2: the orchestrator's builders must reproduce them |
| `config-hash/` | shared algorithm vectors (ADR-0002 §8), computed independently in Python | M1: verified by the mode manager; M2: by the orchestrator |
| `invalid/` | must be rejected by both sides | M1: mode-manager side |
| `get-commands/`, `sequences/` | orchestrator-only fixtures (ADR-0003 §10) | to be added in M2 |

Rules: protocol v1 is **unreleased** until M2 ships; fixtures may be regenerated with
`UPDATE_CONTRACT_FIXTURES=1 npx vitest run contract` until then and must be reviewed in the diff. After release the
`v1/` directory is immutable; a new protocol version gets a new directory.
