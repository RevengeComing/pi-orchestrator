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
const verdict =
	control.ready && control.requests >= 1 && deny.blocked && deny.requests === 0
		? "PASS"
		: control.requests >= 1 && deny.blocked
			? "FAIL"
			: "INVALID";
console.log(`${verdict} R22 interactive TUI prompt (real mode manager)`);
await Promise.race([mock.close(), sleep(1000)]);
process.exit(0);
