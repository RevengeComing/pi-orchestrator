/**
 * Milestone 0 probe extension. NOT the mode manager.
 * Prototypes enforcement layers L1–L4 + L6 from ADR-0002 and exposes triggers for each request path.
 * All observations are reported as custom entries "probe.report" (delivered over RPC as entry_appended).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Gate = "allow" | "deny";

export default function probeGate(pi: ExtensionAPI) {
	const MOCK = process.env.PROBE_MOCK_URL ?? "";
	let gate: Gate = (process.env.PROBE_INITIAL_GATE as Gate) ?? "deny"; // deny = INITIALIZING until session_start
	let expected: { provider: string; id: string; baseUrl?: string } | undefined;
	const armed = new Set<string>((process.env.PROBE_ARM ?? "").split(",").filter(Boolean));
	const layers = new Set<string>((process.env.PROBE_LAYERS ?? "L1,L2,L3,L4,L6").split(","));
	let compacting = false;

	const report = (kind: string, data: Record<string, unknown> = {}) => {
		try {
			pi.appendEntry("probe.report", { kind, t: Date.now(), ...data });
		} catch (e) {
			// session may not accept entries during teardown
		}
	};
	const mark = (state: string) => {
		const t = Date.now();
		if (MOCK) void fetch(`${MOCK}/__mark`, { method: "POST", body: JSON.stringify({ state, t }) }).catch(() => {});
		return t;
	};
	const setGate = (g: Gate, why: string) => {
		gate = g;
		const t = mark(`${g}:${why}`);
		report("gate", { gate: g, why, markT: t });
	};
	const snapshot = (ctx: any) => ({
		model: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id, api: ctx.model.api, baseUrl: ctx.model.baseUrl } : null,
		thinking: pi.getThinkingLevel(),
		active: [...pi.getActiveTools()].sort(),
		all: pi.getAllTools().map((t: any) => t.name).sort(),
		idle: ctx.isIdle(),
		pending: ctx.hasPendingMessages(),
	});
	const denyReason = (ctx: any): string | undefined => {
		if (gate === "deny") return "gate";
		if (expected && ctx.model) {
			if (ctx.model.provider !== expected.provider || ctx.model.id !== expected.id) return "model-mismatch";
			if (expected.baseUrl !== undefined && ctx.model.baseUrl !== expected.baseUrl) return "endpoint-mismatch";
		}
		return undefined;
	};

	pi.registerFlag("probe-flag", { description: "probe flag", type: "string" });

	pi.on("session_start", async (event, ctx) => {
		mark("deny:initializing");
		report("boot", { reason: event.reason, flag: pi.getFlag("probe-flag"), ...snapshot(ctx) });
		const exp = process.env.PROBE_EXPECT;
		if (exp === "current" && ctx.model) expected = { provider: ctx.model.provider, id: ctx.model.id, baseUrl: ctx.model.baseUrl };
		else if (exp) {
			const [provider, id] = exp.split("/");
			expected = { provider, id };
		}
		if (process.env.PROBE_AUTO_ALLOW === "1") setGate("allow", "initialized");
	});

	// L1
	pi.on("input", async (event) => {
		if (!layers.has("L1")) return { action: "continue" };
		if (gate === "deny") {
			report("L1-input-blocked", { source: event.source });
			return { action: "handled" };
		}
		return { action: "continue" };
	});

	// L2
	pi.on("context", async (_event, ctx) => {
		if (!layers.has("L2")) return;
		const why = denyReason(ctx);
		report("L2-context", { why: why ?? null, model: ctx.model?.id, provider: ctx.model?.provider });
		if (why) ctx.abort();
	});

	// L3
	pi.on("session_before_compact", async (event) => {
		compacting = true;
		report("L3-before-compact", { reason: (event as any).reason, gate });
		if (layers.has("L3") && gate === "deny") return { cancel: true };
	});
	pi.on("session_compact", async () => {
		compacting = false;
		report("compact-done");
	});
	pi.on("session_compact_failed", async (event) => {
		compacting = false;
		report("compact-failed", { aborted: (event as any).aborted, error: (event as any).errorMessage });
	});
	pi.on("session_before_tree", async (event) => {
		report("L3-before-tree", { wantsSummary: (event as any).preparation?.userWantsSummary, gate });
		if (layers.has("L3") && gate === "deny") return { cancel: true };
	});

	// L4
	pi.on("cache_warming_decision", async (event, ctx) => {
		const deny = gate === "deny" || !!denyReason(ctx);
		report("L4-warming-decision", { action: (event as any).action, deny });
		if (layers.has("L4") && deny) return { action: "stop" };
		if (armed.has("force-warm")) return { action: "warm" };
	});

	// L6
	pi.on("tool_call", async (event) => {
		const allow = process.env.PROBE_TOOL_ALLOWLIST;
		if (layers.has("L6") && allow && !allow.split(",").includes(event.toolName)) {
			report("L6-tool-blocked", { tool: event.toolName });
			return { block: true, reason: `probe: ${event.toolName} not allowed` };
		}
	});

	pi.on("before_agent_start", async (event) => {
		event.systemPromptOptions.sections.probe = "PROBE_SECTION_MARKER";
		const allow = process.env.PROBE_TOOL_ALLOWLIST;
		if (allow) {
			const keep = new Set(allow.split(","));
			const sel = event.systemPromptOptions.selectedTools as unknown as string[] | undefined;
			if (Array.isArray(sel)) {
				const filtered = sel.filter((t) => keep.has(t));
				sel.length = 0;
				sel.push(...filtered);
			}
		}
	});

	// Deterministic deny injection at run boundaries
	pi.on("turn_end", async (event) => {
		if (armed.has("steer-then-deny")) {
			armed.delete("steer-then-deny");
			pi.sendUserMessage("steered message", { deliverAs: "steer" });
			setGate("deny", "turn_end");
			return;
		}
		if (armed.has("followup-then-deny")) {
			armed.delete("followup-then-deny");
			pi.sendUserMessage("follow-up message", { deliverAs: "followUp" });
			setGate("deny", "turn_end");
			return;
		}
		if (armed.has("deny-then-continue")) {
			armed.delete("deny-then-continue");
			setGate("deny", "turn_end");
			return { continue: true };
		}
		if (armed.has("continue-once")) {
			armed.delete("continue-once");
			return { continue: true };
		}
		if (armed.has("continue-entry-once")) {
			armed.delete("continue-entry-once");
			return { entries: [...((event as any).entries ?? []), { type: "custom_message", customType: "probe-continue", content: "Continue: say done.", display: false }], continue: true } as any;
		}
		if (armed.has("deny-then-continue-entry")) {
			armed.delete("deny-then-continue-entry");
			setGate("deny", "turn_end");
			return { entries: [...((event as any).entries ?? []), { type: "custom_message", customType: "probe-continue", content: "Continue: say done.", display: false }], continue: true } as any;
		}
		if (armed.has("deny-on-turn-end")) {
			armed.delete("deny-on-turn-end");
			setGate("deny", "turn_end");
		}
		if (armed.has("drift-on-turn-end")) {
			armed.delete("drift-on-turn-end");
			mark("deny:drift");
			const bad = (globalThis as any).__probeCtx?.modelRegistry?.find("mockbad", "mock-x");
			if (bad) await pi.setModel(bad);
			report("drifted", { to: "mockbad/mock-x" });
		}
	});
	pi.on("agent_before_settle", async (event) => {
		if (armed.has("settle-continue-entry-once")) {
			armed.delete("settle-continue-entry-once");
			return { entries: [...((event as any).entries ?? []), { type: "custom_message", customType: "probe-continue", content: "Continue: say done.", display: false }], continue: true } as any;
		}
		if (armed.has("settle-deny-continue-entry")) {
			armed.delete("settle-deny-continue-entry");
			setGate("deny", "before_settle");
			return { entries: [...((event as any).entries ?? []), { type: "custom_message", customType: "probe-continue", content: "Continue: say done.", display: false }], continue: true } as any;
		}
		if (armed.has("settle-continue-once")) {
			armed.delete("settle-continue-once");
			report("settle-continue");
			return { continue: true };
		}
		if (armed.has("settle-deny-continue")) {
			armed.delete("settle-deny-continue");
			setGate("deny", "before_settle");
			return { continue: true };
		}
	});
	pi.on("after_provider_response", async (event) => {
		report("provider-response", { status: event.status });
		if (armed.has("deny-on-error") && event.status >= 400) {
			armed.delete("deny-on-error");
			setGate("deny", "provider-error");
		}
	});
	pi.on("agent_start", async (_e, ctx) => {
		(globalThis as any).__probeCtx = ctx;
	});
	pi.on("agent_settled", async (event) => report("settled", { aborted: (event as any).aborted }));
	pi.on("model_select", async (event) => report("model_select", { to: `${event.model.provider}/${event.model.id}`, source: event.source }));
	pi.on("thinking_level_select", async (event) => report("thinking_select", { level: event.level, prev: event.previousLevel }));

	// Commands
	pi.registerCommand("probe-gate", {
		description: "probe: set gate allow|deny",
		handler: async (args) => setGate(args.trim() as Gate, "command"),
	});
	pi.registerCommand("probe-expect", {
		description: "probe: expected model provider/id or 'current' or 'none'",
		handler: async (args, ctx) => {
			const a = args.trim();
			if (a === "none") expected = undefined;
			else if (a === "current" && ctx.model) expected = { provider: ctx.model.provider, id: ctx.model.id, baseUrl: ctx.model.baseUrl };
			else {
				const [provider, id] = a.split("/");
				expected = { provider, id };
			}
			report("expect", { expected });
		},
	});
	pi.registerCommand("probe-arm", {
		description: "probe: arm flags",
		handler: async (args) => {
			for (const f of args.split(/\s+/).filter(Boolean)) armed.add(f);
			report("armed", { flags: [...armed] });
		},
	});
	pi.registerCommand("probe-state", {
		description: "probe: report runtime snapshot",
		handler: async (_args, ctx) => report("state", { gate, compacting, ...snapshot(ctx) }),
	});
	pi.registerCommand("probe-slow", {
		description: "probe: slow handler then append entry",
		handler: async () => {
			await new Promise((r) => setTimeout(r, 300));
			report("slow-done");
		},
	});
	pi.registerCommand("probe-apply", {
		description: "probe: setModel provider/id, setThinkingLevel, setActiveTools; report readback",
		handler: async (args, ctx) => {
			const [mref, level, tools] = args.trim().split(/\s+/);
			const out: Record<string, unknown> = {};
			if (mref && mref !== "-") {
				const [provider, id] = mref.split("/");
				const model = ctx.modelRegistry.find(provider, id);
				try {
					out.setModel = model ? await pi.setModel(model) : "not-found";
				} catch (e) {
					out.setModel = `threw: ${(e as Error).message}`;
				}
				out.thinkingAfterSetModel = pi.getThinkingLevel();
			}
			if (level && level !== "-") {
				pi.setThinkingLevel(level as any);
				out.requestedThinking = level;
			}
			if (tools && tools !== "-") {
				pi.setActiveTools(tools.split(","));
				out.requestedTools = tools.split(",");
			}
			report("apply", { ...out, ...snapshot(ctx) });
		},
	});
	pi.registerCommand("probe-trigger", {
		description: "probe: trigger a request path",
		handler: async (args, ctx) => {
			const [what, ...rest] = args.trim().split(/\s+/);
			report("trigger", { what, rest });
			try {
				switch (what) {
					case "send-user":
						pi.sendUserMessage("message from extension");
						break;
					case "send-message":
						pi.sendMessage({ customType: "probe", content: "custom message", display: true }, { triggerTurn: true });
						break;
					case "compact":
						await ctx.waitForIdle();
						ctx.compact({
							onComplete: () => report("compact-cb", { ok: true }),
							onError: (e: Error) => report("compact-cb", { ok: false, error: e.message }),
						});
						break;
					case "tree": {
						const target = rest[0];
						await ctx.waitForIdle();
						const r = await ctx.navigateTree(target, { summarize: rest[1] !== "nosummary" });
						report("tree-result", { cancelled: (r as any)?.cancelled ?? null });
						break;
					}
					case "ext-call": {
						const [provider, id] = (rest[0] ?? "mockbad/mock-x").split("/");
						const model = ctx.modelRegistry.find(provider, id);
						if (!model) {
							report("ext-call", { error: "not-found" });
							break;
						}
						const msg = await ctx.modelRegistry.complete(model as any, {
							messages: [{ role: "user", content: "direct call", timestamp: Date.now() }],
						} as any);
						report("ext-call", { stopReason: (msg as any).stopReason });
						break;
					}
					case "late-tool":
						pi.registerTool({
							name: "late_tool",
							label: "Late tool",
							description: "registered after startup",
							parameters: { type: "object", properties: {} } as any,
							async execute() {
								return { content: [{ type: "text", text: "late" }], details: {} };
							},
						});
						report("late-tool", snapshot(ctx));
						break;
					case "reroute": {
						const [provider, baseUrl] = rest;
						pi.registerProvider(provider, { baseUrl });
						report("reroute", snapshot(ctx));
						break;
					}
					default:
						report("trigger-unknown", { what });
				}
			} catch (e) {
				report("trigger-error", { what, error: (e as Error).message });
			}
		},
	});
}
