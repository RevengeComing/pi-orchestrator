import { describe, expect, it, vi } from "vitest";
import { argvApproves, explicitProjectTrust, projectConfigDecision } from "../src/project-trust.ts";

const ARGV = ["node", "pi"];

describe("explicit project trust (ADR-0010 §5.2 amendment)", () => {
	it("Pi does not trust the project ⇒ not allowed, whatever else holds", () => {
		const saved = vi.fn(() => true);
		expect(explicitProjectTrust({ ctxTrusted: false, savedDecision: saved, argv: [...ARGV, "--approve"] }).allowed).toBe(false);
		expect(saved).not.toHaveBeenCalled();
	});

	it("implicit trust (Pi trusts by default, no saved decision, no --approve) is rejected", () => {
		const r = explicitProjectTrust({ ctxTrusted: true, savedDecision: () => null, argv: ARGV });
		expect(r).toEqual({ allowed: false, code: "PROJECT_UNTRUSTED", detail: expect.stringContaining("implicit trust is not accepted") });
	});

	it("a saved negative decision is rejected", () => {
		expect(explicitProjectTrust({ ctxTrusted: true, savedDecision: () => false, argv: ARGV }).allowed).toBe(false);
	});

	it("a saved affirmative decision is accepted", () => {
		expect(explicitProjectTrust({ ctxTrusted: true, savedDecision: () => true, argv: ARGV })).toEqual({ allowed: true });
	});

	it("--approve / -a is accepted without reading the trust store", () => {
		const saved = vi.fn(() => null);
		expect(explicitProjectTrust({ ctxTrusted: true, savedDecision: saved, argv: [...ARGV, "--approve"] }).allowed).toBe(true);
		expect(explicitProjectTrust({ ctxTrusted: true, savedDecision: saved, argv: [...ARGV, "-a"] }).allowed).toBe(true);
		expect(saved).not.toHaveBeenCalled();
	});

	it("--approve after '--' (message text) or as the node/script argv entries does not count", () => {
		expect(argvApproves([...ARGV, "--", "--approve"])).toBe(false);
		expect(argvApproves(["--approve", "-a"])).toBe(false);
		expect(argvApproves([...ARGV, "--approve=yes"])).toBe(false);
	});

	it("only command-line arguments after the binary and script count", () => {
		expect(argvApproves(["node", "pi"])).toBe(false);
		expect(argvApproves(["node", "pi", "--approve"])).toBe(true);
		expect(argvApproves(["node", "--approve"])).toBe(false); // argv[1] is the script, not a CLI option
		expect(argvApproves(["--approve"])).toBe(false);
	});

	it("a trust-store read error is fail-closed", () => {
		const r = explicitProjectTrust({
			ctxTrusted: true,
			savedDecision: () => {
				throw new Error("Invalid trust store");
			},
			argv: ARGV,
		});
		expect(r).toEqual({ allowed: false, code: "PROJECT_UNTRUSTED", detail: expect.stringContaining("Invalid trust store") });
	});
});

describe("project config decision (spec §5.2: never in strict/orchestrated sessions)", () => {
	const TRUSTED = { ctxTrusted: true, savedDecision: () => true, argv: ARGV };

	it("strict mode refuses the project config even when it would be explicitly trusted", () => {
		const saved = vi.fn(() => true);
		const r = projectConfigDecision({ ...TRUSTED, savedDecision: saved, strict: true, protocolRequested: false });
		expect(r).toEqual({ allowed: false, code: "PROJECT_NOT_IN_STRICT", detail: expect.stringContaining("--mode-config") });
		expect(saved).not.toHaveBeenCalled();
	});

	it("any --mode-protocol refuses the project config (also for an --approve invocation)", () => {
		const r = projectConfigDecision({ ...TRUSTED, argv: [...ARGV, "--approve"], strict: false, protocolRequested: true });
		expect(r.allowed === false && r.code === "PROJECT_NOT_IN_STRICT").toBe(true);
	});

	it("without strict/protocol it delegates to explicit trust", () => {
		expect(projectConfigDecision({ ...TRUSTED, strict: false, protocolRequested: false })).toEqual({ allowed: true });
		expect(
			projectConfigDecision({ ctxTrusted: true, savedDecision: () => null, argv: ARGV, strict: false, protocolRequested: false }),
		).toEqual({ allowed: false, code: "PROJECT_UNTRUSTED", detail: expect.any(String) });
	});

	it("an untrusted project is refused before the trust store is read in strict mode", () => {
		const saved = vi.fn(() => true);
		const r = projectConfigDecision({ ctxTrusted: false, savedDecision: saved, argv: ARGV, strict: true, protocolRequested: true });
		expect(r.allowed).toBe(false);
		expect(saved).not.toHaveBeenCalled();
	});
});
