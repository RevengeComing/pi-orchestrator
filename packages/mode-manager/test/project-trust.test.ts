import { parseArgs } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { argvApproves, explicitProjectTrust, projectConfigDecision } from "../src/project-trust.ts";

const ARGV = ["node", "pi"];

describe("explicit project trust (ADR-0010 §5.2 amendment)", () => {
	it("Pi does not trust the project ⇒ not allowed, whatever else holds", () => {
		const saved = vi.fn(() => true);
		expect(explicitProjectTrust({ ctxTrusted: false, savedDecision: saved, parse: parseArgs, argv: [...ARGV, "--approve"] }).allowed).toBe(false);
		expect(saved).not.toHaveBeenCalled();
	});

	it("implicit trust (Pi trusts by default, no saved decision, no --approve) is rejected", () => {
		const r = explicitProjectTrust({ ctxTrusted: true, savedDecision: () => null, parse: parseArgs, argv: ARGV });
		expect(r).toEqual({ allowed: false, code: "PROJECT_UNTRUSTED", detail: expect.stringContaining("implicit trust is not accepted") });
	});

	it("a saved negative decision is rejected", () => {
		expect(explicitProjectTrust({ ctxTrusted: true, savedDecision: () => false, parse: parseArgs, argv: ARGV }).allowed).toBe(false);
	});

	it("a saved affirmative decision is accepted", () => {
		expect(explicitProjectTrust({ ctxTrusted: true, savedDecision: () => true, parse: parseArgs, argv: ARGV })).toEqual({ allowed: true });
	});

	it("--approve / -a is accepted without reading the trust store", () => {
		const saved = vi.fn(() => null);
		expect(explicitProjectTrust({ ctxTrusted: true, savedDecision: saved, parse: parseArgs, argv: [...ARGV, "--approve"] }).allowed).toBe(true);
		expect(explicitProjectTrust({ ctxTrusted: true, savedDecision: saved, parse: parseArgs, argv: [...ARGV, "-a"] }).allowed).toBe(true);
		expect(saved).not.toHaveBeenCalled();
	});

	it("--approve after '--' (message text) or as the node/script argv entries does not count", () => {
		expect(argvApproves([...ARGV, "--", "--approve"], parseArgs)).toBe(false);
		expect(argvApproves(["--approve", "-a"], parseArgs)).toBe(false);
		expect(argvApproves([...ARGV, "--approve=yes"], parseArgs)).toBe(false);
	});

	it("only command-line arguments after the binary and script count", () => {
		expect(argvApproves(["node", "pi"], parseArgs)).toBe(false);
		expect(argvApproves(["node", "pi", "--approve"], parseArgs)).toBe(true);
		expect(argvApproves(["node", "--approve"], parseArgs)).toBe(false); // argv[1] is the script, not a CLI option
		expect(argvApproves(["--approve"], parseArgs)).toBe(false);
	});

	it("a trust-store read error is fail-closed", () => {
		const r = explicitProjectTrust({
			ctxTrusted: true,
			savedDecision: () => {
				throw new Error("Invalid trust store");
			},
			argv: ARGV,
			parse: parseArgs,
		});
		expect(r).toEqual({ allowed: false, code: "PROJECT_UNTRUSTED", detail: expect.stringContaining("Invalid trust store") });
	});
});

describe("project config decision (spec §5.2: never in strict/orchestrated sessions)", () => {
	const TRUSTED = { ctxTrusted: true, savedDecision: () => true, argv: ARGV, parse: parseArgs };

	it("strict mode refuses the project config even when it would be explicitly trusted", () => {
		const saved = vi.fn(() => true);
		const r = projectConfigDecision({ ...TRUSTED, savedDecision: saved, strict: true, protocolRequested: false });
		expect(r).toEqual({ allowed: false, code: "PROJECT_NOT_IN_STRICT", detail: expect.stringContaining("--mode-config") });
		expect(saved).not.toHaveBeenCalled();
	});

	it("any --mode-protocol refuses the project config (also for an --approve invocation)", () => {
		const r = projectConfigDecision({ ...TRUSTED, parse: parseArgs, argv: [...ARGV, "--approve"], strict: false, protocolRequested: true });
		expect(r.allowed === false && r.code === "PROJECT_NOT_IN_STRICT").toBe(true);
	});

	it("without strict/protocol it delegates to explicit trust", () => {
		expect(projectConfigDecision({ ...TRUSTED, strict: false, protocolRequested: false })).toEqual({ allowed: true });
		expect(
			projectConfigDecision({ ctxTrusted: true, savedDecision: () => null, parse: parseArgs, argv: ARGV, strict: false, protocolRequested: false }),
		).toEqual({ allowed: false, code: "PROJECT_UNTRUSTED", detail: expect.any(String) });
	});

	it("an untrusted project is refused before the trust store is read in strict mode", () => {
		const saved = vi.fn(() => true);
		const r = projectConfigDecision({ ctxTrusted: false, savedDecision: saved, parse: parseArgs, argv: ARGV, strict: true, protocolRequested: true });
		expect(r.allowed).toBe(false);
		expect(saved).not.toHaveBeenCalled();
	});
});

describe("approval detection uses Pi's own argument parser (review finding 1)", () => {
	// Pi's startup: main(process.argv.slice(2)) -> applyAgentDirArg -> parseArgs. Approval is what Pi parsed.
	const approves = (...args: string[]) => argvApproves(["node", "pi", ...args], parseArgs);

	it("--approve / -a consumed as another option's value is not approval", () => {
		expect(approves("--name", "--approve")).toBe(false);
		expect(approves("-e", "-a")).toBe(false);
		expect(approves("--append-system-prompt", "--approve")).toBe(false);
		expect(approves("--session-dir", "-a")).toBe(false);
		expect(approves("--agent-dir", "--approve")).toBe(false); // removed by Pi before parsing
	});

	it("real approval in any position before '--' is approval (also after a positional message)", () => {
		expect(approves("--approve")).toBe(true);
		expect(approves("-a")).toBe(true);
		expect(approves("--mode", "rpc", "--approve")).toBe(true);
		expect(approves("hello", "--approve")).toBe(true);
		expect(approves("--name", "x", "--approve")).toBe(true);
		expect(approves("--agent-dir", "/tmp/a", "--approve")).toBe(true);
	});

	it("conflicting approval flags: the last one wins, exactly as in Pi", () => {
		expect(approves("--approve", "--no-approve")).toBe(false);
		expect(approves("-a", "-na")).toBe(false);
		expect(approves("--no-approve", "--approve")).toBe(true);
	});

	it("extension flags never consume a dash-prefixed token (Pi's rule), so the approval stays approval", () => {
		expect(approves("--mode-config", "--approve")).toBe(true);
		expect(parseArgs(["--mode-config", "--approve"]).projectTrustOverride).toBe(true); // Pi agrees
		expect(approves("--mode-config", "x.json", "--approve")).toBe(true);
	});

	it("after '--' everything is message text", () => {
		expect(approves("--", "--approve")).toBe(false);
		expect(approves("--", "-a")).toBe(false);
	});

	it("an argument list Pi would reject (parse errors) is ambiguous and never approval", () => {
		expect(approves("--approve", "--mode", "bogus")).toBe(false);
		expect(approves("--approve", "-zz")).toBe(false);
	});

	it("explicit trust uses the parser: '--name --approve' with implicit Pi trust is not trusted", () => {
		const r = explicitProjectTrust({ ctxTrusted: true, savedDecision: () => null, argv: ["node", "pi", "--name", "--approve"], parse: parseArgs });
		expect(r.allowed).toBe(false);
	});
});
