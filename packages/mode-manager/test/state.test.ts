import { describe, expect, it } from "vitest";
import {
	type Binding,
	canInitialize,
	canRecover,
	canTransition,
	type ManagerEvent,
	type ManagerState,
	RECOVERABLE_BY_MODE_COMMAND,
	reduce,
	reloadPermitted,
	runtimeIdle,
} from "../src/state.ts";

const binding: Binding = {
	kind: "mode",
	modeId: "plan",
	expected: {
		modeId: "plan",
		provider: "a",
		modelId: "m",
		api: "x",
		thinkingLevel: "high",
		tools: ["read"],
		transport: "auto",
		endpoint: { modelBaseUrl: "u", extensionOverride: false },
		configHash: "h",
	},
};
const unmanaged: Binding = { kind: "unmanaged", toolCeiling: ["read"], since: "t" };

const states: Record<string, ManagerState> = {
	DISABLED: { s: "DISABLED", reason: "NO_CONFIG" },
	INITIALIZING: { s: "INITIALIZING", since: "t" },
	READY: { s: "READY", binding },
	TRANSITIONING: { s: "TRANSITIONING", fromState: "READY", from: binding, target: "build", token: "k" },
	RUNNING: { s: "RUNNING", binding, runStartedAt: "t" },
	BLOCKED: { s: "BLOCKED", code: "DRIFT", message: "m", remedy: "r", lastBinding: binding },
};

const events: Record<string, ManagerEvent> = {
	"init-begin": { type: "init-begin" },
	"transition-begin": { type: "transition-begin", target: "build", token: "k" },
	"transition-commit": { type: "transition-commit", binding },
	"transition-restored": { type: "transition-restored" },
	block: { type: "block", code: "DRIFT", message: "m", remedy: "r" },
	"agent-start": { type: "agent-start", at: "t" },
	"agent-settled": { type: "agent-settled" },
	unmanaged: { type: "unmanaged", binding: unmanaged as Extract<Binding, { kind: "unmanaged" }> },
	disable: { type: "disable" },
};

/** Expected resulting state name, or "reject". Exhaustive: every state × every event. */
const table: Record<string, Record<string, string>> = {
	DISABLED: { "init-begin": "reject", "transition-begin": "reject", "transition-commit": "reject", "transition-restored": "reject", block: "reject", "agent-start": "reject", "agent-settled": "reject", unmanaged: "reject", disable: "DISABLED" },
	INITIALIZING: { "init-begin": "INITIALIZING", "transition-begin": "TRANSITIONING", "transition-commit": "reject", "transition-restored": "reject", block: "BLOCKED", "agent-start": "reject", "agent-settled": "reject", unmanaged: "reject", disable: "DISABLED" },
	READY: { "init-begin": "INITIALIZING", "transition-begin": "TRANSITIONING", "transition-commit": "reject", "transition-restored": "reject", block: "BLOCKED", "agent-start": "RUNNING", "agent-settled": "reject", unmanaged: "READY", disable: "DISABLED" },
	TRANSITIONING: { "init-begin": "INITIALIZING", "transition-begin": "reject", "transition-commit": "READY", "transition-restored": "READY", block: "BLOCKED", "agent-start": "reject", "agent-settled": "reject", unmanaged: "reject", disable: "DISABLED" },
	RUNNING: { "init-begin": "INITIALIZING", "transition-begin": "reject", "transition-commit": "reject", "transition-restored": "reject", block: "BLOCKED", "agent-start": "reject", "agent-settled": "READY", unmanaged: "RUNNING", disable: "DISABLED" },
	BLOCKED: { "init-begin": "INITIALIZING", "transition-begin": "TRANSITIONING", "transition-commit": "reject", "transition-restored": "reject", block: "BLOCKED", "agent-start": "reject", "agent-settled": "reject", unmanaged: "reject", disable: "DISABLED" },
};

describe("reducer: every state × every event", () => {
	for (const [sName, st] of Object.entries(states)) {
		for (const [eName, ev] of Object.entries(events)) {
			const expected = table[sName][eName];
			it(`${sName} + ${eName} → ${expected}`, () => {
				const r = reduce(st, ev);
				if (expected === "reject") {
					expect(r.ok).toBe(false);
					expect(r.state).toBe(st);
				} else {
					expect(r.ok).toBe(true);
					expect(r.state.s).toBe(expected);
				}
			});
		}
	}

	it("restore from BLOCKED returns the original blocked state; from INITIALIZING blocks INIT_FAILED", () => {
		const fromBlocked = reduce(states.BLOCKED, events["transition-begin"]).state;
		expect(reduce(fromBlocked, events["transition-restored"]).state).toEqual(states.BLOCKED);
		const fromInit = reduce(states.INITIALIZING, events["transition-begin"]).state;
		const r = reduce(fromInit, events["transition-restored"]).state;
		expect(r.s === "BLOCKED" && r.code).toBe("INIT_FAILED");
	});

	it("block keeps the last binding", () => {
		const r = reduce(states.READY, events.block).state;
		expect(r.s === "BLOCKED" && r.lastBinding).toEqual(binding);
	});
});

describe("guards", () => {
	const probe = (idle: boolean, pending = false, compacting = false) => ({ isIdle: () => idle, hasPendingMessages: () => pending, compacting });

	it("runtimeIdle requires idle, no pending messages, no compaction", () => {
		expect(runtimeIdle(probe(true))).toBe(true);
		expect(runtimeIdle(probe(false))).toBe(false);
		expect(runtimeIdle(probe(true, true))).toBe(false);
		expect(runtimeIdle(probe(true, false, true))).toBe(false);
	});

	it("canInitialize only from INITIALIZING within session_start", () => {
		for (const [n, st] of Object.entries(states)) expect(canInitialize(st, true)).toBe(n === "INITIALIZING");
		expect(canInitialize(states.INITIALIZING, false)).toBe(false);
	});

	it("canTransition only from READY and idle", () => {
		for (const [n, st] of Object.entries(states)) expect(canTransition(st, probe(true))).toBe(n === "READY");
		expect(canTransition(states.READY, probe(false))).toBe(false);
	});

	it("canRecover only from recoverable BLOCKED codes when idle", () => {
		for (const [n, st] of Object.entries(states)) expect(canRecover(st, probe(true))).toBe(n === "BLOCKED");
		expect(canRecover(states.BLOCKED, probe(false))).toBe(false);
		for (const code of ["CONFIG_INVALID", "PI_UNSUPPORTED", "PI_CAPABILITY_MISSING", "PROTOCOL_UNSUPPORTED"] as const) {
			expect(RECOVERABLE_BY_MODE_COMMAND.has(code)).toBe(false);
			expect(canRecover({ s: "BLOCKED", code, message: "", remedy: "" }, probe(true))).toBe(false);
		}
	});
});

describe("restart-required BLOCKED states are absorbing (ADR-0002 §3.3; second review, finding 1)", () => {
	for (const code of ["PI_UNSUPPORTED", "PI_CAPABILITY_MISSING", "PROTOCOL_UNSUPPORTED"] as const) {
		const st: ManagerState = { s: "BLOCKED", code, message: "m", remedy: "restart" };
		for (const [eName, ev] of Object.entries(events)) {
			it(`BLOCKED(${code}) + ${eName} → reject`, () => {
				const r = reduce(st, ev);
				expect(r.ok).toBe(false);
				expect(r.state).toBe(st);
			});
		}
		it(`/mode reload is not permitted in BLOCKED(${code})`, () => {
			const r = reloadPermitted(st);
			expect(r.ok === false && r.message).toContain("restart Pi");
		});
	}

	it("/mode reload permission per state (ADR-0002 §3.2)", () => {
		const allowed = Object.fromEntries(Object.entries(states).map(([n, st]) => [n, reloadPermitted(st).ok]));
		expect(allowed).toEqual({ DISABLED: false, INITIALIZING: false, READY: true, TRANSITIONING: false, RUNNING: true, BLOCKED: true });
		expect(reloadPermitted({ s: "BLOCKED", code: "CONFIG_INVALID", message: "", remedy: "" }).ok).toBe(true);
	});
});
