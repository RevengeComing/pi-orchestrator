/**
 * Review finding 2 (canonicalization): the containment root must come from a successful realpath of the working
 * directory. If canonicalization fails, a trusted project config is CONFIG_UNREADABLE (no lexical fallback).
 */
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { baseConfig } from "./helpers.ts";

const failFor = new Set<string>();
vi.mock("node:fs", async (orig) => {
	const real = await orig<typeof import("node:fs")>();
	const realpathSyncMock = Object.assign(
		(p: fs.PathLike, o?: unknown) => {
			if (failFor.has(String(p))) throw Object.assign(new Error(`EIO: injected realpath failure '${p}'`), { code: "EIO" });
			return real.realpathSync(p, o as never);
		},
		{ native: real.realpathSync.native },
	);
	return { ...real, realpathSync: realpathSyncMock, default: { ...real, realpathSync: realpathSyncMock } };
});

describe("project containment requires canonicalization", () => {
	it("realpath(cwd) fails ⇒ trusted project config is CONFIG_UNREADABLE, never accepted lexically", async () => {
		const { loadConfig, locateConfig } = await import("../src/config.ts");
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "mm-proj-")));
		mkdirSync(join(cwd, ".pi", "mode-manager"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "mode-manager", "config.json"), JSON.stringify(baseConfig()));
		failFor.add(cwd);
		const loc = locateConfig({ agentDir: "/agent", cwd, projectAllowed: () => ({ allowed: true }) });
		failFor.clear();
		expect(loc.source).toBe("project");
		const r = loadConfig(loc);
		expect(r.status === "invalid" && r.errors.map((e) => e.code)).toEqual(["CONFIG_UNREADABLE"]);
		fs.rmSync(cwd, { recursive: true, force: true });
	});
});
