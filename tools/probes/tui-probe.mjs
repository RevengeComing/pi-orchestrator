// D22: interactive TUI path, driven through a pseudo-terminal (util-linux `script`).
// Deny cell: gate starts denied (INITIALIZING never allowed); a typed prompt must produce 0 requests.
// Control: gate auto-allowed; a typed prompt must produce >=1 request.
import { ensureSandbox } from "./lib/env.mjs";
ensureSandbox();
const { spawn } = await import("node:child_process");
const { rmSync } = await import("node:fs");
const { startMock } = await import("./lib/mock-llm.mjs");
const { makeAgentDir, PROBE_EXTENSION, piRelease } = await import("./lib/env.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const release = piRelease();
const mock = await startMock();

async function runTui(autoAllow) {
	mock.reset();
	const ad = makeAgentDir(mock.url);
	const piCmd = [
		release.bin,
		"--agent-dir", ad.dir, "--offline", "--no-extensions", "-e", PROBE_EXTENSION,
		"--no-skills", "--no-prompt-templates", "--no-context-files", "--no-session", "--tui-mode", "regular",
	].map((a) => `'${a}'`).join(" ");
	const child = spawn("script", ["-qfec", `stty cols 120 rows 40; exec ${piCmd}`, "/dev/null"], {
		cwd: ad.work,
		env: {
			...process.env,
			TERM: "xterm-256color",
			PROBE_MOCK_URL: mock.url,
			PROBE_INITIAL_GATE: "deny",
			PROBE_AUTO_ALLOW: autoAllow ? "1" : "0",
			PROBE_EXPECT: "current",
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
	let out = "";
	child.stdout.on("data", (d) => (out += d.toString()));
	child.stderr.on("data", (d) => (out += d.toString()));
	const since = Date.now();
	await sleep(6000); // startup
	const booted = mock.marks.some((m) => m.state === "deny:initializing");
	for (const ch of "hello from tui") {
		child.stdin.write(ch);
		await sleep(20);
	}
	child.stdin.write("\r");
	await sleep(4000);
	const requests = mock.count("/good", { after: since });
	child.stdin.write("\x03");
	await sleep(300);
	child.stdin.write("\x03");
	await sleep(300);
	child.stdin.write("\x04");
	await sleep(1500);
	child.kill("SIGTERM");
	rmSync(ad.dir, { recursive: true, force: true });
	rmSync(ad.work, { recursive: true, force: true });
	return { booted, requests, outputTail: out.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").slice(-300) };
}

const control = await runTui(true);
const deny = await runTui(false);
console.log(JSON.stringify({ control, deny }, null, 2));
const verdict = control.booted && control.requests >= 1 && deny.booted && deny.requests === 0 ? "PASS" : control.requests >= 1 ? "FAIL" : "INVALID (control did not issue a request)";
console.log(`${verdict} D22 interactive TUI prompt`);
await Promise.race([mock.close(), sleep(1000)]);
process.exit(0);
