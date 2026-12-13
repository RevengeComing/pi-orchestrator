import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LoadedConfig, loadConfig } from "../src/config.ts";
import { type ConfigState, ModeManager, type ManagerOptions } from "../src/manager.ts";
import { FakePi, standardFake } from "./fake-pi.ts";

export function baseConfig(): Record<string, unknown> {
	return {
		schema: 1,
		defaultMode: "plan",
		allowedProviders: ["anthropic", "deepseek", "openai-codex"],
		modes: {
			plan: { label: "Plan", provider: "anthropic", modelId: "opus", thinkingLevel: "high", tools: ["read", "grep", "find", "ls"], instructions: "PLAN" },
			build: { label: "Build", provider: "deepseek", modelId: "pro", thinkingLevel: "high", tools: ["read", "grep", "find", "ls", "edit", "write", "bash"] },
			review: { label: "Review", provider: "anthropic", modelId: "opus", thinkingLevel: "high", tools: ["read", "grep", "find", "ls"], optionalTools: ["git_diff", "orch_submit"] },
			debug: { label: "Debug", provider: "openai-codex", modelId: "sol", thinkingLevel: "high", tools: ["read", "bash"] },
			explore: { label: "Explore", provider: "deepseek", modelId: "flash", thinkingLevel: "low", tools: ["read", "grep", "find", "ls"] },
		},
	};
}

export function writeConfig(cfg: unknown, files: Record<string, string | Buffer> = {}): string {
	const dir = mkdtempSync(join(tmpdir(), "mm-test-"));
	for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
	const p = join(dir, "mode-manager.json");
	writeFileSync(p, JSON.stringify(cfg));
	return p;
}

export function loadOk(cfg: unknown, files: Record<string, string | Buffer> = {}): LoadedConfig {
	const r = loadConfig({ path: writeConfig(cfg, files), explicit: true });
	if (r.status !== "ok") throw new Error(`config invalid: ${JSON.stringify(r)}`);
	return r.config;
}

export function okState(cfg: unknown = baseConfig()): ConfigState {
	return { status: "ok", config: loadOk(cfg) };
}

let tokenSeq = 0;
export function makeManager(
	opts: Partial<ManagerOptions> & { cfg?: unknown; pi?: FakePi } = {},
): { mgr: ModeManager; pi: FakePi } {
	const pi = opts.pi ?? standardFake();
	const mgr = new ModeManager(pi, {
		configState: opts.configState ?? okState(opts.cfg ?? baseConfig()),
		strict: opts.strict ?? false,
		requestedProtocol: opts.requestedProtocol,
		instanceIdRaw: opts.instanceIdRaw,
		agentMode: opts.agentMode,
		flagDeniedTools: opts.flagDeniedTools ?? [],
		extensionVersion: "0.1.0",
		compat: opts.compat ?? { ok: true, untested: false },
		hooks: opts.hooks,
		reloadConfig: opts.reloadConfig,
		authorize: opts.authorize,
		now: opts.now ?? (() => "2026-12-11T00:00:00.000Z"),
		randomToken: opts.randomToken ?? (() => `tok${++tokenSeq}`),
	});
	return { mgr, pi };
}

export async function readyManager(
	opts: Parameters<typeof makeManager>[0] = {},
): Promise<{ mgr: ModeManager; pi: FakePi }> {
	const r = makeManager(opts);
	await r.mgr.initialize("startup");
	if (r.mgr.state.s !== "READY") throw new Error(`not READY: ${JSON.stringify(r.mgr.state)}`);
	return r;
}
