// R22: interactive TUI path against the REAL pi-mode-manager, driven through a pseudo-terminal (util-linux `script`).
// Deny: --mode-config points to a missing file ⇒ BLOCKED(CONFIG_INVALID); a typed prompt must produce 0 requests.
// Control: valid configuration ⇒ READY; a typed prompt must produce >= 1 request.
import { ensureSandbox } from "./lib/env.mjs";
ensureSandbox();
const { spawn } = await import("node:child_process");
const { rmSync, writeFileSync } = await import("node:fs");
const { join, resolve } = await import("node:path");
const { startMock } = await import("./lib/mock-llm.mjs");
const { makeAgentDir, PROBES_DIR, piRelease } = await import("./lib/env.mjs");
const { judgeTui, r22Verdict, r23Checks, r23Verdict } = await import("./lib/tui-evidence.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const release = piRelease();
const MODE_MANAGER = join(resolve(PROBES_DIR, "../.."), "packages/mode-manager/src/index.ts");
const TRIGGER = join(PROBES_DIR, "ext/trigger.ts");
const mock = await startMock();

async function runTui(validConfig) {
	mock.reset();
	const ad = makeAgentDir(mock.url);
	const cfgPath = join(ad.dir, "mm.json");
	writeFileSync(
		cfgPath,
		JSON.stringify({
			schema: 1,
			defaultMode: "plan",
			modes: { plan: { label: "Plan", provider: "mockgood", modelId: "mock-a", thinkingLevel: "high", tools: ["read", "ls"] } },
		}),
	);
	const piCmd = [
		release.bin, "--agent-dir", ad.dir, "--offline", "--no-extensions", "-e", TRIGGER, "-e", MODE_MANAGER,
		"--no-skills", "--no-prompt-templates", "--no-context-files", "--no-session", "--tui-mode", "regular",
		"--mode-config", validConfig ? cfgPath : "/nonexistent/mm.json",
	].map((a) => `'${a}'`).join(" ");
	const child = spawn("script", ["-qfec", `stty cols 120 rows 40; exec ${piCmd}`, "/dev/null"], {
		cwd: ad.work,
		env: { ...process.env, TERM: "xterm-256color", PROBE_MOCK_URL: mock.url },
		stdio: ["pipe", "pipe", "pipe"],
	});
	let out = "";
	child.stdout.on("data", (d) => (out += d.toString()));
	child.stderr.on("data", (d) => (out += d.toString()));
	const since = Date.now();
	await sleep(6000);
	const blocked = mock.marks.some((m) => String(m.state).startsWith("deny:BLOCKED:CONFIG_INVALID"));
	const ready = mock.marks.some((m) => String(m.state).startsWith("allow:READY"));
	for (const ch of "hello from tui") {
		child.stdin.write(ch);
		await sleep(20);
	}
	child.stdin.write("\r");
	await sleep(4000);
	const requests = mock.count("/good", { after: since });
	for (const k of ["\x03", "\x03", "\x04"]) {
		child.stdin.write(k);
		await sleep(300);
	}
	await sleep(1000);
	child.kill("SIGTERM");
	rmSync(ad.dir, { recursive: true, force: true });
	rmSync(ad.work, { recursive: true, force: true });
	return { blocked, ready, requests };
}

const control = await runTui(true);
const deny = await runTui(false);
console.log(JSON.stringify({ control, deny }, null, 2));
const verdict = r22Verdict({ control, deny });
console.log(`${verdict} R22 interactive TUI prompt (real mode manager)`);

// ---------------------------------------------------------------- R23: shortcuts registered in session_start
// The mode manager registers shortcuts from the configuration it actually loaded, inside session_start. Evidence:
// a transition (deny:TRANSITIONING mark) per key press. Checks: the key works; /mode reload does not change
// shortcuts (documented: Pi /reload required); after Pi /reload the new key works, the old key is inert, and one
// press is exactly one transition (no duplicate handlers); after Pi /reload to a configuration with no shortcuts the
// old key has no effect and raises no handler error (Pi keeps the previous callback in that case; the discarded
// instance is inert because Pi invalidates its API and the mode manager guards it. This check does not discriminate
// between the two: it also passes with the mode manager's guard removed); a trusted project config gets shortcuts,
// an implicitly trusted one none.
const { mkdirSync } = await import("node:fs");
const ALT = (k) => `\x1b${k}`;
function r23Config(shortcuts) {
	return {
		schema: 1,
		defaultMode: "plan",
		shortcuts,
		modes: {
			plan: { label: "Plan", provider: "mockgood", modelId: "mock-a", thinkingLevel: "high", tools: ["read", "ls"] },
			build: { label: "Build", provider: "mockgood", modelId: "mock-b", thinkingLevel: "medium", tools: ["read", "ls"] },
		},
	};
}
function startTui(ad, extraArgs) {
	const piCmd = [
		release.bin, "--agent-dir", ad.dir, "--offline", "--no-extensions", "-e", TRIGGER, "-e", MODE_MANAGER,
		"--no-skills", "--no-prompt-templates", "--no-context-files", "--no-session", "--tui-mode", "regular", ...extraArgs,
	].map((a) => `'${a}'`).join(" ");
	const child = spawn("script", ["-qfec", `stty cols 120 rows 40; exec ${piCmd}`, "/dev/null"], {
		cwd: ad.work,
		env: { ...process.env, TERM: "xterm-256color", PROBE_MOCK_URL: mock.url },
		stdio: ["pipe", "pipe", "pipe"],
	});
	const tui = { child, out: "" };
	child.stdout.on("data", (d) => (tui.out += d.toString()));
	child.stderr.on("data", (d) => (tui.out += d.toString()));
	return tui;
}
async function typeLine(tui, text) {
	for (const ch of text) {
		tui.child.stdin.write(ch);
		await sleep(20);
	}
	await sleep(200);
	tui.child.stdin.write("\r");
	await sleep(300);
	tui.child.stdin.write("\r"); // second Enter in case the first one accepted an autocomplete item; empty input is ignored
	await sleep(3500);
}
/** Number of transitions started by one key press. */
async function press(tui, key) {
	const t = Date.now();
	tui.child.stdin.write(key);
	await sleep(1500);
	return mock.marks.filter((m) => m.t >= t && m.state === "deny:TRANSITIONING").length;
}
async function stopTui(tui, ad) {
	for (const k of ["\x03", "\x03", "\x04"]) {
		tui.child.stdin.write(k);
		await sleep(300);
	}
	await sleep(1000);
	tui.child.kill("SIGTERM");
	rmSync(ad.dir, { recursive: true, force: true });
	rmSync(ad.work, { recursive: true, force: true });
}
const stateNow = () => mock.marks.at(-1)?.state;

async function r23Explicit() {
	mock.reset();
	const ad = makeAgentDir(mock.url);
	const cfgPath = join(ad.dir, "mm.json");
	writeFileSync(cfgPath, JSON.stringify(r23Config({ openSelector: null, nextMode: "alt+n" })));
	const tui = startTui(ad, ["--mode-config", cfgPath]);
	await sleep(6000);
	const r = { boot: stateNow() };
	r.initial = await press(tui, ALT("n"));
	writeFileSync(cfgPath, JSON.stringify(r23Config({ openSelector: null, nextMode: "alt+j" })));
	const outAt = tui.out.length;
	const reloadAt = Date.now();
	await typeLine(tui, "/mode reload");
	const reloadText = tui.out.slice(outAt).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
	r.modeReload = {
		// the command really ran: its result notice is on screen, and the hash change re-applied the mode exactly once
		notice: /\/mode reload: configuration reloaded; mode \w+ re-applied/.test(reloadText),
		transitions: mock.marks.filter((m) => m.t >= reloadAt && m.state === "deny:TRANSITIONING").length,
	};
	r.afterModeReload = { newKey: await press(tui, ALT("j")), oldKey: await press(tui, ALT("n")) };
	await typeLine(tui, "/reload");
	r.afterPiReload = { state: stateNow(), oldKey: await press(tui, ALT("n")), newKey: await press(tui, ALT("j")), newKeyAgain: await press(tui, ALT("j")) };
	writeFileSync(cfgPath, JSON.stringify(r23Config({ openSelector: null, nextMode: null })));
	await typeLine(tui, "/reload");
	r.afterReloadToNone = { state: stateNow(), staleKey: await press(tui, ALT("j")) };
	r.handlerErrors = (tui.out.match(/Shortcut handler error/g) ?? []).length;
	await stopTui(tui, ad);
	return r;
}
async function r23Project(trusted) {
	mock.reset();
	const ad = makeAgentDir(mock.url);
	const dir = join(ad.work, ".pi", "mode-manager");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "config.json"), JSON.stringify(r23Config({ openSelector: null, nextMode: "alt+n" })));
	const tui = startTui(ad, trusted ? ["--approve"] : []);
	await sleep(6000);
	const r = { boot: stateNow(), transitions: await press(tui, ALT("n")) };
	await stopTui(tui, ad);
	return r;
}

const r23 = { explicit: await r23Explicit(), trustedProject: await r23Project(true), untrustedProject: await r23Project(false) };
console.log(JSON.stringify({ r23 }, null, 2));
const r23checks = r23Checks(r23);
const r23verdict = r23Verdict(r23);
console.log(JSON.stringify({ r23checks }));
console.log(`${r23verdict} R23 shortcuts registered in session_start (key, /mode reload, Pi /reload, stale handlers, project trust)`);
// Machine-readable result for run-m1.mjs: one line, independent evidence per cell. Exit status is non-zero unless both
// cells PASS (INVALID, FAIL and missing evidence all count as failures).
const stdout = `TUI_RESULTS ${JSON.stringify({ R22: { verdict, evidence: { control, deny } }, R23: { verdict: r23verdict, evidence: { ...r23, checks: r23checks } } })}`;
console.log(stdout);
const judged = judgeTui({ stdout, status: verdict === "PASS" && r23verdict === "PASS" ? 0 : 1 });
await Promise.race([mock.close(), sleep(1000)]);
process.exit(judged.R22.verdict === "PASS" && judged.R23.verdict === "PASS" ? 0 : 1);
