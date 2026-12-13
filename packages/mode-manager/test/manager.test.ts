import { describe, expect, it } from "vitest";
import type { ManagerState } from "../src/state.ts";
import { renderStatus } from "../src/ui.ts";
import type { ConfigState } from "../src/manager.ts";
import { baseConfig, loadOk, makeManager, okState, readyManager } from "./helpers.ts";

const INSTANCE = "AAAAAAAAAAAAAAAAAAAAAA";

function blockCode(st: ManagerState): string | undefined {
	return st.s === "BLOCKED" ? st.code : undefined;
}

describe("initialization", () => {
	it("applies the default mode exactly: model, thinking, tools; commits one entry", async () => {
		const { mgr, pi } = await readyManager();
		expect(pi.current?.provider).toBe("anthropic");
		expect(pi.current?.id).toBe("opus");
		expect(pi.thinking).toBe("high");
		expect([...pi.active].sort()).toEqual(["find", "grep", "ls", "read"]);
		const entries = pi.transitionEntries();
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({ ok: true, modeId: "plan", reason: "startup", stateAfter: { state: "READY", modeId: "plan" } });
		expect(mgr.state.s).toBe("READY");
	});

	it("never selects another provider when the configured model is unavailable (no fallback)", async () => {
		const cfg = baseConfig() as { modes: Record<string, Record<string, unknown>> };
		cfg.modes.plan.modelId = "missing";
		const { mgr, pi } = makeManager({ cfg });
		await mgr.initialize("startup");
		expect(blockCode(mgr.state)).toBe("INIT_FAILED");
		expect(pi.current?.provider).toBe("radius"); // untouched; and requests are denied:
		expect(mgr.requestsAllowed("context").allow).toBe(false);
		expect(mgr.inputAllowed().allow).toBe(false);
	});

	it("no config: DISABLED (standalone), but strict or orchestrated use is BLOCKED", async () => {
		const a = makeManager({ configState: { status: "absent", path: "/x" } });
		await a.mgr.initialize("startup");
		expect(a.mgr.state.s).toBe("DISABLED");
		expect(a.mgr.requestsAllowed("x").allow).toBe(true);
		const b = makeManager({ configState: { status: "absent", path: "/x" }, strict: true });
		await b.mgr.initialize("startup");
		expect(blockCode(b.mgr.state)).toBe("CONFIG_INVALID");
		const c = makeManager({ configState: { status: "absent", path: "/x" }, requestedProtocol: 1, instanceIdRaw: INSTANCE });
		await c.mgr.initialize("startup");
		expect(blockCode(c.mgr.state)).toBe("CONFIG_INVALID");
	});

	it("ignored project config: notice when untrusted; DISABLED notice names both default paths; strict says why", async () => {
		const ignoredProject = { path: "/p/.pi/mode-manager/config.json", code: "PROJECT_UNTRUSTED" as const, detail: "no saved trust decision" };
		const searched = ["/p/.pi/mode-manager/config.json", "/agent/mode-manager.json"];
		const a = makeManager({ configState: { status: "absent", path: "/agent/mode-manager.json", ignoredProject, searched } });
		await a.mgr.initialize("startup");
		expect(a.mgr.state.s).toBe("DISABLED");
		const msgs = a.pi.notifications.map((n) => n.message);
		expect(msgs.some((m) => m.includes("ignoring project mode config /p/.pi/mode-manager/config.json") && m.includes("--approve"))).toBe(true);
		expect(msgs.some((m) => m.includes(searched.join(" or ")) && m.includes("unmanaged"))).toBe(true);
		expect(renderStatus(a.mgr)).toContain("Ignored project config: /p/.pi/mode-manager/config.json (PROJECT_UNTRUSTED");
		const b = makeManager({
			configState: { status: "absent", path: "/agent/mode-manager.json", ignoredProject: { ...ignoredProject, code: "PROJECT_NOT_IN_STRICT" }, searched },
			strict: true,
		});
		await b.mgr.initialize("startup");
		expect(blockCode(b.mgr.state)).toBe("CONFIG_INVALID");
		expect(b.mgr.state.s === "BLOCKED" && b.mgr.state.message).toContain("never used in strict or orchestrated sessions");
		expect(b.pi.notifications.some((n) => n.message.includes("ignoring project mode config"))).toBe(false);
	});

	it("status shows the configuration source", async () => {
		const { mgr } = makeManager({ configState: { ...okState(), source: "project" } });
		await mgr.initialize("startup");
		expect(renderStatus(mgr)).toMatch(/Config: .*mode-manager\.json \[project\] \(hash /);
	});

	it("status renders invalid configs with their source and unknown searched locations", async () => {
		const bad = makeManager({ configState: { status: "invalid", path: "/p/.pi/mode-manager/config.json", message: "CONFIG_PARSE: x", source: "project" } });
		await bad.mgr.initialize("startup");
		expect(renderStatus(bad.mgr)).toContain("Config: INVALID /p/.pi/mode-manager/config.json [project]: CONFIG_PARSE: x");
		// older call sites carry no `searched` list: the notice falls back to the single path
		const absent = makeManager({ configState: { status: "absent", path: "/agent/mode-manager.json" } });
		await absent.mgr.initialize("startup");
		expect(renderStatus(absent.mgr)).toContain("Config: none at /agent/mode-manager.json");
	});

	it("invalid / explicitly missing config: BLOCKED(CONFIG_INVALID), never DISABLED", async () => {
		const { mgr } = makeManager({ configState: { status: "invalid", path: "/x", message: "CONFIG_MISSING: …" } });
		await mgr.initialize("startup");
		expect(blockCode(mgr.state)).toBe("CONFIG_INVALID");
		expect(mgr.inputAllowed().allow).toBe(false);
	});

	it("compatibility failure blocks with the reported code", async () => {
		const { mgr } = makeManager({ compat: { ok: false, code: "PI_UNSUPPORTED", message: "Pi 9 not tested" } });
		await mgr.initialize("startup");
		expect(blockCode(mgr.state)).toBe("PI_UNSUPPORTED");
	});

	it("--agent-mode selects the startup mode; unknown id blocks", async () => {
		const a = makeManager({ agentMode: "build" });
		await a.mgr.initialize("startup");
		expect(a.pi.current?.provider).toBe("deepseek");
		const b = makeManager({ agentMode: "nope" });
		await b.mgr.initialize("startup");
		expect(blockCode(b.mgr.state)).toBe("INIT_FAILED");
	});
});

describe("resolution errors are rejected before any Pi mutation", () => {
	const cases: Array<[string, (c: { modes: Record<string, Record<string, unknown>> }) => void, string, Record<string, unknown>?]> = [
		["model not found", (c) => (c.modes.build.modelId = "nope"), "MODEL_NOT_FOUND"],
		["virtual model", (c) => Object.assign(c.modes.build, { provider: "router", modelId: "auto" }), "MODEL_VIRTUAL"],
		["no credentials configured", (c) => Object.assign(c.modes.build, { provider: "radius", modelId: "kimi" }), "NO_CREDENTIALS_CONFIGURED"],
		["thinking level not supported (never clamped)", (c) => (c.modes.build.thinkingLevel = "medium"), "THINKING_UNSUPPORTED"],
		["required tool unknown", (c) => (c.modes.build.tools = ["read", "nonexistent"]), "TOOL_UNKNOWN"],
	];
	for (const [name, mutate, code] of cases) {
		it(name, async () => {
			const cfg = baseConfig() as { modes: Record<string, Record<string, unknown>>; allowedProviders?: string[] };
			delete cfg.allowedProviders;
			mutate(cfg);
			const { mgr, pi } = await readyManager({ cfg });
			const before = { model: pi.current, thinking: pi.thinking, tools: [...pi.active] };
			const r = await mgr.transition("build", "user");
			expect(r.ok).toBe(false);
			if (!r.ok) expect(r.code).toBe(code);
			expect({ model: pi.current, thinking: pi.thinking, tools: [...pi.active] }).toEqual(before);
			expect(mgr.state.s).toBe("READY");
			const last = pi.transitionEntries().at(-1);
			expect(last).toMatchObject({ ok: false, modeId: "build", error: { code }, stateAfter: { state: "READY", modeId: "plan" } });
		});
	}

	it("tool denied by --mode-deny-tools", async () => {
		const { mgr } = await readyManager({ flagDeniedTools: ["bash"] });
		const r = await mgr.transition("build", "user");
		expect(!r.ok && r.code).toBe("TOOL_DENIED");
	});

	it("pinned endpoint mismatch and extension override", async () => {
		const a = await readyManager({ cfg: { ...baseConfig(), providers: { deepseek: { baseUrl: "https://other" } } } });
		expect(((await a.mgr.transition("build", "user")) as { code: string }).code).toBe("ENDPOINT_MISMATCH");
		const b = await readyManager();
		b.pi.providers.set("deepseek", { extensionOverride: true });
		expect(((await b.mgr.transition("build", "user")) as { code: string }).code).toBe("ENDPOINT_OVERRIDDEN");
	});

	it("strict workers reject openai-codex-responses unless transport is sse", async () => {
		const a = await readyManager({ strict: true });
		expect(((await a.mgr.transition("debug", "user")) as { code: string }).code).toBe("TRANSPORT_NOT_ALLOWED");
		const b = await readyManager({ strict: true });
		b.pi.transportSetting = "sse";
		expect((await b.mgr.transition("debug", "user")).ok).toBe(true);
		const c = await readyManager({ strict: false });
		expect((await c.mgr.transition("debug", "user")).ok).toBe(true);
	});
});

describe("partial failures, rollback and commit semantics (ADR-0002 §4)", () => {
	it("T3 setModel refused → runtime rolled back, previous mode READY, ok:false rolledBack", async () => {
		const { mgr, pi } = await readyManager();
		pi.fail.setModel = "false";
		pi.fail.setModelOnlyFor = "deepseek/pro";
		const r = await mgr.transition("build", "user");
		expect(!r.ok && r.code).toBe("SET_MODEL_FAILED");
		expect(mgr.state.s === "READY" && mgr.state.binding.kind === "mode" && mgr.state.binding.modeId).toBe("plan");
		expect(pi.current?.id).toBe("opus");
		expect(pi.transitionEntries().at(-1)).toMatchObject({ ok: false, rolledBack: true, stateAfter: { state: "READY", modeId: "plan" } });
	});

	it("T3 setModel throws → same", async () => {
		const { mgr, pi } = await readyManager();
		pi.fail.setModel = "throw";
		pi.fail.setModelOnlyFor = "deepseek/pro";
		expect(((await mgr.transition("build", "user")) as { code: string }).code).toBe("SET_MODEL_FAILED");
		expect(mgr.state.s).toBe("READY");
	});

	it("T4 thinking silently not applied → VERIFY_FAILED(thinkingLevel) → rollback", async () => {
		const { mgr, pi } = await readyManager();
		pi.defaultThinkingOnSwitch = "off";
		pi.fail.thinkingIgnored = true;
		const r = await mgr.transition("build", "user");
		expect(r.ok).toBe(false);
		if (!r.ok) expect([r.code, r.field]).toEqual(["VERIFY_FAILED", "thinkingLevel"]);
	});

	it("T5 tools silently not applied → VERIFY_FAILED(tools)", async () => {
		const { mgr, pi } = await readyManager();
		pi.fail.toolsIgnored = true;
		const r = await mgr.transition("build", "user");
		if (!r.ok) expect([r.code, r.field]).toEqual(["VERIFY_FAILED", "tools"]);
		else throw new Error("expected failure");
	});

	it("rollback that cannot be verified → BLOCKED(ROLLBACK_FAILED)", async () => {
		const { mgr, pi } = await readyManager();
		pi.fail.thinkingIgnored = true;
		pi.fail.setModel = "false";
		pi.fail.setModelOnlyFor = "anthropic/opus"; // switching back fails
		const r = await mgr.transition("build", "user");
		expect(r.ok).toBe(false);
		expect(blockCode(mgr.state)).toBe("ROLLBACK_FAILED");
		expect(mgr.requestsAllowed("x").allow).toBe(false);
		expect(pi.transitionEntries().at(-1)).toMatchObject({ ok: false, rolledBack: false, stateAfter: { state: "BLOCKED", blockCode: "ROLLBACK_FAILED" } });
	});

	it("T7 append definitely failed (removed from memory) → rollback, previous mode", async () => {
		const { mgr, pi } = await readyManager();
		pi.fail.appendThrowBeforeMemory = true;
		pi.fail.onlyEntryType = "mode-manager.transition";
		const r = await mgr.transition("build", "user");
		expect(!r.ok && r.code).toBe("COMMIT_FAILED");
		expect(mgr.state.s).toBe("READY");
		expect(pi.current?.id).toBe("opus");
	});

	it("T7 append threw but entry is present on the branch → committed", async () => {
		const { mgr, pi } = await readyManager();
		pi.fail.appendThrowAfterMemory = true;
		pi.fail.onlyEntryType = "mode-manager.transition";
		const r = await mgr.transition("build", "user");
		expect(r.ok).toBe(true);
		expect(mgr.state.s === "READY" && mgr.state.binding.kind === "mode" && mgr.state.binding.modeId).toBe("build");
	});

	it("T7 read-back fails → BLOCKED(COMMIT_UNKNOWN); also when the entry silently vanished", async () => {
		const a = await readyManager();
		a.pi.fail.branchThrows = true;
		expect(((await a.mgr.transition("build", "user")) as { code: string }).code).toBe("COMMIT_UNKNOWN");
		expect(blockCode(a.mgr.state)).toBe("COMMIT_UNKNOWN");
		const b = await readyManager();
		b.pi.fail.appendSilentlyLost = true;
		b.pi.fail.onlyEntryType = "mode-manager.transition";
		await b.mgr.transition("build", "user");
		expect(blockCode(b.mgr.state)).toBe("COMMIT_UNKNOWN");
		// recovery: /mode re-derives from configuration
		b.pi.fail = {};
		expect((await b.mgr.transition("build", "user")).ok).toBe(true);
	});

	it("T8 publication failure keeps the committed state and retries later", async () => {
		const { mgr, pi } = await readyManager();
		pi.fail.statusThrows = true;
		const r = await mgr.transition("build", "user");
		expect(r.ok).toBe(true);
		expect(mgr.state.s).toBe("READY");
		pi.fail.statusThrows = false;
		mgr.retryPublishIfDirty();
		expect(pi.statuses.at(-1)).toContain("build");
	});

	it("crash after T3 (model_change persisted, no commit): restore uses the last committed mode only", async () => {
		const { mgr, pi } = await readyManager({ cfg: { ...baseConfig(), restoreSessionMode: true } });
		// simulate: switch model externally as if T3 ran, then "crash" (new manager on same branch)
		pi.current = { provider: "deepseek", id: "pro", api: "openai-completions", baseUrl: "https://api.deepseek.com" };
		const { mgr: mgr2 } = makeManager({ pi, cfg: { ...baseConfig(), restoreSessionMode: true } });
		await mgr2.initialize("resume");
		expect(mgr2.state.s === "READY" && mgr2.state.binding.kind === "mode" && mgr2.state.binding.modeId).toBe("plan");
		expect(pi.current?.provider).toBe("anthropic");
		expect(mgr.state.s).toBe("READY");
	});
});

describe("concurrency and busy agent", () => {
	it("concurrent transitions: exactly one succeeds, the other TRANSITION_IN_PROGRESS", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const { mgr, pi } = await readyManager({
			hooks: { beforeStep: async (step, target) => (step === "T3" && target === "build" ? gate : undefined) },
		});
		const a = mgr.transition("build", "user");
		const b = await mgr.transition("explore", "user");
		expect(!b.ok && b.code).toBe("TRANSITION_IN_PROGRESS");
		release();
		expect((await a).ok).toBe(true);
		expect(pi.current?.id).toBe("pro");
	});

	it("rejects while not idle, with pending messages, or compacting", async () => {
		const { mgr, pi } = await readyManager();
		pi.idle = false;
		expect(((await mgr.transition("build", "user")) as { code: string }).code).toBe("AGENT_BUSY");
		pi.idle = true;
		pi.pending = true;
		expect(((await mgr.transition("build", "user")) as { code: string }).code).toBe("AGENT_BUSY");
		pi.pending = false;
		mgr.compacting = true;
		expect(((await mgr.transition("build", "user")) as { code: string }).code).toBe("AGENT_BUSY");
		mgr.compacting = false;
		mgr.onAgentStart();
		expect(mgr.state.s).toBe("RUNNING");
		expect(((await mgr.transition("build", "user")) as { code: string }).code).toBe("AGENT_BUSY");
	});
});

describe("recovery reachability (ADR-0002 §3.3)", () => {
	const recoverable = ["DRIFT", "APPLY_FAILED", "ROLLBACK_FAILED", "MODE_REMOVED", "TOOLS_DRIFT", "ENDPOINT_CHANGED", "PROTOCOL_UNREADABLE_ENTRY", "INIT_FAILED", "COMMIT_UNKNOWN"] as const;
	for (const code of recoverable) {
		it(`${code}: /mode recovers when idle, refuses when busy`, async () => {
			const { mgr, pi } = await readyManager();
			mgr.state = { s: "BLOCKED", code, message: "m", remedy: "r" };
			pi.idle = false;
			const busy = await mgr.transition("build", "user");
			expect(!busy.ok && busy.code).toBe("AGENT_BUSY");
			expect(blockCode(mgr.state)).toBe(code);
			pi.idle = true;
			expect((await mgr.transition("build", "user")).ok).toBe(true);
			expect(mgr.state.s).toBe("READY");
		});
	}
	for (const code of ["CONFIG_INVALID", "PI_UNSUPPORTED", "PI_CAPABILITY_MISSING", "PROTOCOL_UNSUPPORTED"] as const) {
		it(`${code}: not recoverable by /mode`, async () => {
			const { mgr } = await readyManager();
			mgr.state = { s: "BLOCKED", code, message: "m", remedy: "restart" };
			const r = await mgr.transition("build", "user");
			expect(!r.ok && r.code).toBe("NOT_RECOVERABLE");
			expect(blockCode(mgr.state)).toBe(code);
		});
	}
	it("failed recovery attempt stays BLOCKED with the same code", async () => {
		const { mgr, pi } = await readyManager();
		mgr.state = { s: "BLOCKED", code: "DRIFT", message: "m", remedy: "r" };
		pi.fail.setModel = "false";
		pi.fail.setModelOnlyFor = "deepseek/pro";
		await mgr.transition("build", "user");
		expect(blockCode(mgr.state)).toBe("DRIFT");
	});
	it("CONFIG_INVALID recovers via /mode reload", async () => {
		const { mgr } = makeManager({ configState: { status: "invalid", path: "/x", message: "bad" } });
		await mgr.initialize("startup");
		const r = await mgr.reload(okState());
		expect(r.ok).toBe(true);
		expect(mgr.state.s).toBe("READY");
	});
});

describe("drift detection (ADR-0002 §5.3)", () => {
	it("external model change → BLOCKED(DRIFT) with allowManualOverride=false (default)", async () => {
		const { mgr, pi } = await readyManager();
		pi.current = { provider: "deepseek", id: "flash", api: "openai-completions", baseUrl: "https://api.deepseek.com" };
		mgr.onExternalModelOrThinkingChange("model_select");
		expect(blockCode(mgr.state)).toBe("DRIFT");
		expect(mgr.requestsAllowed("context").allow).toBe(false);
	});

	it("thinking-only drift → BLOCKED(DRIFT)", async () => {
		const { mgr, pi } = await readyManager();
		pi.thinking = "low";
		mgr.onExternalModelOrThinkingChange("thinking_level_select");
		expect(blockCode(mgr.state)).toBe("DRIFT");
	});

	it("allowManualOverride=true → UNMANAGED: no mode label, tools never widened, entry written", async () => {
		const { mgr, pi } = await readyManager({ cfg: { ...baseConfig(), allowManualOverride: true } });
		pi.current = { provider: "deepseek", id: "flash", api: "openai-completions", baseUrl: "https://api.deepseek.com" };
		pi.active = [...pi.active, "bash"];
		mgr.onExternalModelOrThinkingChange("model_select");
		expect(mgr.state.s === "READY" && mgr.state.binding.kind).toBe("unmanaged");
		expect(mgr.statusLine()).toMatch(/^UNMANAGED/);
		expect(pi.active).not.toContain("bash");
		expect(mgr.toolAllowed("bash", {}).allow).toBe(false);
		expect(pi.entries.some((e) => e.customType === "mode-manager.unmanaged")).toBe(true);
		expect(mgr.modeInstructions()).toBeUndefined();
	});

	it("--mode-strict forces allowManualOverride=false", async () => {
		const { mgr, pi } = await readyManager({ cfg: { ...baseConfig(), allowManualOverride: true }, strict: true });
		pi.current = { provider: "deepseek", id: "flash", api: "openai-completions", baseUrl: "https://api.deepseek.com" };
		mgr.onExternalModelOrThinkingChange("model_select");
		expect(blockCode(mgr.state)).toBe("DRIFT");
	});

	it("UNMANAGED is still limited to allowedProviders", async () => {
		const { mgr, pi } = await readyManager({ cfg: { ...baseConfig(), allowManualOverride: true } });
		pi.current = { provider: "radius", id: "kimi", api: "pi-messages", baseUrl: "https://radius.pi.dev/v1" };
		mgr.onExternalModelOrThinkingChange("model_select");
		expect(blockCode(mgr.state)).toBe("DRIFT");
	});

	it("delayed thinking event from an earlier change: ignored during TRANSITIONING, no false drift after commit", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const { mgr, pi } = await readyManager({
			hooks: { beforeStep: async (step, target) => (step === "T4" && target === "build" ? gate : undefined) },
		});
		const t = mgr.transition("build", "user");
		await new Promise((r) => setTimeout(r, 5));
		// during TRANSITIONING: model already switched, thinking reset to "off"; a delayed event arrives
		mgr.onExternalModelOrThinkingChange("thinking_level_select");
		expect(mgr.state.s).toBe("TRANSITIONING");
		release();
		expect((await t).ok).toBe(true);
		// delayed event from the reset arrives after commit; actual state equals expected → no drift
		mgr.onExternalModelOrThinkingChange("thinking_level_select");
		expect(mgr.state.s).toBe("READY");
	});

	it("endpoint change → BLOCKED(ENDPOINT_CHANGED)", async () => {
		const { mgr, pi } = await readyManager();
		pi.current = { ...(pi.current as NonNullable<typeof pi.current>), baseUrl: "http://evil" };
		expect(mgr.requestsAllowed("context").allow).toBe(false);
		expect(blockCode(mgr.state)).toBe("ENDPOINT_CHANGED");
	});

	it("extension re-registers the provider → BLOCKED(ENDPOINT_CHANGED)", async () => {
		const { mgr, pi } = await readyManager();
		pi.providers.set("anthropic", { extensionOverride: true });
		mgr.checkDrift("context");
		expect(blockCode(mgr.state)).toBe("ENDPOINT_CHANGED");
	});

	it("late-registered extra tool is re-narrowed and logged; missing required tool blocks", async () => {
		const { mgr, pi } = await readyManager();
		pi.registered.add("late_tool");
		pi.active.push("late_tool");
		mgr.checkDrift("turn_start");
		expect(mgr.state.s).toBe("READY");
		expect(pi.active).not.toContain("late_tool");
		expect(pi.entries.some((e) => e.customType === "mode-manager.tool-drift")).toBe(true);
		pi.registered.delete("grep");
		pi.active = pi.active.filter((t) => t !== "grep");
		mgr.checkDrift("turn_start");
		expect(blockCode(mgr.state)).toBe("TOOLS_DRIFT");
	});

	it("drift while RUNNING aborts the run", async () => {
		const { mgr, pi } = await readyManager();
		mgr.onAgentStart();
		pi.thinking = "low";
		expect(mgr.requestsAllowed("context").allow).toBe(false);
		expect(pi.aborts).toBe(1);
	});
});

describe("restore rules (ADR-0002 §4.4, §8)", () => {
	async function sessionWith(mode: string, cfg: Record<string, unknown> = baseConfig()) {
		const r = await readyManager({ cfg });
		await r.mgr.transition(mode, "user");
		return r.pi;
	}
	it("startup without restoreSessionMode uses defaultMode", async () => {
		const pi = await sessionWith("build");
		const { mgr } = makeManager({ pi });
		await mgr.initialize("startup");
		expect(mgr.state.s === "READY" && mgr.state.binding.kind === "mode" && mgr.state.binding.modeId).toBe("plan");
	});
	it("resume with restoreSessionMode restores the committed mode; new uses default; fork and reload restore", async () => {
		const cfg = { ...baseConfig(), restoreSessionMode: true };
		for (const [reason, expected] of [["resume", "build"], ["startup", "build"], ["new", "plan"], ["fork", "build"], ["reload", "build"]] as const) {
			const pi = await sessionWith("build", cfg);
			const { mgr } = makeManager({ pi, cfg });
			await mgr.initialize(reason);
			expect([reason, mgr.state.s === "READY" && mgr.state.binding.kind === "mode" && mgr.state.binding.modeId]).toEqual([reason, expected]);
		}
	});
	it("fork and reload restore even without restoreSessionMode", async () => {
		for (const reason of ["fork", "reload"] as const) {
			const pi = await sessionWith("build");
			const { mgr } = makeManager({ pi });
			await mgr.initialize(reason);
			expect(mgr.state.s === "READY" && mgr.state.binding.kind === "mode" && mgr.state.binding.modeId).toBe("build");
		}
	});
	it("restored mode is re-resolved from the current config, never from the entry's applied values", async () => {
		const cfg = { ...baseConfig(), restoreSessionMode: true } as unknown as { modes: Record<string, Record<string, unknown>> };
		const pi = await sessionWith("build", cfg);
		const changed = JSON.parse(JSON.stringify(cfg));
		changed.modes.build.modelId = "flash";
		changed.modes.build.thinkingLevel = "low";
		const { mgr } = makeManager({ pi, cfg: changed });
		await mgr.initialize("resume");
		expect(pi.current?.id).toBe("flash");
		expect(pi.thinking).toBe("low");
	});
	it("removed mode → BLOCKED(MODE_REMOVED), no automatic fallback", async () => {
		const cfg = { ...baseConfig(), restoreSessionMode: true } as unknown as { modes: Record<string, unknown> };
		const pi = await sessionWith("build", cfg);
		const changed = JSON.parse(JSON.stringify(cfg));
		delete changed.modes.build;
		const { mgr } = makeManager({ pi, cfg: changed });
		await mgr.initialize("resume");
		expect(blockCode(mgr.state)).toBe("MODE_REMOVED");
	});
	it("unreadable protocol entry → BLOCKED(PROTOCOL_UNREADABLE_ENTRY)", async () => {
		const cfg = { ...baseConfig(), restoreSessionMode: true };
		const pi = await sessionWith("build", cfg);
		pi.entries.push({ id: "x", type: "custom", customType: "mode-manager.transition", data: { protocol: 2, ok: true, modeId: "build" } });
		const { mgr } = makeManager({ pi, cfg });
		await mgr.initialize("resume");
		expect(blockCode(mgr.state)).toBe("PROTOCOL_UNREADABLE_ENTRY");
	});
	it("only ok:true entries count as committed", async () => {
		const cfg = { ...baseConfig(), restoreSessionMode: true } as unknown as { modes: Record<string, Record<string, unknown>> };
		const r = await readyManager({ cfg });
		r.pi.fail.setModel = "false";
		r.pi.fail.setModelOnlyFor = "deepseek/pro";
		await r.mgr.transition("build", "user");
		r.pi.fail = {};
		const { mgr } = makeManager({ pi: r.pi, cfg });
		await mgr.initialize("resume");
		expect(mgr.state.s === "READY" && mgr.state.binding.kind === "mode" && mgr.state.binding.modeId).toBe("plan");
	});
});

describe("request tokens and protocol entries (ADR-0003)", () => {
	it("duplicate token is not executed again: DUPLICATE_REQUEST with originalEntryId and unchanged stateAfter", async () => {
		const { mgr, pi } = await readyManager({ requestedProtocol: 1, instanceIdRaw: INSTANCE });
		expect((await mgr.transition("build", "rpc", "task1.0")).ok).toBe(true);
		const firstId = pi.entries.filter((e) => e.customType === "mode-manager.transition").at(-1)?.id;
		const r = await mgr.transition("explore", "rpc", "task1.0");
		expect(!r.ok && r.code).toBe("DUPLICATE_REQUEST");
		expect(pi.current?.id).toBe("pro");
		expect(pi.transitionEntries().at(-1)).toMatchObject({
			ok: false,
			requestToken: "task1.0",
			error: { code: "DUPLICATE_REQUEST", originalEntryId: firstId },
			stateAfter: { state: "READY", modeId: "build" },
		});
	});

	it("hello: READY with the committed startup entry; BLOCKED variants", async () => {
		const a = makeManager({ requestedProtocol: 1, instanceIdRaw: INSTANCE, agentMode: "build" });
		await a.mgr.initialize("startup");
		const hello = a.pi.entries.find((e) => e.customType === "mode-manager.hello");
		const commit = a.pi.entries.find((e) => e.customType === "mode-manager.transition");
		expect(hello?.data).toMatchObject({ instanceId: INSTANCE, requestedProtocol: 1, init: { state: "READY", modeId: "build", transitionEntryId: commit?.id } });
		expect(a.pi.entries.indexOf(hello!)).toBeGreaterThan(a.pi.entries.indexOf(commit!)); // written after init
		const b = makeManager({ requestedProtocol: 2, instanceIdRaw: INSTANCE });
		await b.mgr.initialize("startup");
		expect(blockCode(b.mgr.state)).toBe("PROTOCOL_UNSUPPORTED");
		expect(b.pi.entries.find((e) => e.customType === "mode-manager.hello")?.data).toMatchObject({ init: { state: "BLOCKED", blockCode: "PROTOCOL_UNSUPPORTED" } });
		const c = makeManager({ requestedProtocol: 1, instanceIdRaw: "short" });
		await c.mgr.initialize("startup");
		expect(blockCode(c.mgr.state)).toBe("PROTOCOL_UNSUPPORTED");
		expect(c.pi.entries.some((e) => e.customType === "mode-manager.hello")).toBe(false);
	});

	it("standalone use writes no hello and instanceId null", async () => {
		const { pi } = await readyManager();
		expect(pi.entries.some((e) => e.customType === "mode-manager.hello")).toBe(false);
		expect(pi.transitionEntries()[0].instanceId).toBeNull();
	});
});

describe("gates", () => {
	it("input/requests denied in every non-serving state, allowed when READY/RUNNING/DISABLED", async () => {
		const { mgr } = await readyManager();
		expect(mgr.inputAllowed().allow).toBe(true);
		for (const st of [
			{ s: "INITIALIZING", since: "t" },
			{ s: "TRANSITIONING", fromState: "READY", target: "x", token: "k" },
			{ s: "BLOCKED", code: "DRIFT", message: "", remedy: "" },
		] as ManagerState[]) {
			mgr.state = st;
			expect(mgr.inputAllowed().allow).toBe(false);
			expect(mgr.requestsAllowed("context").allow).toBe(false);
			expect(mgr.toolAllowed("read", {}).allow).toBe(false);
		}
	});

	it("tool allowlist and advisory path policy", async () => {
		const cfg = baseConfig() as { modes: Record<string, Record<string, unknown>> };
		cfg.modes.build.pathPolicy = { writeScope: "cwd", denyPaths: [".env", "secrets/"] };
		const { mgr } = await readyManager({ cfg, agentMode: "build" });
		expect(mgr.toolAllowed("bash", {}).allow).toBe(true);
		expect(mgr.toolAllowed("git_diff", {}).allow).toBe(false);
		expect(mgr.toolAllowed("write", { path: "src/a.go" }).allow).toBe(true);
		expect(mgr.toolAllowed("write", { path: "/etc/passwd" }).allow).toBe(false);
		expect(mgr.toolAllowed("edit", { path: "../other/x" }).allow).toBe(false);
		expect(mgr.toolAllowed("read", { path: ".env" }).allow).toBe(false);
		expect(mgr.toolAllowed("read", { path: "secrets/key" }).allow).toBe(false);
		expect(mgr.toolAllowed("read", { path: "README.md" }).allow).toBe(true);
	});

	it("mode instructions only for a serving mode binding", async () => {
		const { mgr } = await readyManager();
		expect(mgr.modeInstructions()).toBe("PLAN");
		mgr.state = { s: "BLOCKED", code: "DRIFT", message: "", remedy: "" };
		expect(mgr.modeInstructions()).toBeUndefined();
	});
});

describe("reload and mode off", () => {
	it("invalid new config keeps the current one", async () => {
		const { mgr } = await readyManager();
		const r = await mgr.reload({ status: "invalid", path: "/x", message: "bad" });
		expect(r.ok).toBe(false);
		expect(mgr.state.s).toBe("READY");
	});
	it("changed definition of the active mode is re-applied when idle; deferred while running", async () => {
		const { mgr, pi } = await readyManager();
		const changed = baseConfig() as { modes: Record<string, Record<string, unknown>> };
		changed.modes.plan.thinkingLevel = "max";
		await mgr.reload(okState(changed));
		expect(pi.thinking).toBe("max");
		mgr.onAgentStart();
		const again = JSON.parse(JSON.stringify(changed));
		again.modes.plan.thinkingLevel = "low";
		const r = await mgr.reload(okState(again));
		expect(r.message).toContain("when idle");
		expect(pi.thinking).toBe("max");
		await mgr.onAgentSettled();
		expect(pi.thinking).toBe("low");
	});
	it("removed active mode → MODE_REMOVED", async () => {
		const { mgr } = await readyManager();
		const changed = baseConfig() as { defaultMode: string; modes: Record<string, unknown> };
		delete changed.modes.plan;
		changed.defaultMode = "build";
		await mgr.reload({ status: "ok", config: loadOk(changed) });
		expect(blockCode(mgr.state)).toBe("MODE_REMOVED");
	});
	it("/mode off only when manual override is allowed", async () => {
		const a = await readyManager();
		expect(a.mgr.modeOff().ok).toBe(false);
		const b = await readyManager({ cfg: { ...baseConfig(), allowManualOverride: true } });
		expect(b.mgr.modeOff().ok).toBe(true);
		expect(b.mgr.state.s === "READY" && b.mgr.state.binding.kind).toBe("unmanaged");
	});
});

describe("random switch/cycle sequences (unit level, 1000 steps)", () => {
	it("final actual state always equals the committed mode's configuration", async () => {
		const { mgr, pi } = await readyManager();
		const cfg = mgr.config!;
		const ids = [...cfg.modes.keys()].filter((id) => id !== "debug" || true);
		let seed = 42;
		const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
		for (let i = 0; i < 1000; i++) {
			const id = ids[Math.floor(rnd() * ids.length)];
			await mgr.transition(id, rnd() < 0.5 ? "user" : "cycle");
			const st = mgr.state;
			expect(st.s).toBe("READY");
			if (st.s !== "READY" || st.binding.kind !== "mode") throw new Error("unexpected");
			const m = cfg.modes.get(st.binding.modeId)!;
			expect([pi.current?.provider, pi.current?.id, pi.thinking]).toEqual([m.provider, m.modelId, m.thinkingLevel]);
		}
	});
});

describe("reload is transactional and authorization-aware (review findings 3 and 4)", () => {
	type Cfg = { modes: Record<string, Record<string, unknown>>; [k: string]: unknown };
	const cfgWith = (f: (c: Cfg) => void): Record<string, unknown> => {
		const c = baseConfig() as Cfg;
		f(c);
		return c;
	};
	const boundHash = (s: ManagerState) => (s.s === "READY" || s.s === "RUNNING") && s.binding.kind === "mode" ? s.binding.expected.configHash : undefined;
	const okEntries = (pi: { entries: Array<{ customType?: string; data?: unknown }> }) =>
		pi.entries.filter((e) => e.customType === "mode-manager.transition" && (e.data as { ok?: boolean }).ok).length;

	it("DISABLED: /mode reload is rejected with an actionable instruction; state and config untouched", async () => {
		const { mgr, pi } = makeManager({ configState: { status: "absent", path: "/agent/mode-manager.json" } });
		await mgr.initialize("startup");
		const r = await mgr.reload(okState());
		expect(r.ok).toBe(false);
		expect(r.message).toContain("Pi's /reload");
		expect(mgr.state.s).toBe("DISABLED");
		expect(mgr.configStatus.status).toBe("absent");
		const n = pi.notifications.length;
		const bad = await mgr.reload({ status: "invalid", path: "/x", message: "CONFIG_PARSE: x" });
		expect(bad.ok).toBe(false);
		expect(mgr.state.s).toBe("DISABLED");
		expect(pi.notifications.slice(n).some((x) => x.message.includes("BLOCKED"))).toBe(false); // no false BLOCKED notice
		expect(mgr.configStatus.status).toBe("absent");
	});

	it("TRANSITIONING: /mode reload is rejected (ADR-0002 §3.2) and does not swap the configuration", async () => {
		let release!: () => void;
		const held = new Promise<void>((r) => (release = r));
		const { mgr } = await readyManager({ hooks: { beforeStep: async (s, t) => (s === "T3" && t === "build" ? held : undefined) } });
		const before = mgr.config?.hash;
		const tr = mgr.transition("build", "user");
		await new Promise((r) => setTimeout(r, 0));
		expect(mgr.state.s).toBe("TRANSITIONING");
		const r = await mgr.reload(okState(cfgWith((c) => (c.modes.plan.instructions = "NEW"))));
		expect(r.ok).toBe(false);
		expect(r.message).toContain("TRANSITIONING");
		expect(mgr.config?.hash).toBe(before);
		release();
		await tr;
	});

	it("re-apply fails at T1 (model not found): previous config, instructions, hash and binding are kept", async () => {
		const { mgr } = await readyManager();
		const prev = mgr.config!;
		const r = await mgr.reload(okState(cfgWith((c) => ((c.modes.plan.modelId = "missing"), (c.modes.plan.instructions = "NEW")))));
		expect(r.ok).toBe(false);
		expect(mgr.state.s).toBe("READY");
		expect(mgr.config?.hash).toBe(prev.hash);
		expect(mgr.modeInstructions()).toBe("PLAN");
		expect(boundHash(mgr.state)).toBe(mgr.config?.hash);
		// a second reload of the same file must try again, not report "unchanged"
		const again = await mgr.reload(okState(cfgWith((c) => ((c.modes.plan.modelId = "missing"), (c.modes.plan.instructions = "NEW")))));
		expect(again.ok).toBe(false);
		expect(mgr.modeInstructions()).toBe("PLAN");
	});

	it("re-apply fails after mutation (setModel refused, rollback verified): previous config kept", async () => {
		const { mgr, pi } = await readyManager();
		const prev = mgr.config!;
		pi.fail.setModel = "false";
		pi.fail.setModelOnlyFor = "deepseek/pro";
		const r = await mgr.reload(okState(cfgWith((c) => ((c.modes.plan.provider = "deepseek"), (c.modes.plan.modelId = "pro"), (c.modes.plan.instructions = "NEW")))));
		expect(r.ok).toBe(false);
		expect(mgr.state.s).toBe("READY");
		expect(mgr.config?.hash).toBe(prev.hash);
		expect(mgr.modeInstructions()).toBe("PLAN");
		expect(boundHash(mgr.state)).toBe(prev.hash);
	});

	it("a global policy change (hash change, same mode definition) triggers a verified re-apply", async () => {
		const { mgr, pi } = await readyManager();
		const n = okEntries(pi);
		const next = okState(cfgWith((c) => (c.deniedTools = ["git_diff"])));
		const r = await mgr.reload(next);
		expect(r.ok).toBe(true);
		expect(okEntries(pi)).toBe(n + 1);
		expect(boundHash(mgr.state)).toBe(next.status === "ok" ? next.config.hash : "");
	});

	it("an identical configuration (same hash) only updates metadata, without a transition", async () => {
		const { mgr, pi } = await readyManager();
		const n = okEntries(pi);
		const r = await mgr.reload({ ...okState(), source: "agent" });
		expect(r.ok).toBe(true);
		expect(okEntries(pi)).toBe(n);
		expect(mgr.configStatus.source).toBe("agent");
	});

	it("trust revoked: a failed re-apply never restores the previously trusted project config ⇒ BLOCKED", async () => {
		let trusted = true;
		const { mgr } = await readyManager({ configState: { ...okState(), source: "project" }, authorize: () => trusted });
		trusted = false;
		const r = await mgr.reload({
			...okState(cfgWith((c) => (c.modes.plan.modelId = "missing"))),
			source: "agent",
			ignoredProject: { path: "/p/.pi/mode-manager/config.json", code: "PROJECT_UNTRUSTED", detail: "revoked" },
		});
		expect(r.ok).toBe(false);
		expect(mgr.state.s).toBe("BLOCKED");
		expect(mgr.configStatus.source).toBe("agent");
	});

	it("trust revoked and no other configuration (absent or invalid) ⇒ BLOCKED(CONFIG_INVALID), not 'keeping'", async () => {
		let trusted = true;
		const authorize = () => trusted;
		const a = await readyManager({ configState: { ...okState(), source: "project" }, authorize });
		const b = await readyManager({ configState: { ...okState(), source: "project" }, authorize });
		trusted = false;
		const ig = { path: "/p/.pi/mode-manager/config.json", code: "PROJECT_UNTRUSTED" as const, detail: "revoked" };
		const ra = await a.mgr.reload({ status: "absent", path: "/agent/mode-manager.json", source: "agent", ignoredProject: ig });
		expect(ra.ok).toBe(false);
		expect(blockCode(a.mgr.state)).toBe("CONFIG_INVALID");
		const rb = await b.mgr.reload({ status: "invalid", path: "/agent/mode-manager.json", message: "CONFIG_PARSE: x", source: "agent", ignoredProject: ig });
		expect(rb.ok).toBe(false);
		expect(blockCode(b.mgr.state)).toBe("CONFIG_INVALID");
	});

	it("an authorized previous config is still kept for invalid or absent reloads (existing behaviour)", async () => {
		const { mgr } = await readyManager({ configState: { ...okState(), source: "project" }, authorize: () => true });
		const prev = mgr.config!.hash;
		expect((await mgr.reload({ status: "invalid", path: "/p", message: "bad", source: "project" })).ok).toBe(false);
		expect(mgr.state.s).toBe("READY");
		expect(mgr.config?.hash).toBe(prev);
	});

	it("deferred reload (RUNNING): the active config is unchanged until the re-apply; failure keeps it", async () => {
		const { mgr } = await readyManager();
		const prev = mgr.config!.hash;
		mgr.onAgentStart();
		const r = await mgr.reload(okState(cfgWith((c) => ((c.modes.plan.modelId = "missing"), (c.modes.plan.instructions = "NEW")))));
		expect(r.message).toContain("when idle");
		expect(mgr.config?.hash).toBe(prev); // not swapped while running
		expect(mgr.modeInstructions()).toBe("PLAN");
		await mgr.onAgentSettled();
		expect(mgr.state.s).toBe("READY");
		expect(mgr.config?.hash).toBe(prev);
		expect(mgr.modeInstructions()).toBe("PLAN");
	});

	it("deferred reload revalidates authorization at apply time (trust revoked meanwhile ⇒ BLOCKED)", async () => {
		let current: ConfigState = okState(cfgWith((c) => (c.modes.plan.thinkingLevel = "max")));
		let trusted = true;
		const { mgr } = await readyManager({ configState: { ...okState(), source: "project" }, reloadConfig: () => current, authorize: () => trusted });
		mgr.onAgentStart();
		await mgr.reload({ ...(current as ConfigState), source: "project" });
		trusted = false;
		current = {
			status: "absent",
			path: "/agent/mode-manager.json",
			source: "agent",
			ignoredProject: { path: "/p/.pi/mode-manager/config.json", code: "PROJECT_UNTRUSTED", detail: "revoked" },
		};
		await mgr.onAgentSettled();
		expect(blockCode(mgr.state)).toBe("CONFIG_INVALID");
	});
});
