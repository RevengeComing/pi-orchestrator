/**
 * Mode manager runtime state machine (ADR-0002 §3). One discriminated union; a pure reducer; no other mutable mode
 * state. Side effects are executed by the caller (manager.ts).
 */

export interface EndpointFingerprint {
	modelBaseUrl: string;
	providerBaseUrl?: string;
	extensionOverride: boolean;
}

/** Complete effective configuration (ADR-0002 §5.1). */
export interface EffectiveConfig {
	modeId: string;
	provider: string;
	modelId: string;
	api: string;
	thinkingLevel: string;
	tools: string[]; // sorted
	transport: string;
	endpoint: EndpointFingerprint;
	configHash: string;
}

export type Binding =
	| { kind: "mode"; modeId: string; expected: EffectiveConfig }
	| { kind: "unmanaged"; lastModeId?: string; toolCeiling: string[]; since: string };

export type BlockCode =
	| "CONFIG_INVALID"
	| "PI_UNSUPPORTED"
	| "PI_CAPABILITY_MISSING"
	| "PROTOCOL_UNSUPPORTED"
	| "PROTOCOL_UNREADABLE_ENTRY"
	| "MODE_REMOVED"
	| "APPLY_FAILED"
	| "ROLLBACK_FAILED"
	| "DRIFT"
	| "ENDPOINT_CHANGED"
	| "TOOLS_DRIFT"
	| "INIT_FAILED"
	| "COMMIT_UNKNOWN";

export type ManagerState =
	| { s: "DISABLED"; reason: "NO_CONFIG" }
	| { s: "INITIALIZING"; since: string }
	| { s: "READY"; binding: Binding }
	| { s: "TRANSITIONING"; from?: Binding; fromState: "INITIALIZING" | "READY" | "BLOCKED"; fromBlock?: Blocked; target: string; token: string }
	| { s: "RUNNING"; binding: Binding; runStartedAt: string }
	| Blocked;

export type Blocked = { s: "BLOCKED"; code: BlockCode; message: string; remedy: string; lastBinding?: Binding };

/** Codes from which `/mode <id>` may recover (ADR-0002 §3.3). */
export const RECOVERABLE_BY_MODE_COMMAND: ReadonlySet<BlockCode> = new Set<BlockCode>([
	"DRIFT",
	"APPLY_FAILED",
	"ROLLBACK_FAILED",
	"MODE_REMOVED",
	"TOOLS_DRIFT",
	"ENDPOINT_CHANGED",
	"PROTOCOL_UNREADABLE_ENTRY",
	"INIT_FAILED",
	"COMMIT_UNKNOWN",
]);

/** Codes that only a restart clears (ADR-0002 §3.3): absorbing in the reducer; `/mode reload` cannot leave them. */
export const RESTART_REQUIRED: ReadonlySet<BlockCode> = new Set<BlockCode>(["PI_UNSUPPORTED", "PI_CAPABILITY_MISSING", "PROTOCOL_UNSUPPORTED"]);

export function restartRequired(state: ManagerState): boolean {
	return state.s === "BLOCKED" && RESTART_REQUIRED.has(state.code);
}

export type ManagerEvent =
	| { type: "init-begin" }
	| { type: "transition-begin"; target: string; token: string }
	| { type: "transition-commit"; binding: Binding }
	/** Failure with verified runtime restoration; returns to the pre-attempt state. */
	| { type: "transition-restored" }
	| { type: "block"; code: BlockCode; message: string; remedy: string }
	| { type: "agent-start"; at: string }
	| { type: "agent-settled" }
	| { type: "unmanaged"; binding: Extract<Binding, { kind: "unmanaged" }> }
	| { type: "disable" };

export type ReduceResult = { ok: true; state: ManagerState } | { ok: false; state: ManagerState; reason: string };

export function bindingOf(state: ManagerState): Binding | undefined {
	if (state.s === "READY" || state.s === "RUNNING") return state.binding;
	if (state.s === "BLOCKED") return state.lastBinding;
	if (state.s === "TRANSITIONING") return state.from;
	return undefined;
}

/** Pure reducer. Invalid events are rejected with the state unchanged. */
export function reduce(state: ManagerState, ev: ManagerEvent): ReduceResult {
	const reject = (reason: string): ReduceResult => ({ ok: false, state, reason });
	if (restartRequired(state)) return reject(`BLOCKED(${(state as Blocked).code}) requires a restart`);
	switch (ev.type) {
		case "init-begin":
			if (state.s === "DISABLED") return reject("disabled");
			return { ok: true, state: { s: "INITIALIZING", since: new Date().toISOString() } };
		case "transition-begin":
			if (state.s === "INITIALIZING") {
				return { ok: true, state: { s: "TRANSITIONING", fromState: "INITIALIZING", target: ev.target, token: ev.token } };
			}
			if (state.s === "READY") {
				return {
					ok: true,
					state: { s: "TRANSITIONING", fromState: "READY", from: state.binding, target: ev.target, token: ev.token },
				};
			}
			if (state.s === "BLOCKED") {
				return {
					ok: true,
					state: {
						s: "TRANSITIONING",
						fromState: "BLOCKED",
						from: state.lastBinding,
						fromBlock: state,
						target: ev.target,
						token: ev.token,
					},
				};
			}
			return reject(`cannot begin a transition in ${state.s}`);
		case "transition-commit":
			if (state.s !== "TRANSITIONING") return reject(`commit outside TRANSITIONING (${state.s})`);
			return { ok: true, state: { s: "READY", binding: ev.binding } };
		case "transition-restored":
			if (state.s !== "TRANSITIONING") return reject(`restore outside TRANSITIONING (${state.s})`);
			if (state.fromState === "READY" && state.from) return { ok: true, state: { s: "READY", binding: state.from } };
			if (state.fromState === "BLOCKED" && state.fromBlock) return { ok: true, state: state.fromBlock };
			// From INITIALIZING there is nothing verified to return to.
			return {
				ok: true,
				state: {
					s: "BLOCKED",
					code: "INIT_FAILED",
					message: "initial mode could not be activated",
					remedy: "fix the reported cause and run /mode <id> or /mode reload",
				},
			};
		case "block":
			if (state.s === "DISABLED") return reject("disabled");
			return {
				ok: true,
				state: { s: "BLOCKED", code: ev.code, message: ev.message, remedy: ev.remedy, lastBinding: bindingOf(state) },
			};
		case "agent-start":
			if (state.s === "READY") return { ok: true, state: { s: "RUNNING", binding: state.binding, runStartedAt: ev.at } };
			return reject(`agent-start in ${state.s}`);
		case "agent-settled":
			if (state.s === "RUNNING") return { ok: true, state: { s: "READY", binding: state.binding } };
			return reject(`agent-settled in ${state.s}`);
		case "unmanaged":
			if (state.s === "READY") return { ok: true, state: { s: "READY", binding: ev.binding } };
			if (state.s === "RUNNING") return { ok: true, state: { s: "RUNNING", binding: ev.binding, runStartedAt: state.runStartedAt } };
			return reject(`unmanaged in ${state.s}`);
		case "disable":
			return { ok: true, state: { s: "DISABLED", reason: "NO_CONFIG" } };
	}
}

export interface RuntimeProbe {
	isIdle(): boolean;
	hasPendingMessages(): boolean;
	compacting: boolean;
}

/** Pi runtime idleness only (ADR-0002 §3.3). */
export function runtimeIdle(p: RuntimeProbe): boolean {
	return p.isIdle() && !p.hasPendingMessages() && !p.compacting;
}

export function canInitialize(state: ManagerState, fromSessionStart: boolean): boolean {
	return state.s === "INITIALIZING" && fromSessionStart;
}

export function canTransition(state: ManagerState, p: RuntimeProbe): boolean {
	return state.s === "READY" && runtimeIdle(p);
}

export function canRecover(state: ManagerState, p: RuntimeProbe): boolean {
	return state.s === "BLOCKED" && RECOVERABLE_BY_MODE_COMMAND.has(state.code) && runtimeIdle(p);
}

/**
 * `/mode reload` per state (ADR-0002 §3.2). DISABLED: no in-process initialization (Pi's /reload); INITIALIZING and
 * TRANSITIONING: reject; restart-required BLOCKED: reject (§3.3). RUNNING defers the re-apply.
 */
export function reloadPermitted(state: ManagerState): { ok: true } | { ok: false; message: string } {
	if (state.s === "DISABLED") {
		return {
			ok: false,
			message:
				"the mode manager is DISABLED (no configuration was found at startup); /mode reload cannot initialize it. " +
				"Run Pi's /reload (or restart Pi) to start with the new configuration.",
		};
	}
	if (state.s === "INITIALIZING" || state.s === "TRANSITIONING") {
		return { ok: false, message: `/mode reload is not possible while ${state.s}; retry when it has finished` };
	}
	if (restartRequired(state)) {
		return { ok: false, message: `BLOCKED(${(state as Blocked).code}) cannot be cleared by /mode reload; restart Pi (${(state as Blocked).remedy})` };
	}
	return { ok: true };
}

/** States in which provider requests and prompts are permitted (subject to binding checks). */
export function isServing(state: ManagerState): state is Extract<ManagerState, { s: "READY" | "RUNNING" }> {
	return state.s === "READY" || state.s === "RUNNING";
}
