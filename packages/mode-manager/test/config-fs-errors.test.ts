/**
 * Review finding 2: only genuine absence (ENOENT, ENOTDIR) may count as "no configuration". Unreadable or
 * inaccessible configuration (EACCES, ELOOP, dangling symlinks) is CONFIG_UNREADABLE, never a fallback.
 */
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type ConfigLocation, loadConfig, locateConfig, type ProjectDecision } from "../src/config.ts";
import { baseConfig } from "./helpers.ts";

const ALLOW = (): ProjectDecision => ({ allowed: true });
const DENY = (): ProjectDecision => ({ allowed: false, code: "PROJECT_UNTRUSTED", detail: "untrusted" });
const STRICT = (): ProjectDecision => ({ allowed: false, code: "PROJECT_NOT_IN_STRICT", detail: "strict" });
const isRoot = typeof process.getuid === "function" && process.getuid() === 0; // permission bits do not bind root
const created: string[] = [];
const locked: string[] = [];
afterAll(() => {
	for (const d of locked) chmodSync(d, 0o755);
	for (const d of created) rmSync(d, { recursive: true, force: true });
});

function tmp(prefix: string): string {
	const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	created.push(d);
	return d;
}
/** Agent dir with a valid global config, so that any fallback would be observable as status "ok". */
function agentWithConfig(): string {
	const a = tmp("mm-agent-");
	writeFileSync(join(a, "mode-manager.json"), JSON.stringify(baseConfig()));
	return a;
}
function codes(loc: ConfigLocation): string[] {
	const r = loadConfig(loc);
	return r.status === "invalid" ? r.errors.map((e) => e.code) : [r.status];
}

describe("project config discovery errors", () => {
	it("'.pi' symlink loop (ELOOP): the project config is present, trusted ⇒ CONFIG_UNREADABLE, no fallback", () => {
		const cwd = tmp("mm-proj-");
		symlinkSync(join(cwd, ".pi"), join(cwd, ".pi"));
		const loc = locateConfig({ agentDir: agentWithConfig(), cwd, projectAllowed: ALLOW });
		expect(loc.source).toBe("project");
		expect(codes(loc)).toEqual(["CONFIG_UNREADABLE"]);
	});

	it.skipIf(isRoot)("'.pi/mode-manager' not searchable (EACCES), trusted ⇒ CONFIG_UNREADABLE, no fallback", () => {
		const cwd = tmp("mm-proj-");
		const dir = join(cwd, ".pi", "mode-manager");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "config.json"), JSON.stringify(baseConfig()));
		chmodSync(dir, 0o000);
		locked.push(dir);
		const loc = locateConfig({ agentDir: agentWithConfig(), cwd, projectAllowed: ALLOW });
		expect(loc.source).toBe("project");
		expect(codes(loc)).toEqual(["CONFIG_UNREADABLE"]);
	});

	it("an inaccessible untrusted project config is reported as ignored; the global config is used", () => {
		const cwd = tmp("mm-proj-");
		symlinkSync(join(cwd, ".pi"), join(cwd, ".pi"));
		const loc = locateConfig({ agentDir: agentWithConfig(), cwd, projectAllowed: DENY });
		expect(loc.source).toBe("agent");
		expect(loc.ignoredProject?.code).toBe("PROJECT_UNTRUSTED");
		expect(codes(loc)).toEqual(["ok"]);
	});

	it("strict/protocol sessions are unaffected by project discovery errors", () => {
		const cwd = tmp("mm-proj-");
		symlinkSync(join(cwd, ".pi"), join(cwd, ".pi"));
		const loc = locateConfig({ agentDir: agentWithConfig(), cwd, projectAllowed: STRICT });
		expect(loc.source).toBe("agent");
		expect(codes(loc)).toEqual(["ok"]);
	});

	it("genuine absence (no .pi, or .pi is a regular file) still falls through to the global config", () => {
		const a = tmp("mm-proj-");
		expect(locateConfig({ agentDir: agentWithConfig(), cwd: a, projectAllowed: ALLOW }).source).toBe("agent");
		const b = tmp("mm-proj-");
		writeFileSync(join(b, ".pi"), "file");
		expect(locateConfig({ agentDir: agentWithConfig(), cwd: b, projectAllowed: ALLOW }).source).toBe("agent");
	});
});

describe("global and explicit config discovery errors", () => {
	it("global config symlink loop (ELOOP) ⇒ CONFIG_UNREADABLE, not 'absent' (DISABLED)", () => {
		const a = tmp("mm-agent-");
		symlinkSync(join(a, "mode-manager.json"), join(a, "mode-manager.json"));
		expect(codes(locateConfig({ agentDir: a }))).toEqual(["CONFIG_UNREADABLE"]);
	});

	it("dangling global config symlink ⇒ CONFIG_UNREADABLE, not 'absent'", () => {
		const a = tmp("mm-agent-");
		symlinkSync(join(a, "missing.json"), join(a, "mode-manager.json"));
		expect(codes(locateConfig({ agentDir: a }))).toEqual(["CONFIG_UNREADABLE"]);
	});

	it.skipIf(isRoot)("agent dir not searchable (EACCES) ⇒ CONFIG_UNREADABLE, not 'absent'", () => {
		const a = tmp("mm-agent-");
		writeFileSync(join(a, "mode-manager.json"), JSON.stringify(baseConfig()));
		chmodSync(a, 0o000);
		locked.push(a);
		expect(codes(locateConfig({ agentDir: a }))).toEqual(["CONFIG_UNREADABLE"]);
	});

	it("genuinely absent global config is still 'absent'", () => {
		expect(codes(locateConfig({ agentDir: tmp("mm-agent-") }))).toEqual(["absent"]);
		const f = tmp("mm-agent-");
		writeFileSync(join(f, "notadir"), "x");
		expect(codes(locateConfig({ agentDir: join(f, "notadir") }))).toEqual(["absent"]); // ENOTDIR
	});

	it("explicit path: missing is CONFIG_MISSING (unchanged), a symlink loop is CONFIG_UNREADABLE", () => {
		const d = tmp("mm-explicit-");
		expect(codes(locateConfig({ flagPath: join(d, "none.json"), agentDir: "/agent" }))).toEqual(["CONFIG_MISSING"]);
		symlinkSync(join(d, "loop.json"), join(d, "loop.json"));
		expect(codes(locateConfig({ flagPath: join(d, "loop.json"), agentDir: "/agent" }))).toEqual(["CONFIG_UNREADABLE"]);
	});
});
