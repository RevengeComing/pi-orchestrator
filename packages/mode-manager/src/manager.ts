/**
 * Mode manager core (ADR-0002, ADR-0003 mode-manager side). Pi-independent: talks to Pi only through PiPort.
 */
import { randomBytes } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ConfigSource, IgnoredProject, LoadedConfig } from "./config.ts";
import type { PiPort } from "./pi-port.ts";
import {
	assertValid,
	ENTRY_HELLO,
	ENTRY_TOOL_DRIFT,
	ENTRY_TRANSITION,
	ENTRY_UNMANAGED,
	EVENT_CHANGED,
	HelloEntrySchema,
	INSTANCE_ID_RE,
	PROTOCOL_VERSION,
	READABLE_PROTOCOLS,
	REQUEST_TOKEN_RE,
	SUPPORTED_PROTOCOLS,
	schemaErrors,
	ToolDriftEntrySchema,
	type TransitionEntry,
	TransitionEntrySchema,
	UnmanagedEntrySchema,
} from "./protocol.ts";
import { deniedSet, endpointKey, type ResolveError, resolveTarget } from "./resolve.ts";
import {
	type Binding,
	type BlockCode,
	bindingOf,
	canInitialize,
	canRecover,
	canTransition,
	type EffectiveConfig,
	type EndpointFingerprint,
	isServing,
	type ManagerEvent,
	type ManagerState,
	RECOVERABLE_BY_MODE_COMMAND,
	reduce,
} from "./state.ts";
import { applyModel, rollback, snapshot, StepError, verify } from "./transition.ts";

export type TransitionReason = TransitionEntry["reason"];
export type StartReason = "startup" | "reload" | "new" | "resume" | "fork";

export type TransitionResult =
	| { ok: true; config: EffectiveConfig; entryId: string }
	| { ok: false; code: string; message: string; field?: string };

/** Where the configuration came from (spec §5.2); informational, never part of the wire protocol. */
export interface ConfigMeta {
	source?: ConfigSource;
	ignoredProject?: IgnoredProject;
	searched?: string[];
}

export type ConfigState = (
	| { status: "ok"; config: LoadedConfig }
	| { status: "absent"; path: string }
	| { status: "invalid"; path: string; message: string }
) &
	ConfigMeta;

export interface ManagerOptions {
	configState: ConfigState;
	/** --mode-strict: controlled worker (forces allowManualOverride=false; transport rule). */
	strict: boolean;
	requestedProtocol?: number;
	instanceIdRaw?: string;
	agentMode?: string;
	flagDeniedTools: string[];
	extensionVersion: string;
	compat: { ok: true; untested: boolean } | { ok: false; code: "PI_UNSUPPORTED" | "PI_CAPABILITY_MISSING"; message: string };
	/** Test-only hooks (enabled by PI_MODE_MANAGER_TEST_HOOKS=1 in index.ts). */
	hooks?: { beforeStep?: (step: string, target: string) => Promise<void> };
	now?: () => string;
	randomToken?: () => string;
}

export interface GateDecision {
	allow: boolean;
	reason?: string;
}

const READ_LIKE_TOOLS = new Set(["read", "grep", "find", "ls"]);
const WRITE_LIKE_TOOLS = new Set(["write", "edit"]);

export class ModeManager {
	state: ManagerState;
	compacting = false;
	readonly seenEndpoints = new Map<string, EndpointFingerprint>();
	private readonly seenTokens = new Set<string>();
	private uiDirty = false;
	private staleAfterReload = false;
	private openRuns = 0;
	private configState: ConfigState;
	private readonly now: () => string;
	private readonly token: () => string;

	constructor(
		readonly port: PiPort,
		readonly opts: ManagerOptions,
	) {
		this.configState = opts.configState;
		this.now = opts.now ?? (() => new Date().toISOString());
		this.token = opts.randomToken ?? (() => randomBytes(12).toString("base64url"));
		this.state = { s: "INITIALIZING", since: this.now() };
	}

	// ------------------------------------------------------------------ accessors

	get config(): LoadedConfig | undefined {
		return this.configState.status === "ok" ? this.configState.config : undefined;
	}

	get configStatus(): ConfigState {
		return this.configState;
	}

	get instanceId(): string | null {
		const raw = this.opts.instanceIdRaw;
		return raw && INSTANCE_ID_RE.test(raw) ? raw : null;
	}

	get protocolRequested(): boolean {
		return this.opts.requestedProtocol !== undefined;
	}

	/** Manual overrides are allowed only if the config allows them and we are not a strict worker. */
	get manualOverrideAllowed(): boolean {
		return !this.opts.strict && !!this.config?.allowManualOverride;
	}

	get guaranteeClass(): string {
		if (this.state.s === "DISABLED") return "none (disabled: no configuration)";
		const untested = this.opts.compat.ok && this.opts.compat.untested;
		if (untested) return "controlled-unverified (untested Pi version)";
		return this.opts.strict ? "controlled worker (strict)" : "interactive (best-effort)";
	}

	private dispatch(ev: ManagerEvent): boolean {
		const r = reduce(this.state, ev);
		if (!r.ok) return false;
		this.state = r.state;
		this.publish();
		return true;
	}

	private block(code: BlockCode, message: string, remedy: string): void {
		this.dispatch({ type: "block", code, message, remedy });
		this.port.notify(`pi-mode-manager BLOCKED (${code}): ${message}. ${remedy}`, "error");
	}

	/** Publication (T8): never changes state; failures are retried later (ADR-0002 §4.5). */
	publish(): void {
		try {
			this.port.setStatus(this.statusLine());
			this.port.emit(EVENT_CHANGED, {
				protocol: PROTOCOL_VERSION,
				state: this.state.s,
				binding: bindingOf(this.state),
				blockCode: this.state.s === "BLOCKED" ? this.state.code : undefined,
			});
			this.uiDirty = false;
		} catch {
			this.uiDirty = true;
		}
	}

	retryPublishIfDirty(): void {
		if (this.uiDirty) this.publish();
	}

	statusLine(): string {
		const st = this.state;
		switch (st.s) {
			case "DISABLED":
				return "mode: disabled (no config)";
			case "INITIALIZING":
				return "… INITIALIZING";
			case "TRANSITIONING":
				return `… TRANSITIONING → ${st.target}`;
			case "BLOCKED":
				return `⛔ BLOCKED: ${st.code}`;
			case "READY":
			case "RUNNING": {
				const b = st.binding;
				if (b.kind === "unmanaged") {
					const m = this.port.currentModel();
					return `UNMANAGED · ${m ? `${m.provider}/${m.id}` : "?"}`;
				}
				return `◆ ${b.modeId} · ${b.expected.provider}/${b.expected.modelId} · ${b.expected.thinkingLevel}`;
			}
		}
	}

	private probe() {
		return { isIdle: () => this.port.isIdle(), hasPendingMessages: () => this.port.hasPendingMessages(), compacting: this.compacting };
	}

	// ------------------------------------------------------------------ initialization

	/** Called from session_start. Never throws. */
	async initialize(startReason: StartReason): Promise<void> {
		try {
			await this.initializeInner(startReason);
		} catch (e) {
			this.block("INIT_FAILED", `unexpected error during initialization: ${(e as Error).message}`, "report this as a bug; restart Pi");
		}
		if (this.protocolRequested) this.writeHello(startReason);
	}

	private async initializeInner(startReason: StartReason): Promise<void> {
		if (!this.opts.compat.ok) {
			this.block(this.opts.compat.code, this.opts.compat.message, "see the message for the remedy");
			return;
		}
		if (this.protocolRequested) {
			const p = this.opts.requestedProtocol as number;
			if (!SUPPORTED_PROTOCOLS.includes(p) || !this.instanceId) {
				this.block(
					"PROTOCOL_UNSUPPORTED",
					!SUPPORTED_PROTOCOLS.includes(p)
						? `requested protocol ${p} is not supported (supported: ${SUPPORTED_PROTOCOLS.join(", ")})`
						: "--mode-protocol requires a valid --mode-instance (22 base64url characters)",
					"start Pi with a supported --mode-protocol and a valid --mode-instance",
				);
				return;
			}
		}
		const cs = this.configState;
		const ig = cs.ignoredProject;
		if (ig?.code === "PROJECT_UNTRUSTED") {
			this.port.notify(
				`pi-mode-manager: ignoring project mode config ${ig.path}: ${ig.detail}. To use it, save a trust decision with /trust and restart, or start Pi with --approve.`,
				"warning",
			);
		}
		if (cs.status === "absent") {
			if (this.opts.strict || this.protocolRequested) {
				this.block(
					"CONFIG_INVALID",
					`no mode configuration found at ${cs.path}${ig?.code === "PROJECT_NOT_IN_STRICT" ? ` (project config ${ig.path} is never used in strict or orchestrated sessions)` : ""}`,
					"create the configuration or pass --mode-config <path>; strict and orchestrated use never runs without one",
				);
			} else {
				this.dispatch({ type: "disable" });
				this.port.notify(
					`pi-mode-manager: no configuration at ${(cs.searched ?? [cs.path]).join(" or ")}; modes are disabled (unmanaged) and no guarantees apply.`,
					"warning",
				);
			}
			return;
		}
		if (cs.status === "invalid") {
			this.block("CONFIG_INVALID", `invalid mode configuration ${cs.path}: ${cs.message}`, "fix the file and run /mode reload");
			return;
		}
		this.dispatch({ type: "init-begin" });
		const target = this.computeStartTarget(startReason);
		if (!target.ok) {
			this.block(target.code, target.message, target.remedy);
			return;
		}
		const r = await this.transition(target.modeId, target.reason, undefined, { fromSessionStart: true });
		if (!r.ok && this.state.s === "TRANSITIONING") {
			this.block("INIT_FAILED", `${r.code}: ${r.message}`, "fix the cause and run /mode <id>");
		}
	}

	/** Restore table (ADR-0002 §4.4) and config-hash rules (§8). */
	computeStartTarget(
		startReason: StartReason,
	): { ok: true; modeId: string; reason: TransitionReason } | { ok: false; code: BlockCode; message: string; remedy: string } {
		const config = this.config as LoadedConfig;
		const available = [...config.modes.keys()].join(", ");
		if (startReason === "startup" && this.opts.agentMode) {
			if (!config.modes.has(this.opts.agentMode)) {
				return {
					ok: false,
					code: "INIT_FAILED",
					message: `--agent-mode "${this.opts.agentMode}" is not defined`,
					remedy: `use one of: ${available}`,
				};
			}
			return { ok: true, modeId: this.opts.agentMode, reason: "startup" };
		}
		const useHistory =
			startReason === "fork" || startReason === "reload" || ((startReason === "startup" || startReason === "resume") && config.restoreSessionMode);
		if (useHistory) {
			const last = this.lastCommittedEntry();
			if (last.kind === "unreadable") {
				return {
					ok: false,
					code: "PROTOCOL_UNREADABLE_ENTRY",
					message: last.message,
					remedy: "run /mode <id> to write a fresh entry, or start a new session",
				};
			}
			if (last.kind === "found") {
				if (!config.modes.has(last.entry.modeId)) {
					return {
						ok: false,
						code: "MODE_REMOVED",
						message: `the session's mode "${last.entry.modeId}" no longer exists in the configuration`,
						remedy: `run /mode <id> to choose a mode (available: ${available})`,
					};
				}
				return { ok: true, modeId: last.entry.modeId, reason: "restore" };
			}
		}
		return { ok: true, modeId: config.defaultMode, reason: "startup" };
	}

	lastCommittedEntry():
		| { kind: "none" }
		| { kind: "found"; entry: TransitionEntry; entryId: string }
		| { kind: "unreadable"; message: string } {
		const branch = this.port.branch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const e = branch[i];
			if (e.type !== "custom" || e.customType !== ENTRY_TRANSITION) continue;
			const d = e.data as { ok?: unknown; protocol?: unknown } | undefined;
			if (!d || d.ok !== true) continue;
			if (typeof d.protocol !== "number" || !READABLE_PROTOCOLS.includes(d.protocol)) {
				return { kind: "unreadable", message: `transition entry ${e.id} uses unreadable protocol ${String(d.protocol)}` };
			}
			const errs = schemaErrors(TransitionEntrySchema, d);
			if (errs.length) return { kind: "unreadable", message: `transition entry ${e.id} is invalid: ${errs.join("; ")}` };
			return { kind: "found", entry: d as TransitionEntry, entryId: e.id };
		}
		return { kind: "none" };
	}

	private writeHello(startReason: StartReason): void {
		const instanceId = this.instanceId;
		if (!instanceId) return; // cannot be correlated; the controller times out (ADR-0003 §3)
		const st = this.state;
		const binding = bindingOf(st);
		let transitionEntryId: string | undefined;
		if (st.s === "READY" && binding?.kind === "mode") {
			const last = this.lastCommittedEntry();
			if (last.kind === "found") transitionEntryId = last.entryId;
		}
		const hello = {
			protocol: PROTOCOL_VERSION,
			instanceId,
			sessionId: this.safe(() => this.port.sessionId(), ""),
			startReason,
			requestedProtocol: this.opts.requestedProtocol as number,
			supportedProtocols: [...SUPPORTED_PROTOCOLS],
			readableProtocols: [...READABLE_PROTOCOLS],
			piVersion: this.port.piVersion(),
			extensionVersion: this.opts.extensionVersion,
			configPath: this.configState.status === "ok" ? this.configState.config.path : this.configState.path,
			configHash: this.config?.hash ?? null,
			init:
				st.s === "READY" && binding?.kind === "mode"
					? { state: "READY" as const, modeId: binding.modeId, transitionEntryId, transport: binding.expected.transport }
					: {
							state: "BLOCKED" as const,
							blockCode: st.s === "BLOCKED" ? st.code : "INIT_FAILED",
							message: st.s === "BLOCKED" ? st.message : `unexpected state ${st.s}`,
						},
			at: this.now(),
		};
		try {
			assertValid("hello", HelloEntrySchema, hello);
			this.port.appendEntry(ENTRY_HELLO, hello);
		} catch (e) {
			this.port.notify(`pi-mode-manager: failed to write hello entry: ${(e as Error).message}`, "error");
		}
	}

	private safe<T>(fn: () => T, fallback: T): T {
		try {
			return fn();
		} catch {
			return fallback;
		}
	}

	// ------------------------------------------------------------------ transitions (ADR-0002 §4)

	async transition(
		modeId: string,
		reason: TransitionReason,
		requestToken?: string,
		opts: { fromSessionStart?: boolean } = {},
	): Promise<TransitionResult> {
		const config = this.config;
		const prevBinding = bindingOf(this.state);
		const previousModeId = prevBinding?.kind === "mode" ? prevBinding.modeId : undefined;

		if (requestToken !== undefined && !REQUEST_TOKEN_RE.test(requestToken)) {
			return { ok: false, code: "INVALID_REQUEST_TOKEN", message: `invalid request token "${requestToken}"` };
		}
		if (!config) {
			return { ok: false, code: "CONFIG_INVALID", message: "no valid mode configuration is loaded" };
		}
		const rejectedEntry = (code: string, message: string, extra: Partial<TransitionEntry["error"]> = {}): TransitionResult => {
			this.writeAttemptEntry({
				ok: false,
				modeId,
				previousModeId,
				reason,
				requestToken,
				error: { code, message, ...extra },
			});
			return { ok: false, code, message };
		};

		// Duplicate request tokens are never executed again (ADR-0003 §4.6).
		if (requestToken !== undefined) {
			const original = this.findTokenEntry(requestToken);
			if (original || this.seenTokens.has(requestToken)) {
				return rejectedEntry("DUPLICATE_REQUEST", `request token ${requestToken} was already used`, {
					originalEntryId: original ?? undefined,
				});
			}
			this.seenTokens.add(requestToken);
		}

		// T0 — guard
		const st = this.state;
		if (st.s === "TRANSITIONING") return rejectedEntry("TRANSITION_IN_PROGRESS", `a transition to ${st.target} is in progress`);
		const eligible =
			canInitialize(st, !!opts.fromSessionStart) || canTransition(st, this.probe()) || canRecover(st, this.probe());
		if (!eligible) {
			if (st.s === "BLOCKED" && !RECOVERABLE_BY_MODE_COMMAND.has(st.code)) {
				return rejectedEntry("NOT_RECOVERABLE", `state BLOCKED(${st.code}) cannot be recovered by /mode: ${st.remedy}`);
			}
			if (st.s === "DISABLED") return { ok: false, code: "DISABLED", message: "mode manager is disabled (no configuration)" };
			return rejectedEntry("AGENT_BUSY", "the agent is not idle (run, retry, queued messages, or compaction in progress)");
		}
		const commitToken = this.token();
		if (!this.dispatch({ type: "transition-begin", target: modeId, token: commitToken })) {
			return rejectedEntry("TRANSITION_IN_PROGRESS", "could not enter TRANSITIONING");
		}

		// T1 — resolve (no Pi mutation)
		await this.hook("T1", modeId);
		const resolved = resolveTarget(config, modeId, this.port, {
			strict: this.opts.strict,
			flagDeniedTools: this.opts.flagDeniedTools,
			seenEndpoints: this.seenEndpoints,
		});
		if (!resolved.ok) return this.failWithoutMutation(modeId, reason, requestToken, previousModeId, resolved.error);
		const target = resolved.target;

		// T2 — snapshot
		await this.hook("T2", modeId);
		const snap = snapshot(this.port);

		const expected: EffectiveConfig = {
			modeId,
			provider: target.model.ref.provider,
			modelId: target.model.ref.id,
			api: target.model.ref.api,
			thinkingLevel: target.thinkingLevel,
			tools: target.tools,
			transport: target.transport,
			endpoint: target.endpoint,
			configHash: config.hash,
		};

		try {
			await this.hook("T3", modeId);
			await applyModel(this.port, target); // T3
			await this.hook("T4", modeId);
			this.port.setThinkingLevel(target.thinkingLevel); // T4 (setModel resets thinking)
			await this.hook("T5", modeId);
			this.port.setActiveTools(target.tools); // T5
			await this.hook("T6", modeId);
			const mismatch = verify(this.port, expected); // T6
			if (mismatch) {
				throw new StepError("VERIFY_FAILED", `effective ${mismatch.field} differs after apply`, mismatch);
			}
		} catch (e) {
			const err = e instanceof StepError ? e : new StepError("APPLY_FAILED", (e as Error).message);
			return this.failAfterMutation(modeId, reason, requestToken, previousModeId, snap, {
				code: err.code,
				message: err.message,
				field: err.mismatch?.field,
				expected: err.mismatch?.expected,
				actual: err.mismatch?.actual,
			});
		}

		// T7 — logical commit with read-back (ADR-0002 §4.5)
		await this.hook("T7", modeId);
		const entry: TransitionEntry = {
			protocol: PROTOCOL_VERSION,
			instanceId: this.instanceId,
			ok: true,
			modeId,
			previousModeId,
			reason,
			requestToken,
			commitToken,
			configHash: config.hash,
			applied: {
				provider: expected.provider,
				modelId: expected.modelId,
				api: expected.api,
				thinkingLevel: expected.thinkingLevel,
				tools: expected.tools,
				transport: expected.transport,
				endpoint: { ...expected.endpoint },
			},
			stateAfter: { state: "READY", modeId },
			at: this.now(),
		};
		stripUndefined(entry);
		let appendThrew = false;
		try {
			assertValid("transition", TransitionEntrySchema, entry);
			this.port.appendEntry(ENTRY_TRANSITION, entry);
		} catch {
			appendThrew = true;
		}
		let committedId: string | undefined;
		let readbackFailed = false;
		try {
			committedId = this.port
				.branch()
				.find(
					(b) =>
						b.type === "custom" &&
						b.customType === ENTRY_TRANSITION &&
						(b.data as { commitToken?: string } | undefined)?.commitToken === commitToken,
				)?.id;
		} catch {
			readbackFailed = true;
		}
		if (readbackFailed || (!committedId && !appendThrew)) {
			this.block(
				"COMMIT_UNKNOWN",
				"the transition entry could not be confirmed in the session journal",
				"run /mode <id> or restart Pi; state is re-derived from the configuration",
			);
			return { ok: false, code: "COMMIT_UNKNOWN", message: "commit outcome unknown" };
		}
		if (!committedId) {
			return this.failAfterMutation(modeId, reason, requestToken, previousModeId, snap, {
				code: "COMMIT_FAILED",
				message: "appending the transition entry failed",
			});
		}

		// T8 — state then publication
		this.seenEndpoints.set(endpointKey(expected.provider, expected.modelId), { ...expected.endpoint });
		this.dispatch({ type: "transition-commit", binding: { kind: "mode", modeId, expected } });
		await this.hook("T8", modeId);
		return { ok: true, config: expected, entryId: committedId };
	}

	private async hook(step: string, target: string): Promise<void> {
		if (this.opts.hooks?.beforeStep) await this.opts.hooks.beforeStep(step, target);
	}

	private findTokenEntry(token: string): string | null {
		try {
			for (const b of this.port.branch()) {
				if (b.type !== "custom" || b.customType !== ENTRY_TRANSITION) continue;
				const d = b.data as { requestToken?: string; instanceId?: string | null } | undefined;
				if (d?.requestToken === token && (d.instanceId ?? null) === this.instanceId) return b.id;
			}
		} catch {
			/* branch unreadable: fall back to in-memory set */
		}
		return null;
	}

	/** Failure at T1 (no Pi mutation): restore the pre-attempt state. */
	private failWithoutMutation(
		modeId: string,
		reason: TransitionReason,
		requestToken: string | undefined,
		previousModeId: string | undefined,
		error: ResolveError,
	): TransitionResult {
		this.dispatch({ type: "transition-restored" });
		if (this.state.s === "BLOCKED" && this.state.code === "INIT_FAILED") {
			this.state = { ...this.state, message: `${error.code}: ${error.message}` };
			this.publish();
		}
		this.writeAttemptEntry({ ok: false, modeId, previousModeId, reason, requestToken, error });
		this.port.notify(`pi-mode-manager: cannot activate mode "${modeId}" (${error.code}): ${error.message}`, "error");
		return { ok: false, code: error.code, message: error.message, field: error.field };
	}

	/** Failure at T3–T7: runtime rollback, then the pre-attempt state, or BLOCKED. */
	private async failAfterMutation(
		modeId: string,
		reason: TransitionReason,
		requestToken: string | undefined,
		previousModeId: string | undefined,
		snap: ReturnType<typeof snapshot>,
		error: { code: string; message: string; field?: string; expected?: string; actual?: string },
	): Promise<TransitionResult> {
		const st = this.state;
		const restored = await rollback(this.port, snap);
		if (restored && st.s === "TRANSITIONING" && st.fromState !== "INITIALIZING") {
			// Verify the restored runtime still matches the previous binding before trusting it.
			const prev = st.from;
			if (prev?.kind === "mode" && verify(this.port, prev.expected)) {
				this.block("ROLLBACK_FAILED", "runtime after rollback does not match the previous mode", "run /mode <id>");
			} else {
				this.dispatch({ type: "transition-restored" });
			}
		} else if (restored) {
			this.block("APPLY_FAILED", `${error.code}: ${error.message}`, "fix the cause and run /mode <id>");
		} else {
			this.block("ROLLBACK_FAILED", `${error.code}: ${error.message}; rollback could not be verified`, "run /mode <id> or restart Pi");
		}
		this.writeAttemptEntry({ ok: false, modeId, previousModeId, reason, requestToken, error, rolledBack: restored });
		this.port.notify(`pi-mode-manager: mode "${modeId}" not activated (${error.code}): ${error.message}`, "error");
		return { ok: false, code: error.code, message: error.message, field: error.field };
	}

	private stateAfter(): TransitionEntry["stateAfter"] {
		const st = this.state;
		const b = bindingOf(st);
		if (st.s === "BLOCKED") return { state: "BLOCKED", blockCode: st.code };
		if (st.s === "READY" || st.s === "RUNNING" || st.s === "TRANSITIONING") {
			return b?.kind === "mode" ? { state: "READY", modeId: b.modeId } : { state: "READY" };
		}
		return { state: "BLOCKED", blockCode: "INIT_FAILED" };
	}

	/** Every attempt produces exactly one transition entry (ADR-0003 §4.1); failures to write are only reported. */
	private writeAttemptEntry(e: {
		ok: false;
		modeId: string;
		previousModeId?: string;
		reason: TransitionReason;
		requestToken?: string;
		error: TransitionEntry["error"];
		rolledBack?: boolean;
	}): void {
		if (!this.config) return;
		const entry: TransitionEntry = {
			protocol: PROTOCOL_VERSION,
			instanceId: this.instanceId,
			ok: false,
			modeId: e.modeId,
			previousModeId: e.previousModeId,
			reason: e.reason,
			requestToken: e.requestToken,
			commitToken: this.token(),
			configHash: this.config.hash,
			stateAfter: this.stateAfter(),
			error: e.error ? { ...e.error } : undefined,
			rolledBack: e.rolledBack,
			at: this.now(),
		};
		stripUndefined(entry);
		if (entry.error) stripUndefined(entry.error);
		try {
			assertValid("transition", TransitionEntrySchema, entry);
			this.port.appendEntry(ENTRY_TRANSITION, entry);
		} catch (err) {
			this.port.notify(`pi-mode-manager: failed to record transition attempt: ${(err as Error).message}`, "warning");
		}
	}

	// ------------------------------------------------------------------ drift (ADR-0002 §5.3)

	/** Compares actual runtime with the binding. Never called while INITIALIZING/TRANSITIONING. */
	checkDrift(source: string): void {
		const st = this.state;
		if (!isServing(st)) return;
		const b = st.binding;
		const actual = this.port.currentModel();
		if (b.kind === "unmanaged") {
			const allowed = this.config?.allowedProviders;
			if (allowed && actual && !allowed.includes(actual.provider)) {
				this.blockAndAbort("DRIFT", `provider "${actual.provider}" is not in allowedProviders (${source})`);
				return;
			}
			const extra = this.port.getActiveTools().filter((t) => !b.toolCeiling.includes(t));
			if (extra.length) this.port.setActiveTools(this.port.getActiveTools().filter((t) => b.toolCeiling.includes(t)));
			return;
		}
		const exp = b.expected;
		if (!actual) {
			this.blockAndAbort("DRIFT", `no active model (${source})`);
			return;
		}
		const info = this.safe(() => this.port.providerInfo(actual.provider), { extensionOverride: false });
		const modelDrift = actual.provider !== exp.provider || actual.id !== exp.modelId || actual.api !== exp.api;
		if (!modelDrift && (actual.baseUrl !== exp.endpoint.modelBaseUrl || info.extensionOverride !== exp.endpoint.extensionOverride)) {
			this.blockAndAbort(
				"ENDPOINT_CHANGED",
				`endpoint changed for ${exp.provider}/${exp.modelId}: ${exp.endpoint.modelBaseUrl} → ${actual.baseUrl}${info.extensionOverride ? " (provider re-registered by an extension)" : ""}`,
			);
			return;
		}
		const thinking = this.port.getThinkingLevel();
		const thinkingDrift = thinking !== exp.thinkingLevel;
		if (modelDrift || thinkingDrift) {
			const allowed = this.config?.allowedProviders;
			if (this.manualOverrideAllowed && (!allowed || allowed.includes(actual.provider))) {
				this.enterUnmanaged(modelDrift ? "external_model_change" : "external_thinking_change");
				return;
			}
			this.blockAndAbort(
				"DRIFT",
				modelDrift
					? `model changed outside the mode manager: expected ${exp.provider}/${exp.modelId}, actual ${actual.provider}/${actual.id} (${source})`
					: `thinking level changed outside the mode manager: expected ${exp.thinkingLevel}, actual ${thinking} (${source})`,
			);
			return;
		}
		// Tool drift
		const active = this.port.getActiveTools();
		const extra = active.filter((t) => !exp.tools.includes(t));
		const missing = exp.tools.filter((t) => !active.includes(t));
		const registered = new Set(this.port.allToolNames());
		const unregisteredMissing = missing.filter((t) => !registered.has(t));
		if (extra.length || missing.length) {
			const entry = { protocol: PROTOCOL_VERSION, modeId: b.modeId, extra, missing: unregisteredMissing, at: this.now() };
			try {
				assertValid("tool-drift", ToolDriftEntrySchema, entry);
				this.port.appendEntry(ENTRY_TOOL_DRIFT, entry);
			} catch {
				/* diagnostic only */
			}
			if (unregisteredMissing.length) {
				this.blockAndAbort("TOOLS_DRIFT", `required tools disappeared: ${unregisteredMissing.join(", ")}`);
				return;
			}
			this.port.setActiveTools(exp.tools); // re-narrow (restores configuration; never widens)
			if ([...this.port.getActiveTools()].sort().join(",") !== exp.tools.join(",")) {
				this.blockAndAbort("TOOLS_DRIFT", "active tools could not be restored to the mode's tool set");
			}
		}
	}

	private blockAndAbort(code: BlockCode, message: string): void {
		const running = this.state.s === "RUNNING";
		this.block(code, message, code === "DRIFT" ? "run /mode <id> to re-apply a mode" : "run /mode <id> after checking the cause");
		if (running) this.safe(() => this.port.abort(), undefined);
	}

	private enterUnmanaged(cause: "external_model_change" | "external_thinking_change" | "mode_off"): void {
		const st = this.state;
		const b = bindingOf(st);
		const lastModeId = b?.kind === "mode" ? b.modeId : b?.kind === "unmanaged" ? b.lastModeId : undefined;
		const toolCeiling = b?.kind === "mode" ? b.expected.tools : b?.kind === "unmanaged" ? b.toolCeiling : [];
		const binding = { kind: "unmanaged" as const, lastModeId, toolCeiling, since: this.now() };
		if (!this.dispatch({ type: "unmanaged", binding })) return;
		const m = this.port.currentModel();
		const entry = {
			protocol: PROTOCOL_VERSION,
			cause,
			lastModeId,
			actual: { provider: m?.provider ?? "", modelId: m?.id ?? "", thinkingLevel: this.port.getThinkingLevel() },
			toolCeiling,
			at: this.now(),
		};
		stripUndefined(entry);
		try {
			assertValid("unmanaged", UnmanagedEntrySchema, entry);
			this.port.appendEntry(ENTRY_UNMANAGED, entry);
		} catch {
			/* diagnostic */
		}
		this.port.notify(`pi-mode-manager: UNMANAGED (${cause}); no mode label applies. /mode <id> returns to managed mode.`, "warning");
		const extra = this.port.getActiveTools().filter((t) => !toolCeiling.includes(t));
		if (extra.length) this.port.setActiveTools(this.port.getActiveTools().filter((t) => toolCeiling.includes(t)));
	}

	modeOff(): { ok: boolean; message: string } {
		if (!this.manualOverrideAllowed) return { ok: false, message: "manual override is disabled (allowManualOverride=false or --mode-strict)" };
		if (this.state.s !== "READY") return { ok: false, message: `cannot leave managed mode in state ${this.state.s}` };
		this.enterUnmanaged("mode_off");
		return { ok: true, message: "left managed mode (UNMANAGED)" };
	}

	// ------------------------------------------------------------------ gates (ADR-0002 §6)

	/** Whether provider requests are currently permitted (L2/L3/L4 share this). */
	requestsAllowed(source: string): GateDecision {
		const st = this.state;
		if (st.s === "DISABLED") return { allow: true };
		if (!isServing(st)) return { allow: false, reason: `state ${st.s}${st.s === "BLOCKED" ? `(${st.code})` : ""}` };
		this.checkDrift(source);
		const after = this.state;
		if (!isServing(after)) return { allow: false, reason: `state ${after.s}${after.s === "BLOCKED" ? `(${after.code})` : ""}` };
		return { allow: true };
	}

	/** L1 input gate. */
	inputAllowed(): GateDecision {
		const st = this.state;
		if (st.s === "DISABLED") return { allow: true };
		if (st.s === "RUNNING") return { allow: true };
		return this.requestsAllowed("input");
	}

	/** L6 tool gate. */
	toolAllowed(toolName: string, input: unknown): GateDecision {
		const st = this.state;
		if (st.s === "DISABLED") return { allow: true };
		if (!isServing(st)) return { allow: false, reason: `pi-mode-manager: tools are blocked in state ${st.s}` };
		const allowlist = this.allowlist();
		if (!allowlist.includes(toolName)) {
			const label = st.binding.kind === "mode" ? `mode "${st.binding.modeId}"` : "UNMANAGED (tool ceiling)";
			return { allow: false, reason: `pi-mode-manager: tool "${toolName}" is not allowed in ${label}` };
		}
		if (st.binding.kind === "mode") {
			const mode = this.config?.modes.get(st.binding.modeId);
			if (mode) {
				const d = pathPolicyDecision(toolName, input, mode.pathPolicy, this.safe(() => this.port.cwd(), process.cwd()));
				if (!d.allow) return d;
			}
		}
		return { allow: true };
	}

	allowlist(): string[] {
		const b = bindingOf(this.state);
		if (!b) return [];
		return b.kind === "mode" ? b.expected.tools : b.toolCeiling;
	}

	/** Mode instructions for the system prompt section "mode" (READY/RUNNING with a mode binding). */
	modeInstructions(): string | undefined {
		const b = bindingOf(this.state);
		if (!isServing(this.state) || b?.kind !== "mode") return undefined;
		const text = this.config?.modes.get(b.modeId)?.instructionText;
		return text ? text : undefined;
	}

	// ------------------------------------------------------------------ lifecycle hooks

	onAgentStart(): void {
		this.openRuns++;
		if (this.state.s === "READY") this.dispatch({ type: "agent-start", at: this.now() });
	}

	async onAgentSettled(): Promise<void> {
		this.openRuns = 0;
		if (this.state.s === "RUNNING") {
			this.checkDrift("agent_settled");
			if (this.state.s === "RUNNING") this.dispatch({ type: "agent-settled" });
		}
		this.retryPublishIfDirty();
		if (this.staleAfterReload && this.state.s === "READY") await this.reapplyAfterReload();
	}

	onExternalModelOrThinkingChange(source: string): void {
		if (this.state.s === "TRANSITIONING" || this.state.s === "INITIALIZING") return; // events of our own transition
		this.checkDrift(source);
	}

	// ------------------------------------------------------------------ reload

	async reload(next: ConfigState): Promise<{ ok: boolean; message: string }> {
		if (next.status === "invalid") {
			if (this.configState.status === "ok") {
				return { ok: false, message: `new configuration is invalid; keeping the current one. ${next.message}` };
			}
			this.configState = next;
			this.block("CONFIG_INVALID", `invalid mode configuration ${next.path}: ${next.message}`, "fix the file and run /mode reload");
			return { ok: false, message: next.message };
		}
		if (next.status === "absent") {
			return { ok: false, message: `configuration file not found at ${next.path}; keeping the current state` };
		}
		const old = this.config;
		this.configState = next;
		const st = this.state;
		if (st.s === "BLOCKED" && st.code === "CONFIG_INVALID") {
			this.dispatch({ type: "init-begin" });
			const target = this.computeStartTarget("reload");
			if (!target.ok) {
				this.block(target.code, target.message, target.remedy);
				return { ok: false, message: target.message };
			}
			const r = await this.transition(target.modeId, target.reason, undefined, { fromSessionStart: true });
			if (!r.ok && this.state.s === "TRANSITIONING") this.block("INIT_FAILED", `${r.code}: ${r.message}`, "run /mode <id>");
			return r.ok ? { ok: true, message: `configuration loaded; mode ${target.modeId} active` } : { ok: false, message: r.message };
		}
		const b = bindingOf(st);
		if (b?.kind === "mode") {
			const before = old?.modes.get(b.modeId);
			const after = next.config.modes.get(b.modeId);
			if (!after) {
				this.block(
					"MODE_REMOVED",
					`the active mode "${b.modeId}" was removed from the configuration`,
					`run /mode <id> (available: ${[...next.config.modes.keys()].join(", ")})`,
				);
				return { ok: false, message: "active mode removed" };
			}
			if (!before || before.defHash !== after.defHash) {
				if (this.state.s === "READY") {
					const r = await this.transition(b.modeId, "user");
					return r.ok ? { ok: true, message: `configuration reloaded; mode ${b.modeId} re-applied` } : { ok: false, message: r.message };
				}
				this.staleAfterReload = true;
				return { ok: true, message: `configuration reloaded; mode ${b.modeId} will be re-applied when idle` };
			}
		}
		return { ok: true, message: "configuration reloaded (active mode unchanged)" };
	}

	private async reapplyAfterReload(): Promise<void> {
		this.staleAfterReload = false;
		const b = bindingOf(this.state);
		if (b?.kind === "mode") await this.transition(b.modeId, "user");
	}

	/** Whether a reload left the active mode stale (re-applied at the next idle point). */
	get stale(): boolean {
		return this.staleAfterReload;
	}

	get runsOpen(): number {
		return this.openRuns;
	}
}

function stripUndefined(o: Record<string, unknown> | object): void {
	const r = o as Record<string, unknown>;
	for (const k of Object.keys(r)) if (r[k] === undefined) delete r[k];
}

/** Advisory path policy for Pi's file tools (ADR-0010 §5.8). */
export function pathPolicyDecision(
	toolName: string,
	input: unknown,
	policy: { writeScope: "cwd" | "any"; denyPaths: string[] },
	cwd: string,
): GateDecision {
	if (!READ_LIKE_TOOLS.has(toolName) && !WRITE_LIKE_TOOLS.has(toolName)) return { allow: true };
	const raw = (input as { path?: unknown } | undefined)?.path;
	const p = typeof raw === "string" && raw.length > 0 ? raw.replace(/^@/, "") : ".";
	const abs = isAbsolute(p) ? resolve(p) : resolve(cwd, p);
	const rel = relative(cwd, abs);
	const inside = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
	if (WRITE_LIKE_TOOLS.has(toolName) && policy.writeScope === "cwd" && !inside) {
		return { allow: false, reason: `pi-mode-manager: ${toolName} outside the working directory is not allowed in this mode` };
	}
	for (const d of policy.denyPaths) {
		const norm = d.replace(/\/+$/, "");
		if (inside && (rel === norm || rel.startsWith(`${norm}${sep}`) || rel.startsWith(`${norm}/`))) {
			return { allow: false, reason: `pi-mode-manager: path "${rel}" is denied by the mode's path policy` };
		}
	}
	return { allow: true };
}
