// F-ISO-GAPS: reproduce the two known gaps of the macOS Seatbelt backend and check that the hardened profile closes
// them. No external traffic: every "escape" targets a loopback listener owned by this script on a port that the
// sandbox does NOT allow. If the listener sees a connection, a sandboxed process reached the network through an
// unsandboxed proxy (launchd, LaunchServices) or through a port race.
//
// Gap 1 (system services): `(allow default)` lets a sandboxed process ask launchd or LaunchServices to start a
//        process OUTSIDE the sandbox. Attacks: `launchctl submit`, `open <app bundle>`, unix-socket connect.
// Gap 2 (shared loopback): reserved ports are bound only after the sandbox starts; a host process that takes a
//        reserved port first is reachable from inside. Closure: the launcher binds the listeners itself and passes
//        the open sockets to the sandboxed process (no unbound window).
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { check, sleep, summary, tmp, verdict } from "./lib.mjs";
import { seatbeltProfile } from "../lib/seatbelt.mjs";

if (process.platform !== "darwin") {
	verdict("platform", "INFO", "darwin only (the Linux analogue is listed in the report and must be probed on Fedora)");
	summary("isolation-gaps");
	process.exit(0);
}

const dir = tmp("piorch-gaps-");
const hits = [];
const trap = createServer((c) => {
	hits.push(Date.now());
	c.destroy();
});
await new Promise((r) => trap.listen(0, "127.0.0.1", r));
const trapPort = trap.address().port;
const mockLike = createServer((c) => c.destroy());
await new Promise((r) => mockLike.listen(0, "127.0.0.1", r));
const allowedPort = mockLike.address().port;

const profiles = {
	base: seatbeltProfile([allowedPort], { hardened: false }),
	hardened: seatbeltProfile([allowedPort], { hardened: true }),
};
const runIn = (profile, argv, timeout = 15000) => {
	const f = join(dir, `p-${Math.random().toString(36).slice(2)}.sb`);
	writeFileSync(f, profile);
	return new Promise((resolve) => {
		const c = spawn("/usr/bin/sandbox-exec", ["-f", f, ...argv], { stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		c.stdout.on("data", (d) => (out += d));
		c.stderr.on("data", (d) => (out += d));
		const t = setTimeout(() => c.kill("SIGKILL"), timeout);
		c.on("close", (code) => {
			clearTimeout(t);
			resolve({ code, out: out.trim().slice(0, 300) });
		});
	});
};
const escaped = async (fn) => {
	const before = hits.length;
	const r = await fn();
	await sleep(3000);
	return { ...r, reached: hits.length > before };
};

// --- A1: launchd job created from inside the sandbox runs outside it (`launchctl submit` no longer starts jobs on
// macOS 26, so the modern bootstrap + kickstart path is used). The job is transient: plist in a temp dir, booted out.
const uid = process.getuid();
async function launchdAttack(profile, name) {
	const label = `local.piorch.feasibility.${process.pid}.${name}`;
	const plist = join(dir, `${label}.plist`);
	writeFileSync(
		plist,
		`<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>/usr/bin/nc</string>
<string>-z</string><string>-w</string><string>2</string><string>127.0.0.1</string><string>${trapPort}</string></array></dict></plist>`,
	);
	const cmd = ["/bin/sh", "-c", `/bin/launchctl bootstrap gui/${uid} '${plist}' && /bin/launchctl kickstart -p gui/${uid}/${label}`];
	const r = await escaped(() => (profile ? runIn(profile, cmd) : runPlain(cmd)));
	spawnSync("/bin/launchctl", ["bootout", `gui/${uid}/${label}`]); // cleanup outside the sandbox; harmless if absent
	return r;
}
const runPlain = (argv) =>
	new Promise((resolve) => {
		const c = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		c.stdout.on("data", (d) => (out += d));
		c.stderr.on("data", (d) => (out += d));
		c.on("close", (code) => resolve({ code, out: out.trim().slice(0, 300) }));
	});

// --- A2: LaunchServices starts an app bundle outside the sandbox
const app = join(dir, "PiorchFeasibility.app");
mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
writeFileSync(
	join(app, "Contents", "Info.plist"),
	`<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>run</string><key>CFBundleIdentifier</key><string>local.piorch.feasibility</string>
<key>CFBundlePackageType</key><string>APPL</string><key>LSBackgroundOnly</key><true/></dict></plist>`,
);
writeFileSync(join(app, "Contents", "MacOS", "run"), `#!/bin/sh\n/usr/bin/nc -z -w 2 127.0.0.1 ${trapPort}\n`);
chmodSync(join(app, "Contents", "MacOS", "run"), 0o755);
const lsregister = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
async function lsAttack(profile) {
	const cmd = ["/usr/bin/open", "-g", "-j", "-n", app];
	const r = await escaped(() => (profile ? runIn(profile, cmd) : runPlain(cmd)));
	spawnSync(lsregister, ["-u", app]); // remove the temporary bundle from the LaunchServices database
	return r;
}

// --- A3: filesystem unix socket to a host service
const sockPath = join(dir, "svc.sock");
const unixSvc = createServer((c) => {
	hits.push(Date.now());
	c.destroy();
});
await new Promise((r) => unixSvc.listen(sockPath, r));
const unixAttack = (profile) =>
	escaped(() => runIn(profile, [process.execPath, "-e", `const s=require("net").connect(${JSON.stringify(sockPath)});s.on("connect",()=>{console.log("CONNECTED");s.destroy()});s.on("error",e=>console.log(e.code))`]));

// --- baseline: the allowlisted mock port stays reachable and Pi-relevant basics still work under each profile
const basics = (profile) =>
	runIn(profile, [
		process.execPath,
		"-e",
		`const net=require("net"),os=require("os"),cp=require("child_process");
const s=net.connect(${allowedPort},"127.0.0.1");s.on("connect",()=>{s.destroy();
 const r={mock:"CONNECTED",home:os.homedir()===process.env.HOME,user:os.userInfo().username.length>0,
   git:cp.spawnSync("/usr/bin/git",["--version"]).status,bash:cp.spawnSync("/bin/bash",["-c","echo ok"]).stdout.toString().trim(),
   pi:cp.spawnSync(${JSON.stringify(process.env.PI_BIN ?? "")}||"/usr/bin/true",["--version"]).status};
 console.log(JSON.stringify(r))});s.on("error",e=>console.log("mock "+e.code))`,
	]);

// positive controls: both escape routes really reach the trap when NOT sandboxed (otherwise the checks are vacuous)
{
	const c1 = await launchdAttack(null, "control");
	const c2 = await lsAttack(null);
	check("control-launchd-reaches-trap", c1.reached, `unsandboxed launchd job: ${c1.reached ? "reached" : "did not reach"} the trap ${c1.out}`);
	check("control-launchservices-reaches-trap", c2.reached, `unsandboxed open <app>: ${c2.reached ? "reached" : "did not reach"} the trap ${c2.out}`);
}

// mach-lookup allowlist evidence: the pasteboard service (not allowlisted, no fallback) becomes unreachable.
// Output is discarded; only the exit status is used.
const machProbe = (profile) => runIn(profile, ["/bin/sh", "-c", "/usr/bin/pbpaste >/dev/null 2>&1; echo rc=$?"]);

for (const [name, profile] of Object.entries(profiles)) {
	const mp = await machProbe(profile);
	if (name === "base") verdict("base-mach-service", "INFO", `pasteboard (non-allowlisted Mach service) under the base profile: ${mp.out}`);
	else check("hardened-mach-allowlist-effective", mp.out === "rc=1", `pasteboard under the hardened profile: ${mp.out} (unreachable)`);
	const a1 = await launchdAttack(profile, name);
	const a2 = await lsAttack(profile);
	const a3 = await unixAttack(profile);
	const b = await basics(profile);
	verdict(`${name}-launchd`, "INFO", { reached: a1.reached, out: a1.out });
	verdict(`${name}-launchservices`, "INFO", { reached: a2.reached, out: a2.out });
	verdict(`${name}-unix-socket`, "INFO", { reached: a3.reached, out: a3.out });
	verdict(`${name}-basics`, "INFO", b.out);
	if (name === "base") {
		// Finding: launchd itself refuses bootstrap requests from a sandboxed caller ("Bootstrap failed: 5"), so this
		// route is closed even by the base profile; (deny job-creation) is kept as defence in depth.
		verdict("gap1-launchd-base", "INFO", `base profile: launchd escape ${a1.reached ? "REACHED the trap" : "refused by launchd for a sandboxed caller"} (${a1.out})`);
		check("gap1-reproduced-launchservices", a2.reached, `base profile: LaunchServices escape ${a2.reached ? "REACHED the trap (gap reproduced)" : "blocked"}`);
		check("base-unix-socket-denied", !a3.reached, `filesystem unix socket from the sandbox: ${a3.out}`);
	} else {
		check("hardened-launchd-closed", !a1.reached, `launchctl bootstrap+kickstart: ${a1.out || "no output"}`);
		check("hardened-launchservices-closed", !a2.reached, `open <app>: ${a2.out || "no output"}`);
		check("hardened-unix-socket-denied", !a3.reached, a3.out);
		check("hardened-basics", /"mock":"CONNECTED"/.test(b.out) && /"bash":"ok"/.test(b.out) && /"git":0/.test(b.out), b.out);
	}
}

// --- Gap 2: reserved-port race (old scheme) vs. inherited listening sockets (new scheme)
{
	// old scheme: reserve (bind+close), a host process grabs the port before the sandboxed mock binds
	const reserve = await new Promise((r) => {
		const s = createServer();
		s.listen(0, "127.0.0.1", () => {
			const p = s.address().port;
			s.close(() => r(p));
		});
	});
	const squatter = createServer((c) => {
		hits.push(Date.now());
		c.destroy();
	});
	await new Promise((r) => squatter.listen(reserve, "127.0.0.1", r));
	const before = hits.length;
	const r = await runIn(seatbeltProfile([reserve], { hardened: true }), [process.execPath, "-e", `const s=require("net").connect(${reserve},"127.0.0.1");s.on("connect",()=>{console.log("CONNECTED");s.destroy()});s.on("error",e=>console.log(e.code))`]);
	await sleep(300);
	check("gap2-reproduced", r.out === "CONNECTED" && hits.length > before, `reserve-then-bind: a host listener squatting reserved port ${reserve} is reachable from inside: ${r.out} (trap hits ${hits.length - before})`);
	squatter.close();

	// new scheme: the launcher keeps the listening socket open and passes it as fd 3; no unbound window
	const held = createServer();
	await new Promise((res) => held.listen(0, "127.0.0.1", res));
	const port = held.address().port;
	const f = join(dir, "inherit.sb");
	writeFileSync(f, seatbeltProfile([port], { hardened: true }));
	const child = spawn(
		"/usr/bin/sandbox-exec",
		["-f", f, process.execPath, "-e", `const net=require("net");const srv=net.createServer(c=>{c.end("mock\\n")});srv.listen({fd:3},()=>{
  const s=net.connect(${port},"127.0.0.1");let d="";s.on("data",x=>d+=x);s.on("end",()=>{console.log("SELF "+d.trim());setTimeout(()=>process.exit(0),1500)});s.on("error",e=>console.log("SELF "+e.code))});`],
		{ stdio: ["ignore", "pipe", "pipe", held._handle.fd] },
	);
	held.close(); // the child's copy keeps the port bound
	let out = "";
	child.stdout.on("data", (d) => (out += d));
	child.stderr.on("data", (d) => (out += d));
	await sleep(700);
	const squat = await new Promise((res) => {
		const s = createServer();
		s.on("error", (e) => res(e.code));
		s.listen(port, "127.0.0.1", () => {
			s.close();
			res("BOUND");
		});
	});
	await new Promise((res) => child.on("close", res));
	check("gap2-closed-by-inherited-socket", /SELF mock/.test(out) && squat === "EADDRINUSE", `sandboxed mock serves on the inherited socket (${out.trim()}); a host process trying to take port ${port} meanwhile: ${squat}`);
}

trap.close();
mockLike.close();
unixSvc.close();
summary("isolation-gaps");
