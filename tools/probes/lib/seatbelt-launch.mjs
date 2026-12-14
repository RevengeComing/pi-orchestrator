// macOS probe launcher (test infrastructure only). Usage: node seatbelt-launch.mjs <script> [args…]
// 1. Binds the mock listening sockets itself (loopback, ephemeral ports) and keeps them bound: there is no window in
//    which a host process could take an allowlisted port (gap 2).
// 2. Writes the hardened Seatbelt profile (lib/seatbelt.mjs): outbound TCP only to those ports; LaunchServices,
//    launchd job creation and Apple Events denied; mach-lookup restricted to an allowlist.
// 3. Preflight inside the profile. Every check must hold, otherwise exit 2 and the suite does not run:
//    TEST-NET-1 and a non-allowlisted loopback listener are refused with EPERM, an allowlisted port is reachable,
//    a unix socket connect is refused, and LaunchServices / launchd cannot start a process outside the sandbox.
// 4. Runs `sandbox-exec -f profile node <script>` with the listening sockets as fds 3…; the mock adopts them
//    (PROBE_MOCK_FDS). The launcher closes its own copies at once; the child's copies keep the ports bound.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MACH_ALLOWLIST, seatbeltProfile } from "./seatbelt.mjs";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const N_MOCKS = 4;
const fatal = (msg) => {
	console.error(`FATAL: ${msg} Probes refuse to run without enforced network isolation.`);
	process.exit(2);
};
const listen = (path) =>
	new Promise((resolve, reject) => {
		const s = createServer((c) => c.destroy());
		s.once("error", reject);
		if (path) s.listen(path, () => resolve(s));
		else s.listen(0, "127.0.0.1", () => resolve(s));
	});

const [script, ...args] = process.argv.slice(2);
const dir = mkdtempSync(join(tmpdir(), "pi-probe-sb-"));
const held = [];
for (let i = 0; i < N_MOCKS; i++) held.push(await listen());
const ports = held.map((s) => s.address().port);
const profile = join(dir, "probe.sb");
const profileText = seatbeltProfile(ports, { hardened: true, machAllowlist: MACH_ALLOWLIST });
writeFileSync(profile, profileText);
// recorded in every result file; the port lines differ per run, so the hash covers the profile without them
const profileSha256 = createHash("sha256").update(profileText.split("\n").filter((l) => !l.includes("network-outbound (remote ip")).join("\n")).digest("hex");

// ---- preflight (no traffic leaves the host: TEST-NET is refused by the kernel before any packet is sent)
const outsider = await listen(); // a host loopback service that the sandbox must not reach
const unixSvc = await listen(join(dir, "svc.sock"));
const app = join(dir, "Noop.app");
mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
writeFileSync(
	join(app, "Contents", "Info.plist"),
	'<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>run</string>' +
		"<key>CFBundleIdentifier</key><string>local.piorch.probe.noop</string><key>CFBundlePackageType</key><string>APPL</string>" +
		"<key>LSBackgroundOnly</key><true/></dict></plist>",
);
writeFileSync(join(app, "Contents", "MacOS", "run"), "#!/bin/sh\nexit 0\n");
chmodSync(join(app, "Contents", "MacOS", "run"), 0o755);
const label = `local.piorch.probe.preflight.${process.pid}`;
const plist = join(dir, `${label}.plist`);
writeFileSync(
	plist,
	`<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>${label}</string>` +
		"<key>ProgramArguments</key><array><string>/usr/bin/true</string></array></dict></plist>",
);
const PREFLIGHT = `
const net=require("net"),cp=require("child_process");
const t=(o)=>new Promise(r=>{const s=net.connect(o);s.on("connect",()=>{s.destroy();r("CONNECTED")});s.on("error",e=>r(e.code));setTimeout(()=>{s.destroy();r("TIMEOUT")},3000)});
(async()=>{const o={
 testNet:await t({host:"192.0.2.1",port:443}),
 loopbackOther:await t({host:"127.0.0.1",port:${outsider.address().port}}),
 loopbackAllowed:await t({host:"127.0.0.1",port:${ports[0]}}),
 unixSocket:await t({path:${JSON.stringify(join(dir, "svc.sock"))}}),
 lsopen:cp.spawnSync("/usr/bin/open",["-g","-j","-n",${JSON.stringify(app)}]).status,
 launchd:cp.spawnSync("/bin/launchctl",["bootstrap","gui/${process.getuid()}",${JSON.stringify(plist)}]).status};
 console.log("PREFLIGHT "+JSON.stringify(o))})();`;
// the preflight runs without the egress logger so its deliberate attempts do not appear in the suite's netlog
const { NODE_OPTIONS: _n, PROBE_NETLOG: _l, ...preflightEnv } = process.env;
const pf = spawnSync(SANDBOX_EXEC, ["-f", profile, process.execPath, "-e", PREFLIGHT], { encoding: "utf8", timeout: 30000, env: preflightEnv });
spawnSync("/bin/launchctl", ["bootout", `gui/${process.getuid()}/${label}`]); // only acts if the denial failed
spawnSync("/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister", ["-u", app]);
outsider.close();
unixSvc.close();
if (pf.error) fatal(`sandbox-exec could not run (${pf.error.message}).`);
const m = pf.stdout.match(/PREFLIGHT (.*)/);
if (!m) fatal(`Seatbelt preflight produced no result (${(pf.stderr || pf.stdout).trim().slice(0, 300)}).`);
const r = JSON.parse(m[1]);
const ok = r.testNet === "EPERM" && r.loopbackOther === "EPERM" && r.loopbackAllowed === "CONNECTED" && r.unixSocket === "EPERM" && r.lsopen !== 0 && r.launchd !== 0;
if (!ok) fatal(`Seatbelt preflight failed: ${m[1]}.`);
rmSync(app, { recursive: true, force: true });

// ---- run the suite under the profile with the held sockets as fds 3…
const fds = held.map((s) => s._handle.fd);
const child = spawn(SANDBOX_EXEC, ["-f", profile, process.execPath, script, ...args], {
	stdio: ["inherit", "inherit", "inherit", ...fds],
	env: {
		...process.env,
		PROBE_SANDBOX_PREFLIGHT: m[1],
		PROBE_MOCK_FDS: fds.map((_, i) => 3 + i).join(","),
		PROBE_MOCK_PORTS: ports.join(","),
		PROBE_SEATBELT_PROFILE: `hardened+mach-allowlist sha256:${profileSha256}`,
	},
});
for (const s of held) s.close(); // the child's copies keep the ports bound
const forward = (sig) => () => child.kill(sig);
process.on("SIGINT", forward("SIGINT"));
process.on("SIGTERM", forward("SIGTERM"));
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
