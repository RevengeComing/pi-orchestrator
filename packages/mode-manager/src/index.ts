/**
 * pi-mode-manager — configuration-driven engineering modes for Pi (spec §5; ADR-0001/0002/0003).
 * Standalone: works without the orchestrator. Never writes Pi configuration or the mode configuration.
 */
import { readFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir, parseArgs, ProjectTrustStore, VERSION } from "@earendil-works/pi-coding-agent";
import { checkCtxCapabilities, checkPiCapabilities, checkVersion, type CompatResult } from "./compat.ts";
import { type ConfigLoadResult, type ConfigLocation, type LoadedConfig, loadConfig, locateConfig } from "./config.ts";
import { type ConfigState, ModeManager, type StartReason } from "./manager.ts";
import { createPiPort } from "./pi-port.ts";
import { projectConfigDecision } from "./project-trust.ts";
import { parseModeArgs } from "./protocol.ts";
import { resolveTarget } from "./resolve.ts";
import { renderList, renderStatus } from "./ui.ts";

const FLAG = {
	agentMode: "agent-mode",
	strict: "mode-strict",
	config: "mode-config",
	deny: "mode-deny-tools",
	protocol: "mode-protocol",
	instance: "mode-instance",
} as const;

function extensionVersion(): string {
	try {
		const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
		return pkg.version ?? "0.0.0";
	} catch {
		return "0.0.0";
	}
}

function toConfigState(r: ConfigLoadResult, loc: ConfigLocation): ConfigState {
	const meta = { source: loc.source, ignoredProject: loc.ignoredProject, searched: loc.searched };
	if (r.status === "ok") return { status: "ok", config: r.config, ...meta };
	if (r.status === "absent") return { status: "absent", path: r.path, ...meta };
	return {
		status: "invalid",
		path: r.path,
		message: r.errors.filter((e) => e.level === "error").map((e) => `${e.code}: ${e.message}`).join("; "),
		...meta,
	};
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

export default function modeManagerExtension(pi: ExtensionAPI): void {
	const version = String(VERSION);
	const versionCheck = checkVersion(version, process.env);
	const capCheck = checkPiCapabilities(pi, version);
	const factoryCompat: CompatResult = !versionCheck.ok ? versionCheck : !capCheck.ok ? capCheck : versionCheck;

	let ctxRef: ExtensionContext | undefined;
	let mgr: ModeManager | undefined;
	let abortedNotice = false;
	// Set on session_shutdown: Pi keeps the previous shortcut callback when the next extension instance registers no
	// shortcuts. Pi also invalidates a discarded instance's API; this guard makes its handlers inert regardless
	// (defense in depth; spec §5.6, COMPATIBILITY.md §4).
	let disposed = false;
	let shortcutsRegistered = false;

	const flagStr = (n: string) => {
		const v = pi.getFlag(n);
		return typeof v === "string" && v.length > 0 ? v : undefined;
	};
	/** Spec §5.2: flag, env, trusted project (never in strict/orchestrated sessions), agent dir. */
	const locate = (ctx: ExtensionContext): ConfigLocation =>
		locateConfig({
			flagPath: flagStr(FLAG.config),
			envPath: process.env.PI_MODE_MANAGER_CONFIG,
			agentDir: getAgentDir(),
			cwd: ctx.cwd,
			projectAllowed: () =>
				projectConfigDecision({
					strict: pi.getFlag(FLAG.strict) === true,
					protocolRequested: pi.getFlag(FLAG.protocol) !== undefined,
					ctxTrusted: typeof ctx.isProjectTrusted === "function" && ctx.isProjectTrusted() === true,
					savedDecision: () => new ProjectTrustStore(getAgentDir()).get(ctx.cwd),
					argv: process.argv,
					parse: parseArgs,
				}),
		});
	const loadState = (ctx: ExtensionContext): ConfigState => {
		const loc = locate(ctx);
		return toConfigState(loadConfig(loc), loc);
	};
	/**
	 * Activation-time eligibility of a project configuration: the lookup, with Pi's current trust, still selects a
	 * project configuration at the same path (a deleted file, revoked trust or a different source is not eligible).
	 * This is a check at activation boundaries, not continuous trust-revocation monitoring.
	 */
	const authorize = (ctx: ExtensionContext, cs: ConfigState): boolean => {
		const loc = locate(ctx);
		const path = cs.status === "ok" ? cs.config.path : cs.path;
		return loc.source === "project" && loc.path === path && loc.containmentError === undefined;
	};

	// Flags are registered even when compatibility fails, so Pi does not report unknown options.
	if (typeof pi.registerFlag === "function") {
		pi.registerFlag(FLAG.agentMode, { description: "pi-mode-manager: startup mode id", type: "string" });
		pi.registerFlag(FLAG.strict, { description: "pi-mode-manager: strict worker mode (no manual overrides)", type: "boolean", default: false });
		pi.registerFlag(FLAG.config, { description: "pi-mode-manager: path to mode configuration", type: "string" });
		pi.registerFlag(FLAG.deny, { description: "pi-mode-manager: comma-separated denied tools", type: "string" });
		pi.registerFlag(FLAG.protocol, { description: "pi-mode-manager: requested wire protocol", type: "string" });
		pi.registerFlag(FLAG.instance, { description: "pi-mode-manager: worker instance id", type: "string" });
	}

	const deny = (ctx: ExtensionContext, why: string) => {
		ctxRef = ctx;
		if (!abortedNotice && ctx.hasUI) ctx.ui.notify(`pi-mode-manager: request blocked (${why})`, "error");
		abortedNotice = true;
	};

	// ------------------------------------------------------------------ gates (registered in every case)
	pi.on("input", async (_event, ctx) => {
		ctxRef = ctx;
		if (!mgr) {
			deny(ctx, "not initialized");
			return { action: "handled" };
		}
		const d = mgr.inputAllowed();
		if (!d.allow) {
			if (ctx.hasUI) ctx.ui.notify(`pi-mode-manager: prompt refused — ${d.reason}. ${blockedRemedy(mgr)}`, "error");
			return { action: "handled" };
		}
		abortedNotice = false;
		return { action: "continue" };
	});

	pi.on("context", async (_event, ctx) => {
		ctxRef = ctx;
		const d = mgr ? mgr.requestsAllowed("context") : { allow: false, reason: "not initialized" };
		if (!d.allow) {
			deny(ctx, d.reason ?? "denied");
			ctx.abort();
		}
	});

	if (!factoryCompat.ok) {
		// Only /mode (showing the error) and the gates above; nothing else is registered (spec §5.7 step 1).
		pi.registerCommand("mode", {
			description: "pi-mode-manager (unavailable)",
			handler: async (_args, ctx) => {
				if (ctx.hasUI) ctx.ui.notify(factoryCompat.message, "error");
			},
		});
		return;
	}

	pi.on("session_before_compact", async (_event, ctx) => {
		ctxRef = ctx;
		const d = mgr ? mgr.requestsAllowed("compaction") : { allow: false };
		if (!d.allow) return { cancel: true };
		mgr!.compacting = true;
	});
	pi.on("session_compact", async () => {
		if (mgr) mgr.compacting = false;
	});
	pi.on("session_compact_failed", async () => {
		if (mgr) mgr.compacting = false;
	});
	pi.on("session_before_tree", async (event, ctx) => {
		ctxRef = ctx;
		if (!(event as { preparation?: { userWantsSummary?: boolean } }).preparation?.userWantsSummary) return;
		const d = mgr ? mgr.requestsAllowed("tree-summary") : { allow: false };
		if (!d.allow) return { cancel: true };
	});
	pi.on("cache_warming_decision", async (_event, ctx) => {
		ctxRef = ctx;
		const d = mgr ? mgr.requestsAllowed("cache-warming") : { allow: false };
		if (!d.allow) return { action: "stop" };
	});
	pi.on("tool_call", async (event, ctx) => {
		ctxRef = ctx;
		if (!mgr) return { block: true, reason: "pi-mode-manager: not initialized" };
		const d = mgr.toolAllowed(event.toolName, event.input);
		if (!d.allow) return { block: true, reason: d.reason ?? "pi-mode-manager: blocked" };
	});
	pi.on("before_agent_start", async (event, ctx) => {
		ctxRef = ctx;
		// Only while serving: in deny states the input/context gates block the run, and touching selectedTools during
		// TRANSITIONING would reset the active tool set mid-transition (Pi applies selectedTools to the active set).
		if (!mgr || !(mgr.state.s === "READY" || mgr.state.s === "RUNNING")) return;
		const opts = event.systemPromptOptions;
		const text = mgr.modeInstructions();
		if (text) opts.sections.mode = text;
		else delete opts.sections.mode;
		const allow = new Set(mgr.allowlist());
		const filtered = opts.selectedTools.filter((t) => allow.has(t));
		opts.selectedTools.length = 0;
		opts.selectedTools.push(...filtered);
	});
	pi.on("agent_start", async (_e, ctx) => {
		ctxRef = ctx;
		mgr?.onAgentStart();
	});
	pi.on("turn_start", async (_e, ctx) => {
		ctxRef = ctx;
		mgr?.checkDrift("turn_start");
	});
	pi.on("agent_settled", async (_e, ctx) => {
		ctxRef = ctx;
		abortedNotice = false;
		await mgr?.onAgentSettled();
	});
	pi.on("model_select", async (_e, ctx) => {
		ctxRef = ctx;
		mgr?.onExternalModelOrThinkingChange("model_select");
	});
	pi.on("thinking_level_select", async (_e, ctx) => {
		ctxRef = ctx;
		mgr?.onExternalModelOrThinkingChange("thinking_level_select");
	});

	pi.on("session_shutdown", async () => {
		disposed = true;
	});

	pi.on("session_start", async (event, ctx) => {
		ctxRef = ctx;
		let supportedLevels: unknown;
		try {
			supportedLevels = (await import("@earendil-works/pi-ai/models")).getSupportedThinkingLevels;
		} catch {
			supportedLevels = undefined;
		}
		const ctxCompat = checkCtxCapabilities(ctx, version, supportedLevels);
		const compat = !factoryCompat.ok ? factoryCompat : !ctxCompat.ok ? ctxCompat : factoryCompat;
		const port = createPiPort(pi, () => ctxRef, {
			piVersion: version,
			supportedLevels: (m) => (typeof supportedLevels === "function" ? (supportedLevels as (x: unknown) => string[])(m) : []),
		});
		const protoRaw = flagStr(FLAG.protocol);
		const configState = loadState(ctx);
		// Shortcuts come from the configuration actually loaded (after the trust decision). Pi's interactive mode reads
		// extension shortcuts after session_start has completed (startup, /reload, /new, /resume, /fork), so
		// registering here is effective; /mode reload never re-registers (shortcut changes need Pi /reload).
		if (!shortcutsRegistered && configState.status === "ok") {
			shortcutsRegistered = true;
			registerShortcuts(pi, configState.config, () => (disposed ? undefined : mgr), (c) => (ctxRef = c));
		}
		mgr = new ModeManager(port, {
			configState,
			strict: pi.getFlag(FLAG.strict) === true,
			requestedProtocol: protoRaw === undefined ? undefined : /^\d+$/.test(protoRaw) ? Number(protoRaw) : -1,
			instanceIdRaw: flagStr(FLAG.instance),
			agentMode: flagStr(FLAG.agentMode),
			flagDeniedTools: (flagStr(FLAG.deny) ?? "").split(",").map((s) => s.trim()).filter(Boolean),
			extensionVersion: extensionVersion(),
			compat,
			hooks: testHooks(),
			reloadConfig: () => loadState(ctxRef ?? ctx),
			authorize: (cs) => authorize(ctxRef ?? ctx, cs),
		});
		mgr.publish();
		const initHold = Number(process.env.PI_MODE_MANAGER_TEST_HOOKS === "1" ? (process.env.PI_MODE_MANAGER_TEST_INIT_HOLD_MS ?? 0) : 0);
		if (initHold > 0) await sleep(initHold);
		await mgr.initialize(event.reason as StartReason);
	});

	// ------------------------------------------------------------------ commands and shortcuts
	pi.registerCommand("mode", {
		description: "Engineering modes: /mode [<id>|list|status|reload|off]",
		getArgumentCompletions: (prefix: string) => {
			const ids = mgr?.config ? [...mgr.config.modes.keys(), "list", "status", "reload", "off"] : ["status"];
			const items = ids.filter((i) => i.startsWith(prefix)).map((i) => ({ value: i, label: i }));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			ctxRef = ctx;
			if (!mgr) {
				if (ctx.hasUI) ctx.ui.notify("pi-mode-manager: not initialized yet", "error");
				return;
			}
			const cmd = parseModeArgs(args);
			const say = (msg: string, level: "info" | "warning" | "error" = "info") => {
				if (ctx.hasUI) ctx.ui.notify(msg, level);
			};
			switch (cmd.kind) {
				case "invalid":
					say(`/mode: ${cmd.message}. Usage: /mode [<id> [--request <token>]|list|status|reload|off]`, "error");
					return;
				case "list":
					say(renderList(mgr.config, validationMap(mgr)));
					return;
				case "status":
					say(renderStatus(mgr));
					return;
				case "reload": {
					const next = loadState(ctx);
					const r = await mgr.reload(next);
					const ig = next.ignoredProject ? ` Ignored project config ${next.ignoredProject.path}: ${next.ignoredProject.detail}.` : "";
					say(`/mode reload: ${r.message}${r.ok ? " (shortcut changes require Pi /reload)" : ""}${ig}`, r.ok ? "info" : "error");
					return;
				}
				case "off": {
					const r = mgr.modeOff();
					say(`/mode off: ${r.message}`, r.ok ? "warning" : "error");
					return;
				}
				case "select": {
					const id = await selectMode(ctx, mgr);
					if (id) await switchTo(ctx, mgr, id, "user");
					return;
				}
				case "switch":
					await switchTo(ctx, mgr, cmd.modeId, cmd.requestToken ? "rpc" : "user", cmd.requestToken);
					return;
			}
		},
	});
}

function blockedRemedy(mgr: ModeManager): string {
	const st = mgr.state;
	return st.s === "BLOCKED" ? `Remedy: ${st.remedy}` : "";
}

function validationMap(mgr: ModeManager): Map<string, string> {
	const out = new Map<string, string>();
	const cfg = mgr.config;
	if (!cfg) return out;
	for (const id of cfg.modes.keys()) {
		try {
			const r = resolveTarget(cfg, id, mgr.port, { strict: mgr.opts.strict, flagDeniedTools: mgr.opts.flagDeniedTools, seenEndpoints: mgr.seenEndpoints });
			out.set(id, r.ok ? "ok (credentials configured)" : `${r.error.code}`);
		} catch (e) {
			out.set(id, `error: ${(e as Error).message}`);
		}
	}
	return out;
}

async function selectMode(ctx: ExtensionContext, mgr: ModeManager): Promise<string | undefined> {
	const cfg = mgr.config;
	if (!cfg) {
		if (ctx.hasUI) ctx.ui.notify(renderStatus(mgr), "error");
		return undefined;
	}
	const ids = cfg.cycleOrder;
	if (!ctx.hasUI) return undefined;
	const labels = ids.map((id) => {
		const m = cfg.modes.get(id)!;
		return `${id} — ${m.label} (${m.provider}/${m.modelId}, ${m.thinkingLevel})`;
	});
	const choice = await ctx.ui.select("Select mode", labels);
	if (!choice) return undefined;
	return ids[labels.indexOf(choice)];
}

async function switchTo(
	ctx: ExtensionContext,
	mgr: ModeManager,
	modeId: string,
	reason: "user" | "cycle" | "rpc",
	requestToken?: string,
): Promise<void> {
	const r = await mgr.transition(modeId, reason, requestToken);
	if (!ctx.hasUI) return;
	if (r.ok) ctx.ui.notify(`Mode ${modeId} active: ${r.config.provider}/${r.config.modelId} · ${r.config.thinkingLevel}`, "info");
	else ctx.ui.notify(`Mode ${modeId} not activated (${r.code}): ${r.message}`, "error");
}

function registerShortcuts(
	pi: ExtensionAPI,
	cfg: LoadedConfig,
	getMgr: () => ModeManager | undefined,
	setCtx: (c: ExtensionContext) => void,
): void {
	if (cfg.shortcuts.openSelector) {
		pi.registerShortcut(cfg.shortcuts.openSelector as never, {
			description: "pi-mode-manager: select mode",
			handler: async (ctx) => {
				setCtx(ctx);
				const mgr = getMgr();
				if (!mgr) return;
				const id = await selectMode(ctx, mgr);
				if (id) await switchTo(ctx, mgr, id, "user");
			},
		});
	}
	if (cfg.shortcuts.nextMode) {
		pi.registerShortcut(cfg.shortcuts.nextMode as never, {
			description: "pi-mode-manager: next mode",
			handler: async (ctx) => {
				setCtx(ctx);
				const mgr = getMgr();
				const c = mgr?.config;
				if (!mgr || !c) return;
				const st = mgr.state;
				const current = st.s === "READY" && st.binding.kind === "mode" ? st.binding.modeId : undefined;
				const idx = current ? c.cycleOrder.indexOf(current) : -1;
				const next = c.cycleOrder[(idx + 1) % c.cycleOrder.length];
				await switchTo(ctx, mgr, next, "cycle");
			},
		});
	}
	for (const m of cfg.modes.values()) {
		if (!m.shortcut) continue;
		pi.registerShortcut(m.shortcut as never, {
			description: `pi-mode-manager: mode ${m.id}`,
			handler: async (ctx) => {
				setCtx(ctx);
				const mgr = getMgr();
				if (mgr) await switchTo(ctx, mgr, m.id, "user");
			},
		});
	}
}

/** Test-only fault-injection hooks; inert unless PI_MODE_MANAGER_TEST_HOOKS=1. */
function testHooks(): { beforeStep?: (step: string, target: string) => Promise<void> } | undefined {
	if (process.env.PI_MODE_MANAGER_TEST_HOOKS !== "1") return undefined;
	const hold = process.env.PI_MODE_MANAGER_TEST_HOLD; // "<step>:<ms>[:<targetMode>]"
	const fail = process.env.PI_MODE_MANAGER_TEST_FAIL; // "<step>[:<targetMode>]", steps T3..T6 only
	if (!hold && !fail) return undefined;
	const [hStep, hMs, hTarget] = (hold ?? "").split(":");
	const [fStep, fTarget] = (fail ?? "").split(":");
	let holdUsed = false;
	let failUsed = false;
	return {
		beforeStep: async (s, target) => {
			if (hold && !holdUsed && s === hStep && (!hTarget || target === hTarget)) {
				holdUsed = true;
				await sleep(Number(hMs));
			}
			if (fail && !failUsed && s === fStep && ["T3", "T4", "T5", "T6"].includes(s) && (!fTarget || target === fTarget)) {
				failUsed = true;
				throw new Error(`test-injected failure at ${s}`);
			}
		},
	};
}
