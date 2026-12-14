/**
 * Containment uses fs.realpathSync.native (ADR-0011 path-identity rule). On case-insensitive or
 * normalization-insensitive volumes (APFS default) the JS realpath keeps the caller's spelling, so a symlink whose
 * target spells a project path with different case was rejected as "outside" (false rejection), and the containment
 * root depended on how the working directory was typed. The native realpath returns the on-disk spelling.
 *
 * Volume-dependent cases are skipped where the property does not hold (e.g. case-sensitive Linux filesystems), and
 * the case-sensitive behaviour is checked where it does. String canonicalization is not filesystem identity: a
 * macOS firmlink spelling (/System/Volumes/Data/…) keeps a different canonical string and is rejected (fail closed).
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type ConfigLocation, loadConfig, locateConfig } from "../src/config.ts";
import { baseConfig } from "./helpers.ts";

const created: string[] = [];
afterAll(() => {
	for (const d of created) rmSync(d, { recursive: true, force: true });
});
const tmp = (prefix: string): string => {
	const d = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
	created.push(d);
	return d;
};

function project(name: string, promptTarget?: (cwd: string) => string): { cwd: string; agentDir: string } {
	const parent = tmp("mm-native-");
	const cwd = join(parent, name);
	const dir = join(cwd, ".pi", "mode-manager");
	mkdirSync(join(dir, "prompts"), { recursive: true });
	writeFileSync(join(dir, "prompts", "real.md"), "PLAN PROMPT");
	const cfg = baseConfig() as { modes: Record<string, Record<string, unknown>> };
	if (promptTarget) {
		symlinkSync(promptTarget(cwd), join(dir, "prompts", "plan.md"));
		cfg.modes.plan.promptFile = "prompts/plan.md";
	}
	writeFileSync(join(dir, "config.json"), JSON.stringify(cfg));
	return { cwd, agentDir: tmp("mm-agent-") };
}
const locate = (cwd: string): ConfigLocation => locateConfig({ agentDir: "/nonexistent-agent", cwd, projectAllowed: () => ({ allowed: true }) });
const result = (loc: ConfigLocation): string[] => {
	const r = loadConfig(loc);
	return r.status === "invalid" ? r.errors.map((e) => e.code) : [r.status];
};

const probeDir = tmp("mm-volume-");
mkdirSync(join(probeDir, "CaseProbe"));
const caseInsensitive = existsSync(join(probeDir, "caseprobe"));
mkdirSync(join(probeDir, "caf\u00e9"));
const normalizationInsensitive = existsSync(join(probeDir, "cafe\u0301"));
const hasFirmlinks = process.platform === "darwin" && existsSync("/System/Volumes/Data");

describe("containment canonicalization (realpath.native)", () => {
	it.runIf(caseInsensitive)("case-insensitive volume: working directory typed with different case ⇒ canonical on-disk root", () => {
		const { cwd } = project("Proj-Case");
		const loc = locate(cwd.replace("Proj-Case", "proj-case"));
		expect(loc.containmentRoot).toBe(join(cwd, ".pi", "mode-manager"));
		expect(result(loc)).toEqual(["ok"]);
	});

	it.runIf(caseInsensitive)("case-insensitive volume: promptFile symlink spelling a project path with different case is inside", () => {
		const { cwd } = project("Proj-Link", (c) => join(c, ".PI", "Mode-Manager", "prompts", "real.md"));
		expect(result(locate(cwd))).toEqual(["ok"]);
	});

	it.runIf(!caseInsensitive)("case-sensitive volume: a differently cased directory is a different directory (outside)", () => {
		const { cwd } = project("Proj-Sens", (c) => join(c, ".PI", "mode-manager", "prompts", "real.md"));
		mkdirSync(join(cwd, ".PI", "mode-manager", "prompts"), { recursive: true });
		writeFileSync(join(cwd, ".PI", "mode-manager", "prompts", "real.md"), "OTHER");
		expect(result(locate(cwd))).toEqual(["PROMPT_FILE_OUTSIDE_PROJECT"]);
	});

	it.runIf(normalizationInsensitive)("normalization-insensitive volume: NFD spelling of the working directory ⇒ stored (NFC) root", () => {
		const { cwd } = project("caf\u00e9-proj");
		const loc = locate(cwd.replace("caf\u00e9-proj", "cafe\u0301-proj"));
		expect(loc.containmentRoot).toBe(join(cwd, ".pi", "mode-manager"));
		expect(result(loc)).toEqual(["ok"]);
	});

	it("symlink alias of the working directory ⇒ canonical root; config and prompts inside", () => {
		const { cwd } = project("Proj-Alias", (c) => join(c, ".pi", "mode-manager", "prompts", "real.md"));
		const alias = join(tmp("mm-alias-"), "alias");
		symlinkSync(cwd, alias);
		const loc = locate(alias);
		expect(loc.containmentRoot).toBe(join(cwd, ".pi", "mode-manager"));
		expect(result(loc)).toEqual(["ok"]);
	});

	it("a target outside the project stays outside under every spelling", () => {
		const outside = tmp("mm-outside-");
		writeFileSync(join(outside, "x.md"), "SECRET");
		const { cwd } = project("Proj-Out", () => join(outside, "x.md"));
		expect(result(locate(cwd))).toEqual(["PROMPT_FILE_OUTSIDE_PROJECT"]);
	});

	it.runIf(hasFirmlinks)("macOS firmlink spelling: different canonical string ⇒ rejected (fail closed, documented)", () => {
		const { cwd } = project("Proj-Firm", (c) => join("/System/Volumes/Data", c, ".pi", "mode-manager", "prompts", "real.md"));
		// the prompt resolves to the same file, but its canonical string differs from the root's: never accepted
		expect(realpathSync.native(join("/System/Volumes/Data", cwd))).not.toBe(cwd);
		expect(result(locate(cwd))).toEqual(["PROMPT_FILE_OUTSIDE_PROJECT"]);
	});
});
