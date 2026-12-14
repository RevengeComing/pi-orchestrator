import { describe, expect, it } from "vitest";
import { checkCtxCapabilities, checkPiCapabilities, checkVersion, SUPPORTED_PI_VERSIONS, supportedPiVersions } from "../src/compat.ts";
import { HelloEntrySchema, parseModeArgs, schemaErrors, TransitionEntrySchema } from "../src/protocol.ts";

describe("compatibility checks (ADR-0001 C2)", () => {
	it("accepts the versions tested on each platform (ADR-0011 §2.1)", () => {
		expect(checkVersion("1.9.1", {}, "linux")).toEqual({ ok: true, untested: false });
		expect(checkVersion("1.10.0", {}, "linux")).toEqual({ ok: true, untested: false });
		expect(checkVersion("1.10.0", {}, "darwin")).toEqual({ ok: true, untested: false });
	});
	it("Pi 1.9.1 on macOS has no native evidence: refused unless explicitly opted in as untested", () => {
		const r = checkVersion("1.9.1", {}, "darwin");
		expect(r.ok).toBe(false);
		if (!r.ok) {
			expect(r.code).toBe("PI_UNSUPPORTED");
			expect(r.message).toContain("darwin");
			expect(r.message).toContain("1.10.0");
		}
		expect(checkVersion("1.9.1", { PI_HARNESS_ALLOW_UNTESTED_PI: "1" }, "darwin")).toEqual({ ok: true, untested: true });
	});
	it("platforms without evidence (e.g. win32) have no tested versions", () => {
		expect(supportedPiVersions("win32")).toEqual([]);
		expect(checkVersion("1.10.0", {}, "win32").ok).toBe(false);
	});
	it("the default platform is the running one", () => {
		expect(SUPPORTED_PI_VERSIONS).toEqual(supportedPiVersions(process.platform));
		expect(checkVersion("1.10.0", {})).toEqual(checkVersion("1.10.0", {}, process.platform));
	});
	it("rejects an untested version with an actionable message", () => {
		const r = checkVersion("1.11.0", {}, "linux");
		expect(r.ok).toBe(false);
		if (!r.ok) {
			expect(r.code).toBe("PI_UNSUPPORTED");
			expect(r.message).toContain("1.11.0");
			expect(r.message).toContain("1.9.1");
			expect(r.message).toContain("PI_HARNESS_ALLOW_UNTESTED_PI");
		}
	});
	it("opt-in allows untested versions but marks them untested", () => {
		expect(checkVersion("1.11.0", { PI_HARNESS_ALLOW_UNTESTED_PI: "1" }, "linux")).toEqual({ ok: true, untested: true });
	});
	it("reports each missing pi capability", () => {
		const pi: Record<string, unknown> = {};
		for (const k of ["setModel", "getThinkingLevel", "setThinkingLevel", "getActiveTools", "setActiveTools", "getAllTools", "appendEntry", "registerFlag", "getFlag", "getSettings", "registerCommand", "registerShortcut", "on"]) {
			pi[k] = () => {};
		}
		pi.events = { emit: () => {} };
		expect(checkPiCapabilities(pi, "1.9.1").ok).toBe(true);
		delete pi.setActiveTools;
		const r = checkPiCapabilities(pi, "1.9.1");
		expect(r.ok).toBe(false);
		if (!r.ok) {
			expect(r.code).toBe("PI_CAPABILITY_MISSING");
			expect(r.message).toContain("setActiveTools");
		}
	});
	it("reports missing ctx capabilities and getSupportedThinkingLevels", () => {
		const ctx = {
			isIdle: () => true,
			hasPendingMessages: () => false,
			abort: () => {},
			modelRegistry: { find() {}, hasConfiguredAuth() {}, getProvider() {}, getRegisteredProviderConfig() {}, getRegisteredNativeProvider() {} },
			sessionManager: { getBranch() {}, getSessionId() {} },
		};
		expect(checkCtxCapabilities(ctx, "1.9.1", () => []).ok).toBe(true);
		const r = checkCtxCapabilities(ctx, "1.9.1", undefined);
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.message).toContain("getSupportedThinkingLevels");
	});
});

describe("/mode argument parsing", () => {
	it.each([
		["", { kind: "select" }],
		["list", { kind: "list" }],
		["status", { kind: "status" }],
		["reload", { kind: "reload" }],
		["off", { kind: "off" }],
		["build", { kind: "switch", modeId: "build" }],
		["build --request t1.0", { kind: "switch", modeId: "build", requestToken: "t1.0" }],
	])("%s", (input, expected) => {
		expect(parseModeArgs(input)).toEqual(expected);
	});
	it.each(["Build", "build --request", "build --request bad/token", "build extra", "list extra", "a".repeat(40)])("invalid: %s", (input) => {
		expect(parseModeArgs(input).kind).toBe("invalid");
	});
});

describe("strict schemas", () => {
	it("reject extra fields and other protocol versions", () => {
		const base = {
			protocol: 1,
			instanceId: null,
			ok: true,
			modeId: "plan",
			reason: "user",
			commitToken: "c",
			configHash: "h",
			stateAfter: { state: "READY", modeId: "plan" },
			at: "t",
		};
		expect(schemaErrors(TransitionEntrySchema, base)).toEqual([]);
		expect(schemaErrors(TransitionEntrySchema, { ...base, extra: 1 }).length).toBeGreaterThan(0);
		expect(schemaErrors(TransitionEntrySchema, { ...base, protocol: 2 }).length).toBeGreaterThan(0);
		expect(schemaErrors(HelloEntrySchema, { protocol: 1 }).length).toBeGreaterThan(0);
	});
});
