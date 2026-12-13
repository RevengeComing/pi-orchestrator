// Runner evidence validation for R22/R23 (second review, finding 6): a PASS without complete, well-typed and
// consistent evidence is ERROR; the exit status must agree with the verdicts.
import { describe, expect, it } from "vitest";
import { judgeTui, r23Checks } from "../lib/tui-evidence.mjs";

const r22ev = () => ({ control: { blocked: false, ready: true, requests: 1 }, deny: { blocked: true, ready: false, requests: 0 } });
const r23ev = () => {
	const ev = {
		explicit: {
			boot: "allow:READY",
			initial: 1,
			modeReload: { notice: true, transitions: 1 },
			afterModeReload: { newKey: 0, oldKey: 1 },
			afterPiReload: { state: "allow:READY", oldKey: 0, newKey: 1, newKeyAgain: 1 },
			afterReloadToNone: { state: "allow:READY", staleKey: 0 },
			handlerErrors: 0,
		},
		trustedProject: { boot: "allow:READY", transitions: 1 },
		untrustedProject: { boot: "allow:DISABLED", transitions: 0 },
	};
	return { ...ev, checks: r23Checks(ev) };
};
const out = (res, extra = "") => `noise\n${extra}TUI_RESULTS ${JSON.stringify(res)}\nmore noise\n`;
const valid = () => ({ R22: { verdict: "PASS", evidence: r22ev() }, R23: { verdict: "PASS", evidence: r23ev() } });
const verdicts = (j) => [j.R22.verdict, j.R23.verdict];

describe("judgeTui", () => {
	it("valid, consistent evidence with exit 0: both PASS (positive control)", () => {
		const j = judgeTui({ stdout: out(valid()), status: 0 });
		expect(verdicts(j)).toEqual(["PASS", "PASS"]);
		expect(j.R22.evidence.control.requests).toBe(1);
	});

	it("a genuine failure with valid evidence stays FAIL, independently of the other cell", () => {
		const res = valid();
		res.R23.evidence.explicit.modeReload.transitions = 0;
		res.R23.evidence.checks = r23Checks(res.R23.evidence);
		res.R23.verdict = "FAIL";
		expect(verdicts(judgeTui({ stdout: out(res), status: 1 }))).toEqual(["PASS", "FAIL"]);
	});

	it("missing, duplicated or malformed TUI_RESULTS line: both ERROR", () => {
		expect(verdicts(judgeTui({ stdout: "PASS R22\nPASS R23\n", status: 0 }))).toEqual(["ERROR", "ERROR"]);
		expect(verdicts(judgeTui({ stdout: out(valid(), `TUI_RESULTS ${JSON.stringify(valid())}\n`), status: 0 }))).toEqual(["ERROR", "ERROR"]);
		expect(verdicts(judgeTui({ stdout: "TUI_RESULTS {not json", status: 0 }))).toEqual(["ERROR", "ERROR"]);
		expect(verdicts(judgeTui({ stdout: undefined, status: null }))).toEqual(["ERROR", "ERROR"]);
	});

	it("PASS without evidence, or with empty evidence objects: ERROR (the reviewer's example)", () => {
		const a = { R22: { verdict: "PASS", evidence: { control: {}, deny: {} } }, R23: { verdict: "PASS" } };
		expect(verdicts(judgeTui({ stdout: out(a), status: 0 }))).toEqual(["ERROR", "ERROR"]);
		const b = valid();
		delete b.R23.evidence.untrustedProject;
		expect(judgeTui({ stdout: out(b), status: 0 }).R23.verdict).toBe("ERROR");
	});

	it("wrongly typed fields: ERROR", () => {
		const a = valid();
		a.R22.evidence.control.requests = "1";
		expect(judgeTui({ stdout: out(a), status: 0 }).R22.verdict).toBe("ERROR");
		const b = valid();
		b.R23.evidence.explicit.modeReload.notice = "yes";
		expect(judgeTui({ stdout: out(b), status: 0 }).R23.verdict).toBe("ERROR");
	});

	it("PASS contradicted by its own evidence: ERROR", () => {
		const a = valid();
		a.R22.evidence.deny.requests = 1; // a request in the deny case
		expect(judgeTui({ stdout: out(a), status: 0 }).R22.verdict).toBe("ERROR");
		const b = valid();
		b.R23.evidence.explicit.afterModeReload.newKey = 1; // /mode reload changed shortcuts
		expect(judgeTui({ stdout: out(b), status: 0 }).R23.verdict).toBe("ERROR");
		const c = valid();
		c.R23.evidence.checks.keyWorks = false; // reported checks disagree with the evidence
		expect(judgeTui({ stdout: out(c), status: 0 }).R23.verdict).toBe("ERROR");
	});

	it("requires integral counts, exclusive boot states and every reported check", () => {
		for (const mutate of [ev => ev.control.requests = 1.5, ev => ev.control.blocked = true, ev => ev.deny.ready = true]) {
			const res = valid();
			mutate(res.R22.evidence);
			expect(judgeTui({ stdout: out(res), status: 0 }).R22.verdict).toBe("ERROR");
		}
		const res = valid();
		delete res.R23.evidence.checks;
		expect(judgeTui({ stdout: out(res), status: 0 }).R23.verdict).toBe("ERROR");
	});

	it("unknown verdict strings: ERROR", () => {
		const a = valid();
		a.R22.verdict = "OK";
		expect(judgeTui({ stdout: out(a), status: 0 }).R22.verdict).toBe("ERROR");
	});

	it("exit status contradicting the verdicts: both ERROR", () => {
		expect(verdicts(judgeTui({ stdout: out(valid()), status: 1 }))).toEqual(["ERROR", "ERROR"]);
		const res = valid();
		res.R23.evidence.explicit.modeReload.transitions = 0;
		res.R23.evidence.checks = r23Checks(res.R23.evidence);
		res.R23.verdict = "FAIL";
		expect(verdicts(judgeTui({ stdout: out(res), status: 0 }))).toEqual(["ERROR", "ERROR"]);
	});
});
