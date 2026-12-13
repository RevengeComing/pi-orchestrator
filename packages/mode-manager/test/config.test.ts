import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { configHash, loadConfig, locateConfig } from "../src/config.ts";
import { baseConfig, loadOk, writeConfig } from "./helpers.ts";

function invalid(cfg: unknown, files: Record<string, string | Buffer> = {}) {
	const r = loadConfig({ path: writeConfig(cfg, files), explicit: true });
	if (r.status !== "invalid") throw new Error(`expected invalid, got ${r.status}`);
	return r.errors.map((e) => e.code);
}

describe("config loading", () => {
	it("loads a valid config with defaults", () => {
		const c = loadOk(baseConfig());
		expect(c.allowManualOverride).toBe(false);
		expect(c.restoreSessionMode).toBe(false);
		expect(c.shortcuts).toEqual({ openSelector: "alt+m", nextMode: "alt+n" });
		expect(c.cycleOrder).toEqual(["plan", "build", "review", "debug", "explore"]);
		expect(c.modes.get("plan")?.instructionText).toBe("PLAN");
		expect(c.hash).toMatch(/^[0-9a-f]{64}$/);
	});

	it("explicit path that does not exist is an actionable error, never a fallback", () => {
		const r = loadConfig({ path: "/nonexistent/mode-manager.json", explicit: true });
		expect(r.status).toBe("invalid");
		if (r.status === "invalid") {
			expect(r.errors[0].code).toBe("CONFIG_MISSING");
			expect(r.errors[0].message).toContain("--mode-config");
		}
	});

	it("default location that does not exist is 'absent'", () => {
		expect(loadConfig({ path: "/nonexistent/mode-manager.json", explicit: false }).status).toBe("absent");
	});

	it("location precedence: flag, env, agent dir", () => {
		expect(locateConfig({ flagPath: "/a.json", envPath: "/b.json", agentDir: "/agent" })).toEqual({ path: "/a.json", explicit: true, source: "flag" });
		expect(locateConfig({ envPath: "/b.json", agentDir: "/agent" })).toEqual({ path: "/b.json", explicit: true, source: "env" });
		expect(locateConfig({ agentDir: "/agent" })).toEqual({
			path: "/agent/mode-manager.json",
			explicit: false,
			source: "agent",
			searched: ["/agent/mode-manager.json"],
		});
	});

	it("rejects unknown properties, missing tools, unknown thinking levels", () => {
		const a = baseConfig();
		(a as Record<string, unknown>).extra = 1;
		expect(invalid(a)).toContain("CONFIG_SCHEMA");
		const b = baseConfig() as { modes: Record<string, Record<string, unknown>> };
		delete b.modes.plan.tools;
		expect(invalid(b)).toContain("CONFIG_SCHEMA");
		const c = baseConfig() as { modes: Record<string, Record<string, unknown>> };
		c.modes.plan.thinkingLevel = "ultra";
		expect(invalid(c)).toContain("CONFIG_SCHEMA");
	});

	it("rejects unknown defaultMode, reserved ids, bad cycleOrder", () => {
		expect(invalid({ ...baseConfig(), defaultMode: "nope" })).toContain("DEFAULT_MODE_UNKNOWN");
		const r = baseConfig() as { modes: Record<string, unknown> };
		r.modes.status = r.modes.plan;
		expect(invalid(r)).toContain("MODE_ID_INVALID");
		expect(invalid({ ...baseConfig(), cycleOrder: ["plan", "plan"] })).toContain("CYCLE_ORDER_DUPLICATE");
		expect(invalid({ ...baseConfig(), cycleOrder: ["x"] })).toContain("CYCLE_ORDER_UNKNOWN");
	});

	it("rejects providers outside allowedProviders and required tools in deniedTools", () => {
		expect(invalid({ ...baseConfig(), allowedProviders: ["anthropic"] })).toContain("PROVIDER_NOT_ALLOWED");
		expect(invalid({ ...baseConfig(), deniedTools: ["bash"] })).toContain("TOOL_DENIED");
	});

	it("rejects shortcut conflicts with Pi defaults and duplicates", () => {
		expect(invalid({ ...baseConfig(), shortcuts: { openSelector: "ctrl+p", nextMode: "alt+n" } })).toContain("SHORTCUT_CONFLICT");
		const d = baseConfig() as { modes: Record<string, Record<string, unknown>> };
		d.modes.plan.shortcut = "alt+m";
		expect(invalid(d)).toContain("SHORTCUT_DUPLICATE");
		expect(loadOk({ ...baseConfig(), shortcuts: { openSelector: null, nextMode: null } }).shortcuts.openSelector).toBeNull();
	});

	it("prompt files: missing, too large, non-UTF-8 are errors; content is part of the hash", () => {
		const cfg = baseConfig() as { modes: Record<string, Record<string, unknown>> };
		cfg.modes.plan.promptFile = "plan.md";
		expect(invalid(cfg)).toContain("PROMPT_FILE_INVALID");
		expect(invalid(cfg, { "plan.md": "x".repeat(64 * 1024 + 1) })).toContain("PROMPT_FILE_INVALID");
		expect(invalid(cfg, { "plan.md": Buffer.from([0xff, 0xfe, 0x00]) })).toContain("PROMPT_FILE_INVALID");
		const a = loadOk(cfg, { "plan.md": "Plan carefully." });
		const b = loadOk(cfg, { "plan.md": "Plan very carefully." });
		expect(a.modes.get("plan")?.instructionText).toBe("Plan carefully.\n\nPLAN");
		expect(a.hash).not.toBe(b.hash);
	});

	it("path policy with bash produces the advisory warning", () => {
		const cfg = baseConfig() as { modes: Record<string, Record<string, unknown>> };
		cfg.modes.build.pathPolicy = { writeScope: "cwd" };
		const c = loadOk(cfg);
		expect(c.warnings.map((w) => w.code)).toContain("PATH_POLICY_ADVISORY");
		expect(c.warnings[0].message).toBe("path policy is advisory: bash is enabled");
	});

	it("hash is stable for identical content and independent of the absolute path", () => {
		expect(loadOk(baseConfig()).hash).toBe(loadOk(baseConfig()).hash);
	});
});

describe("shipped example", () => {
	it("examples/mode-manager.json passes static validation", () => {
		const p = join(dirname(new URL(import.meta.url).pathname), "../../../examples/mode-manager.json");
		const r = loadConfig({ path: p, explicit: true });
		expect(r.status).toBe("ok");
	});
});

describe("config hash vectors (contracts/mode-manager/v1/config-hash)", () => {
	const dir = join(dirname(new URL(import.meta.url).pathname), "../../../contracts/mode-manager/v1/config-hash");
	const vectors = JSON.parse(readFileSync(join(dir, "vectors.json"), "utf8")) as Array<{
		name: string;
		config: unknown;
		prompts: Array<{ path: string; sha256: string }>;
		expectedHash: string;
	}>;
	for (const v of vectors) {
		it(v.name, () => {
			expect(configHash(v.config, v.prompts)).toBe(v.expectedHash);
		});
	}
});
