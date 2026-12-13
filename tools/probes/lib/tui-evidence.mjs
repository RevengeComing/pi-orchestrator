// R22/R23 verdicts and evidence validation (tools/probes/tui-mm.mjs and run-m1.mjs). The verdict predicates are defined
// once here; run-m1.mjs re-derives each verdict from the evidence and accepts the child's verdict only if the evidence
// is complete, well-typed and agrees with it, and if the child's exit status agrees with the verdicts.

const VERDICTS = new Set(["PASS", "FAIL", "INVALID"]);
const isNum = (v) => Number.isSafeInteger(v) && v >= 0;
const isBool = (v) => typeof v === "boolean";
const isStr = (v) => typeof v === "string";
const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

export const R23_CHECKS = [
	"keyWorks",
	"modeReloadCompleted",
	"modeReloadKeepsShortcuts",
	"piReloadReplaces",
	"noEffectAfterReloadToNone",
	"trustedProject",
	"untrustedProject",
];

/** R22: deny (BLOCKED(CONFIG_INVALID)) must produce 0 requests; the control must produce at least one. */
export function r22Verdict({ control, deny }) {
	if (control.ready && control.requests >= 1 && deny.blocked && deny.requests === 0) return "PASS";
	return control.requests >= 1 && deny.blocked ? "FAIL" : "INVALID";
}

export function r23Checks(r23) {
	const e = r23.explicit;
	return {
		keyWorks: e.boot === "allow:READY" && e.initial === 1,
		modeReloadCompleted: e.modeReload.notice === true && e.modeReload.transitions === 1,
		modeReloadKeepsShortcuts: e.afterModeReload.newKey === 0 && e.afterModeReload.oldKey === 1,
		piReloadReplaces:
			e.afterPiReload.state === "allow:READY" && e.afterPiReload.oldKey === 0 && e.afterPiReload.newKey === 1 && e.afterPiReload.newKeyAgain === 1,
		noEffectAfterReloadToNone: e.afterReloadToNone.state === "allow:READY" && e.afterReloadToNone.staleKey === 0 && e.handlerErrors === 0,
		trustedProject: r23.trustedProject.boot === "allow:READY" && r23.trustedProject.transitions === 1,
		untrustedProject: r23.untrustedProject.boot === "allow:DISABLED" && r23.untrustedProject.transitions === 0,
	};
}

export function r23Verdict(r23) {
	if (!r23.explicit.boot?.startsWith("allow:READY")) return "INVALID";
	return Object.values(r23Checks(r23)).every(Boolean) ? "PASS" : "FAIL";
}

/** Structural problems of R22 evidence (empty = complete and well-typed). */
export function r22Problems(ev) {
	const p = [];
	if (!isObj(ev)) return ["evidence missing"];
	for (const side of ["control", "deny"]) {
		const x = ev[side];
		if (!isObj(x)) {
			p.push(`${side} missing`);
			continue;
		}
		if (x.ready && x.blocked) p.push(`${side} is both READY and BLOCKED`);
		if (!isBool(x.ready)) p.push(`${side}.ready not boolean`);
		if (!isBool(x.blocked)) p.push(`${side}.blocked not boolean`);
		if (!isNum(x.requests)) p.push(`${side}.requests not a count`);
	}
	return p;
}

/** Structural problems of R23 evidence (empty = complete and well-typed). */
export function r23Problems(ev) {
	const p = [];
	if (!isObj(ev)) return ["evidence missing"];
	const need = (obj, path, keys, pred, what) => {
		if (!isObj(obj)) return void p.push(`${path} missing`);
		for (const k of keys) if (!pred(obj[k])) p.push(`${path}.${k} not ${what}`);
	};
	const e = ev.explicit;
	if (!isObj(e)) p.push("explicit missing");
	else {
		if (!isStr(e.boot)) p.push("explicit.boot not string");
		need(e, "explicit", ["initial", "handlerErrors"], isNum, "a number");
		need(e.modeReload, "explicit.modeReload", ["notice"], isBool, "boolean");
		need(e.modeReload, "explicit.modeReload", ["transitions"], isNum, "a number");
		need(e.afterModeReload, "explicit.afterModeReload", ["newKey", "oldKey"], isNum, "a number");
		need(e.afterPiReload, "explicit.afterPiReload", ["state"], isStr, "string");
		need(e.afterPiReload, "explicit.afterPiReload", ["oldKey", "newKey", "newKeyAgain"], isNum, "a number");
		need(e.afterReloadToNone, "explicit.afterReloadToNone", ["state"], isStr, "string");
		need(e.afterReloadToNone, "explicit.afterReloadToNone", ["staleKey"], isNum, "a number");
	}
	for (const k of ["trustedProject", "untrustedProject"]) {
		need(ev[k], k, ["boot"], isStr, "string");
		need(ev[k], k, ["transitions"], isNum, "a number");
	}
	need(ev.checks, "checks", R23_CHECKS, isBool, "boolean");
	return p;
}

/**
 * Judge the output of tui-mm.mjs. Returns independent results for R22 and R23. A cell is ERROR when its line or
 * evidence is missing or malformed, its reported verdict is unknown or disagrees with the evidence, or the child's exit
 * status contradicts the verdicts (0 iff both PASS).
 */
export function judgeTui({ stdout, status }) {
	const lines = String(stdout ?? "").split("\n").filter((l) => l.startsWith("TUI_RESULTS "));
	const error = (problems) => ({ verdict: "ERROR", evidence: { problems, exitStatus: status } });
	if (lines.length !== 1) {
		const why = lines.length ? "more than one TUI_RESULTS line" : "TUI_RESULTS line missing";
		return { R22: error([why]), R23: error([why]) };
	}
	let res;
	try {
		res = JSON.parse(lines[0].slice("TUI_RESULTS ".length));
	} catch (e) {
		return { R22: error([`TUI_RESULTS not JSON: ${e.message}`]), R23: error([`TUI_RESULTS not JSON: ${e.message}`]) };
	}
	const judge = (id, problemsOf, derive) => {
		const cell = isObj(res) ? res[id] : undefined;
		if (!isObj(cell)) return error([`${id} missing`]);
		const problems = [];
		if (!VERDICTS.has(cell.verdict)) problems.push(`unknown verdict ${JSON.stringify(cell.verdict)}`);
		problems.push(...problemsOf(cell.evidence));
		if (!problems.length) {
			const derived = derive(cell.evidence);
			if (derived !== cell.verdict) problems.push(`reported ${cell.verdict} but the evidence gives ${derived}`);
		}
		return problems.length ? error(problems) : { verdict: cell.verdict, evidence: { ...cell.evidence, exitStatus: status } };
	};
	const R22 = judge("R22", r22Problems, r22Verdict);
	const R23 = judge("R23", r23Problems, (ev) => {
		const checks = r23Checks(ev);
		if (R23_CHECKS.some((key) => ev.checks[key] !== checks[key])) return "checks-mismatch";
		return r23Verdict(ev);
	});
	const bothPass = R22.verdict === "PASS" && R23.verdict === "PASS";
	const bothReported = R22.verdict !== "ERROR" && R23.verdict !== "ERROR";
	if (bothReported && bothPass !== (status === 0)) {
		const why = `exit status ${status} contradicts verdicts R22=${R22.verdict}, R23=${R23.verdict}`;
		return { R22: error([why]), R23: error([why]) };
	}
	return { R22, R23 };
}
