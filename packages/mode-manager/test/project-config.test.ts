import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { type ConfigLocation, loadConfig, locateConfig, type ProjectDecision } from "../src/config.ts";
import { baseConfig } from "./helpers.ts";

const ALLOW = (): ProjectDecision => ({ allowed: true });
const DENY = (): ProjectDecision => ({ allowed: false, code: "PROJECT_UNTRUSTED", detail: "nope" });

const created: string[] = [];
afterAll(() => {
	for (const d of created) rmSync(d, { recursive: true, force: true });
});

function tmp(prefix: string): string {
	const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	created.push(d);
	return d;
}

/** Temporary project with <cwd>/.pi/mode-manager/config.json and extra files relative to that directory. */
function project(cfg: unknown | null = baseConfig(), files: Record<string, string> = {}): { cwd: string; dir: string; agentDir: string } {
	const cwd = tmp("mm-proj-");
	const dir = join(cwd, ".pi", "mode-manager");
	mkdirSync(dir, { recursive: true });
	for (const [name, content] of Object.entries(files)) {
		mkdirSync(join(dir, name, ".."), { recursive: true });
		writeFileSync(join(dir, name), content);
	}
	if (cfg !== null) writeFileSync(join(dir, "config.json"), typeof cfg === "string" ? cfg : JSON.stringify(cfg));
	return { cwd, dir, agentDir: tmp("mm-agent-") };
}

function withPrompt(promptFile: string): Record<string, unknown> {
	const cfg = baseConfig() as { modes: Record<string, Record<string, unknown>> };
	cfg.modes.plan.promptFile = promptFile;
	return cfg;
}

function codes(loc: ConfigLocation): string[] {
	const r = loadConfig(loc);
	return r.status === "invalid" ? r.errors.map((e) => e.code) : [r.status];
}

describe("project-local config discovery (spec §5.2)", () => {
	it("explicit flag and env keep precedence over a project config; trust is not consulted", () => {
		const { cwd, agentDir } = project();
		const spy = vi.fn(ALLOW);
		expect(locateConfig({ flagPath: "/a.json", envPath: "/b.json", agentDir, cwd, projectAllowed: spy })).toEqual({ path: "/a.json", explicit: true, source: "flag" });
		expect(locateConfig({ envPath: "/b.json", agentDir, cwd, projectAllowed: spy })).toEqual({ path: "/b.json", explicit: true, source: "env" });
		expect(spy).not.toHaveBeenCalled();
	});

	it("allowed project config wins over the agent-dir config and loads", () => {
		const { cwd, dir, agentDir } = project();
		writeFileSync(join(agentDir, "mode-manager.json"), JSON.stringify(baseConfig()));
		const loc = locateConfig({ agentDir, cwd, projectAllowed: ALLOW });
		expect(loc).toEqual({
			path: join(dir, "config.json"),
			explicit: false,
			source: "project",
			containmentRoot: dir,
			searched: [join(dir, "config.json"), join(agentDir, "mode-manager.json")],
		});
		expect(loadConfig(loc).status).toBe("ok");
	});

	it("disallowed project config is ignored (reported), and the agent-dir location is used", () => {
		const { cwd, dir, agentDir } = project();
		const loc = locateConfig({ agentDir, cwd, projectAllowed: DENY });
		expect(loc.source).toBe("agent");
		expect(loc.path).toBe(join(agentDir, "mode-manager.json"));
		expect(loc.ignoredProject).toEqual({ path: join(dir, "config.json"), code: "PROJECT_UNTRUSTED", detail: "nope" });
		expect(loadConfig(loc).status).toBe("absent");
		const strict = locateConfig({
			agentDir,
			cwd,
			projectAllowed: () => ({ allowed: false, code: "PROJECT_NOT_IN_STRICT", detail: "strict" }),
		});
		expect(strict.ignoredProject?.code).toBe("PROJECT_NOT_IN_STRICT");
	});

	it("without a project config, trust is never consulted", () => {
		const cwd = tmp("mm-empty-");
		const spy = vi.fn(ALLOW);
		const loc = locateConfig({ agentDir: "/agent", cwd, projectAllowed: spy });
		expect(loc).toEqual({ path: "/agent/mode-manager.json", explicit: false, source: "agent", searched: [join(cwd, ".pi/mode-manager/config.json"), "/agent/mode-manager.json"] });
		expect(spy).not.toHaveBeenCalled();
	});

	it("cwd only: a config in a parent directory is not discovered", () => {
		const { cwd, agentDir } = project();
		const child = join(cwd, "sub");
		mkdirSync(child);
		const spy = vi.fn(ALLOW);
		expect(locateConfig({ agentDir, cwd: child, projectAllowed: spy }).source).toBe("agent");
		expect(spy).not.toHaveBeenCalled();
	});

	it("an invalid project config is invalid; never a fallback to the agent-dir config", () => {
		const { cwd, agentDir } = project("{ not json");
		writeFileSync(join(agentDir, "mode-manager.json"), JSON.stringify(baseConfig()));
		const loc = locateConfig({ agentDir, cwd, projectAllowed: ALLOW });
		expect(loc.source).toBe("project");
		expect(codes(loc)).toEqual(["CONFIG_PARSE"]);
	});

	it("hash is identical for the same content as a project or explicit config", () => {
		const { cwd, dir, agentDir } = project(withPrompt("prompts/plan.md"), { "prompts/plan.md": "Plan." });
		const a = loadConfig(locateConfig({ agentDir, cwd, projectAllowed: ALLOW }));
		const b = loadConfig({ path: join(dir, "config.json"), explicit: true });
		expect(a.status === "ok" && b.status === "ok" && a.config.hash === b.config.hash).toBe(true);
	});
});

describe("project config containment (realpath)", () => {
	const locate = (cwd: string, agentDir: string) => locateConfig({ agentDir, cwd, projectAllowed: ALLOW });

	it("config.json symlinked to a file outside the project directory is rejected", () => {
		const { cwd, dir, agentDir } = project(null);
		const outside = join(tmp("mm-out-"), "evil.json");
		writeFileSync(outside, JSON.stringify(baseConfig()));
		symlinkSync(outside, join(dir, "config.json"));
		expect(codes(locate(cwd, agentDir))).toEqual(["CONFIG_OUTSIDE_PROJECT"]);
	});

	it(".pi symlinked to a directory outside the project is rejected", () => {
		const cwd = tmp("mm-proj-");
		const out = tmp("mm-out-");
		mkdirSync(join(out, "mode-manager"));
		writeFileSync(join(out, "mode-manager", "config.json"), JSON.stringify(baseConfig()));
		symlinkSync(out, join(cwd, ".pi"));
		const loc = locate(cwd, tmp("mm-agent-"));
		expect(loc.source).toBe("project");
		expect(codes(loc)).toEqual(["CONFIG_OUTSIDE_PROJECT"]);
	});

	it("a dangling config symlink is present (invalid), never 'absent' and never a fallback", () => {
		const { cwd, dir, agentDir } = project(null);
		writeFileSync(join(agentDir, "mode-manager.json"), JSON.stringify(baseConfig()));
		symlinkSync(join(dir, "missing.json"), join(dir, "config.json"));
		const loc = locate(cwd, agentDir);
		expect(loc.source).toBe("project");
		expect(codes(loc)).toEqual(["CONFIG_UNREADABLE"]);
	});

	it("a missing prompt file inside the project is PROMPT_FILE_INVALID (not mislabelled as an escape)", () => {
		const p = project(withPrompt("prompts/none.md"));
		expect(codes(locate(p.cwd, p.agentDir))).toEqual(["PROMPT_FILE_INVALID"]);
	});

	it("promptFile escaping via '..', absolute path or symlink is rejected", () => {
		const out = tmp("mm-out-");
		writeFileSync(join(out, "secret.md"), "SECRET");
		const rel = project(withPrompt(`../../../${out.split("/").pop()}/secret.md`)); // tmp/<proj>/.pi/mode-manager → tmp/<out>
		expect(codes(locate(rel.cwd, rel.agentDir))).toContain("PROMPT_FILE_OUTSIDE_PROJECT");
		const abs = project(withPrompt(join(out, "secret.md")));
		expect(codes(locate(abs.cwd, abs.agentDir))).toContain("PROMPT_FILE_OUTSIDE_PROJECT");
		const link = project(withPrompt("prompts/plan.md"));
		mkdirSync(join(link.dir, "prompts"));
		symlinkSync(join(out, "secret.md"), join(link.dir, "prompts", "plan.md"));
		expect(codes(locate(link.cwd, link.agentDir))).toContain("PROMPT_FILE_OUTSIDE_PROJECT");
		// project files outside .pi/mode-manager (e.g. the repository root) are outside too
		const root = project(withPrompt("../../README.md"));
		writeFileSync(join(root.cwd, "README.md"), "readme");
		expect(codes(locate(root.cwd, root.agentDir))).toContain("PROMPT_FILE_OUTSIDE_PROJECT");
	});

	it("prompt files inside the project directory (incl. internal symlinks) load", () => {
		const p = project(withPrompt("prompts/plan.md"), { "prompts/real.md": "Plan carefully." });
		symlinkSync(join(p.dir, "prompts", "real.md"), join(p.dir, "prompts", "plan.md"));
		const r = loadConfig(locate(p.cwd, p.agentDir));
		expect(r.status).toBe("ok");
		if (r.status === "ok") expect(r.config.modes.get("plan")?.instructionText).toBe("Plan carefully.\n\nPLAN");
	});

	it("explicit and global configs are not restricted", () => {
		const out = tmp("mm-out-");
		writeFileSync(join(out, "secret.md"), "OUTSIDE");
		const cfg = withPrompt(join(out, "secret.md"));
		const explicitDir = tmp("mm-explicit-");
		writeFileSync(join(explicitDir, "c.json"), JSON.stringify(cfg));
		expect(loadConfig(locateConfig({ flagPath: join(explicitDir, "c.json"), agentDir: "/agent" })).status).toBe("ok");
		const agentDir = tmp("mm-agent-");
		writeFileSync(join(agentDir, "mode-manager.json"), JSON.stringify(cfg));
		const loc = locateConfig({ agentDir, cwd: tmp("mm-empty-"), projectAllowed: ALLOW });
		expect(loc.source).toBe("agent");
		expect(loadConfig(loc).status).toBe("ok");
	});
});

describe("an ignored project config cannot influence the session", () => {
	it("a malformed untrusted project config does not block; the agent config loads", () => {
		const { cwd, agentDir } = project("{ not json");
		writeFileSync(join(agentDir, "mode-manager.json"), JSON.stringify(baseConfig()));
		const loc = locateConfig({ agentDir, cwd, projectAllowed: DENY });
		expect(loc.source).toBe("agent");
		const r = loadConfig(loc);
		expect(r.status).toBe("ok");
		if (r.status === "ok") expect(r.config.defaultMode).toBe("plan");
	});

	it("a hostile promptFile in an untrusted project config is never read", () => {
		const out = tmp("mm-out-");
		writeFileSync(join(out, "secret.md"), "SECRET");
		const { cwd, agentDir } = project(withPrompt(join(out, "secret.md")));
		writeFileSync(join(agentDir, "mode-manager.json"), JSON.stringify(baseConfig()));
		const r = loadConfig(locateConfig({ agentDir, cwd, projectAllowed: DENY }));
		expect(r.status).toBe("ok");
		if (r.status === "ok") {
			expect(r.config.modes.get("plan")?.instructionText).toBe("PLAN"); // agent config, not the project one
			expect(r.config.path).toBe(join(agentDir, "mode-manager.json"));
		}
	});

	it("a trusted project config does not win over a strict session: the agent config is used", () => {
		const { cwd, agentDir } = project(); // project defaultMode is the same; use an agent config that differs
		const agentCfg = baseConfig();
		agentCfg.defaultMode = "review";
		writeFileSync(join(agentDir, "mode-manager.json"), JSON.stringify(agentCfg));
		const loc = locateConfig({
			agentDir,
			cwd,
			projectAllowed: () => ({ allowed: false, code: "PROJECT_NOT_IN_STRICT", detail: "strict" }),
		});
		expect(loc.source).toBe("agent");
		const r = loadConfig(loc);
		expect(r.status === "ok" && r.config.defaultMode).toBe("review");
	});
});

describe("project lookup edge cases", () => {
	it("a present project config without a trust callback is refused (no trust decision available)", () => {
		const { cwd, agentDir } = project();
		const loc = locateConfig({ agentDir, cwd });
		expect(loc.source).toBe("agent");
		expect(loc.ignoredProject).toEqual({ path: join(cwd, ".pi/mode-manager/config.json"), code: "PROJECT_UNTRUSTED", detail: "no trust decision available" });
	});

	it(".pi is a regular file: no project config, no crash, agent location used", () => {
		const cwd = tmp("mm-proj-");
		writeFileSync(join(cwd, ".pi"), "not a directory");
		const spy = vi.fn(ALLOW);
		const loc = locateConfig({ agentDir: "/agent", cwd, projectAllowed: spy });
		expect(loc).toEqual({
			path: "/agent/mode-manager.json",
			explicit: false,
			source: "agent",
			searched: [join(cwd, ".pi/mode-manager/config.json"), "/agent/mode-manager.json"],
		});
		expect(spy).not.toHaveBeenCalled();
	});

	it("a relative cwd resolves against the process cwd", () => {
		const proj = project(undefined);
		const rel = relative(resolve("."), proj.cwd);
		expect(isAbsolute(rel)).toBe(false); // a real relative path, wherever TMPDIR is
		const loc = locateConfig({ agentDir: proj.agentDir, cwd: rel, projectAllowed: ALLOW });
		expect(loc.source).toBe("project");
		expect(loc.path).toBe(join(proj.cwd, ".pi/mode-manager/config.json"));
	});

	it("a promptFile resolving to the config directory itself is refused (fail closed)", () => {
		const p = project(withPrompt("."));
		const codes = loadConfig(locateConfig({ agentDir: p.agentDir, cwd: p.cwd, projectAllowed: ALLOW }));
		expect(codes.status === "invalid" && codes.errors.map((e) => e.code)).toContain("PROMPT_FILE_OUTSIDE_PROJECT");
	});
});
