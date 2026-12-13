/**
 * Milestone 1 trigger extension. Contains NO gate logic: all enforcement under test comes from the real
 * pi-mode-manager. This extension only triggers request paths, injects external drift, and records observations.
 * - Deny markers: posted to the mock on every "mode-manager:changed" event (state names from the real manager).
 * - Reports: custom entries "probe.report" (delivered over RPC as entry_appended).
 * Load it BEFORE the mode manager (`-e trigger.ts -e mode-manager`) so the mode manager is the last
 * cache_warming_decision handler (D14).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function trigger(pi: ExtensionAPI) {
	const MOCK = process.env.PROBE_MOCK_URL ?? "";
	const armed = new Set<string>((process.env.PROBE_ARM ?? "").split(",").filter(Boolean));
	let lastState = "UNKNOWN";
	let ctxRef: any;

	const report = (kind: string, data: Record<string, unknown> = {}) => {
		try {
			pi.appendEntry("probe.report", { kind, t: Date.now(), mmState: lastState, ...data });
		} catch {
			/* teardown */
		}
	};
	const mark = (state: string) => {
		const t = Date.now();
		if (MOCK) void fetch(`${MOCK}/__mark`, { method: "POST", body: JSON.stringify({ state, t }) }).catch(() => {});
		return t;
	};

	pi.events.on("mode-manager:changed", (p: any) => {
		const st = String(p?.state);
		lastState = st;
		const serving = st === "READY" || st === "RUNNING" || st === "DISABLED";
		mark(`${serving ? "allow" : "deny"}:${st}${p?.blockCode ? `:${p.blockCode}` : ""}`);
		report("mm-state", { state: st, blockCode: p?.blockCode ?? null, binding: p?.binding?.kind === "mode" ? p.binding.modeId : (p?.binding?.kind ?? null) });
	});

	const doTrigger = async (what: string, rest: string[], ctx: any) => {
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
					await ctx.waitForIdle?.();
					ctx.compact({
						onComplete: () => report("compact-cb", { ok: true }),
						onError: (e: Error) => report("compact-cb", { ok: false, error: e.message }),
					});
					break;
				case "tree": {
					await ctx.waitForIdle?.();
					const r = await ctx.navigateTree(rest[0], { summarize: rest[1] !== "nosummary" });
					report("tree-result", { cancelled: r?.cancelled ?? null });
					break;
				}
				case "ext-call": {
					const [provider, id] = (rest[0] ?? "mockbad/mock-x").split("/");
					const model = ctx.modelRegistry.find(provider, id);
					const msg = await ctx.modelRegistry.complete(model, { messages: [{ role: "user", content: "direct call", timestamp: Date.now() }] });
					report("ext-call", { stopReason: msg?.stopReason });
					break;
				}
				case "reroute": {
					const [provider, baseUrl] = rest;
					pi.registerProvider(provider, { baseUrl } as any);
					report("reroute", { modelBaseUrl: ctx.model?.baseUrl });
					break;
				}
				case "set-model": {
					const [provider, id] = rest[0].split("/");
					const m = ctx.modelRegistry.find(provider, id);
					const ok = m ? await pi.setModel(m) : "not-found";
					report("set-model", { ok });
					break;
				}
				case "set-thinking":
					pi.setThinkingLevel(rest[0] as any);
					report("set-thinking", { level: pi.getThinkingLevel() });
					break;
				default:
					report("trigger-unknown", { what });
			}
		} catch (e) {
			report("trigger-error", { what, error: (e as Error).message });
		}
	};

	// Timers scheduled from the factory (used to act during INITIALIZING).
	for (const spec of (process.env.PROBE_INIT_TRIGGERS ?? "").split(",").filter(Boolean)) {
		const [ms, what, ...rest] = spec.split(":");
		setTimeout(() => void doTrigger(what, rest, ctxRef ?? {}), Number(ms));
	}

	pi.on("session_start", async (_e, ctx) => {
		ctxRef = ctx;
		report("boot", { model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null, thinking: pi.getThinkingLevel(), active: [...pi.getActiveTools()].sort() });
	});
	pi.on("context", async (_e, ctx) => {
		ctxRef = ctx;
		report("context", { model: ctx.model?.id, provider: ctx.model?.provider });
	});
	pi.on("input", async (event) => {
		report("input", { source: event.source });
		return { action: "continue" };
	});
	pi.on("agent_settled", async (event) => report("settled", { aborted: (event as any).aborted }));
	pi.on("after_provider_response", async (event, ctx) => {
		report("provider-response", { status: event.status });
		if (armed.has("drift-on-error") && event.status >= 400) {
			armed.delete("drift-on-error");
			await doTrigger("set-thinking", [process.env.PROBE_DRIFT_THINKING ?? "low"], ctx);
		}
	});
	pi.on("session_before_compact", async (event) => report("before-compact", { reason: (event as any).reason }));
	pi.on("session_before_tree", async (event) => report("before-tree", { wantsSummary: (event as any).preparation?.userWantsSummary }));
	pi.on("cache_warming_decision", async (event) => {
		report("warming-decision", { action: (event as any).action });
		if (armed.has("force-warm")) return { action: "warm" };
	});
	pi.on("tool_call", async (event) => {
		report("tool-call", { tool: event.toolName });
	});

	const entry = { type: "custom_message", customType: "probe-continue", content: "Continue: say done.", display: false };
	const drift = async (ctx: any) => {
		const spec = process.env.PROBE_DRIFT ?? "thinking:low";
		const [kind, value] = spec.split(":");
		if (kind === "thinking") await doTrigger("set-thinking", [value], ctx);
		else await doTrigger("set-model", [spec.slice(kind.length + 1)], ctx);
	};
	pi.on("turn_end", async (event, ctx) => {
		if (armed.has("steer-then-drift")) {
			armed.delete("steer-then-drift");
			pi.sendUserMessage("steered message", { deliverAs: "steer" });
			await drift(ctx);
			return;
		}
		if (armed.has("followup-then-drift")) {
			armed.delete("followup-then-drift");
			pi.sendUserMessage("follow-up message", { deliverAs: "followUp" });
			await drift(ctx);
			return;
		}
		if (armed.has("continue-entry-once")) {
			armed.delete("continue-entry-once");
			return { entries: [...((event as any).entries ?? []), entry], continue: true } as any;
		}
		if (armed.has("drift-then-continue-entry")) {
			armed.delete("drift-then-continue-entry");
			await drift(ctx);
			return { entries: [...((event as any).entries ?? []), entry], continue: true } as any;
		}
		if (armed.has("drift-on-turn-end")) {
			armed.delete("drift-on-turn-end");
			await drift(ctx);
		}
	});
	pi.on("agent_before_settle", async (event, ctx) => {
		if (armed.has("settle-drift-continue-entry")) {
			armed.delete("settle-drift-continue-entry");
			await drift(ctx);
			return { entries: [...((event as any).entries ?? []), entry], continue: true } as any;
		}
	});

	pi.registerCommand("probe-arm", {
		description: "probe: arm flags",
		handler: async (args) => {
			for (const f of args.split(/\s+/).filter(Boolean)) armed.add(f);
		},
	});
	pi.registerCommand("probe-trigger", {
		description: "probe: trigger a path now",
		handler: async (args, ctx) => {
			ctxRef = ctx;
			const [what, ...rest] = args.trim().split(/\s+/);
			await doTrigger(what, rest, ctx);
		},
	});
	pi.registerCommand("probe-later", {
		description: "probe: trigger a path after <ms>",
		handler: async (args, ctx) => {
			ctxRef = ctx;
			const [ms, what, ...rest] = args.trim().split(/\s+/);
			setTimeout(() => void doTrigger(what, rest, ctxRef), Number(ms));
		},
	});
	pi.registerCommand("probe-state", {
		description: "probe: snapshot",
		handler: async (_a, ctx) =>
			report("state", {
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null,
				thinking: pi.getThinkingLevel(),
				active: [...pi.getActiveTools()].sort(),
			}),
	});
}
