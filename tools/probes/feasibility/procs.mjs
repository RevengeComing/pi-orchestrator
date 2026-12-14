// F-PROC: process identity, start time, process groups, orphan discovery by --mode-instance, cwd scan, and group
// termination without /proc. darwin: lsof + pgrep (argv-array subprocesses, not setuid); linux: /proc.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readlinkSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { check, sleep, summary, tmp, verdict } from "./lib.mjs";

const uid = process.getuid();
const env = { ...process.env, LC_ALL: "C", LANG: "C" };

/** Process table: pid, ppid, pgid, uid, start (string), argv string. */
function processTable() {
	if (process.platform === "linux") {
		const out = [];
		for (const d of readdirSync("/proc")) {
			if (!/^\d+$/.test(d)) continue;
			try {
				const stat = readFileSync(`/proc/${d}/stat`, "utf8");
				const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
				const cmd = readFileSync(`/proc/${d}/cmdline`, "utf8").split("\0").filter(Boolean);
				out.push({ pid: +d, ppid: +rest[1], pgid: +rest[2], start: rest[19], argv: cmd });
			} catch {}
		}
		return out;
	}
	// No /bin/ps: it is setuid root on macOS, and Seatbelt forbids exec of setuid binaries (forbidden-exec-sugid), so
	// the integration tests could not exercise it. lsof (pid, pgid, ppid, uid, cwd) + pgrep -lf (argv text) are not
	// setuid and work inside and outside the test sandbox. No start time is available from either.
	const txt = execFileSync("/usr/sbin/lsof", ["-a", "-d", "cwd", "-u", String(uid), "-n", "-P", "-F", "pgRun"], { env, encoding: "utf8", maxBuffer: 64 << 20 });
	const byPid = new Map();
	let cur;
	for (const line of txt.split("\n")) {
		const t = line[0];
		const v = line.slice(1);
		if (t === "p") byPid.set(+v, (cur = { pid: +v }));
		else if (cur && t === "g") cur.pgid = +v;
		else if (cur && t === "R") cur.ppid = +v;
		else if (cur && t === "u") cur.uid = +v;
		else if (cur && t === "n") cur.cwd = decodeLsof(v);
	}
	// pid list from pgrep (argv text is NOT parsed from a listing: argv may contain newlines, so line parsing is
	// ambiguous; discovery uses pgrep's own regex match instead, see discover())
	// scope: processes whose EFFECTIVE uid is ours (pgrep -u), the same set lsof -u covers; setuid processes running as
	// another effective uid (e.g. Terminal's `login`) cannot be inspected and are out of scope on both platforms
	const pg = spawnSync("/usr/bin/pgrep", ["-u", String(uid), "."], { env, encoding: "utf8" });
	for (const line of pg.stdout.split("\n").filter(Boolean)) if (!byPid.has(+line)) byPid.set(+line, { pid: +line, unseenByLsof: true });
	return [...byPid.values()];
}

/** Processes of this uid whose argv matches all tokens (each a literal string), via pgrep's matcher. */
export function discover(tokens) {
	if (process.platform === "linux") {
		return processTable().filter((p) => tokens.every((t) => (p.argv ?? []).join(" ").includes(t))).map((p) => p.pid);
	}
	const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	let set;
	for (const t of tokens) {
		const r = spawnSync("/usr/bin/pgrep", ["-f", "-u", String(uid), "--", esc(t)], { env, encoding: "utf8" });
		const pids = new Set(r.stdout.split("\n").filter(Boolean).map(Number));
		set = set ? new Set([...set].filter((x) => pids.has(x))) : pids;
	}
	return [...set];
}

/** Decode lsof's -F escaping under LC_ALL=C: \\xNN bytes, \\b \\f \\n \\r \\t, \\^X, \\\\. Unknown ⇒ null. */
export function decodeLsof(s) {
	const bytes = [];
	for (let i = 0; i < s.length; i++) {
		const ch = s[i];
		if (ch !== "\\") { bytes.push(...Buffer.from(ch, "utf8")); continue; }
		const n = s[i + 1];
		if (n === "x" && /^[0-9a-f]{2}$/i.test(s.slice(i + 2, i + 4))) { bytes.push(parseInt(s.slice(i + 2, i + 4), 16)); i += 3; }
		else if (n === "^" && i + 2 < s.length) { bytes.push(s.charCodeAt(i + 2) & 0x1f); i += 2; }
		else if (n in { b: 8, f: 12, n: 10, r: 13, t: 9 }) { bytes.push({ b: 8, f: 12, n: 10, r: 13, t: 9 }[n]); i += 1; }
		else if (n === "\\") { bytes.push(92); i += 1; }
		else return null;
	}
	const buf = Buffer.from(bytes);
	const txt = buf.toString("utf8");
	return Buffer.from(txt, "utf8").equals(buf) ? txt : null;
}

/** Exact argv for one pid (darwin: KERN_PROCARGS2 via ps is space-joined, so also test `ps -o args` vs sysctl). */
function cwdScan(root) {
	if (process.platform === "linux") {
		const hits = [];
		for (const d of readdirSync("/proc")) {
			if (!/^\d+$/.test(d)) continue;
			try {
				const c = readlinkSync(`/proc/${d}/cwd`);
				if (c === root || c.startsWith(root + "/")) hits.push(+d);
			} catch {}
		}
		return { hits, errors: 0 };
	}
	// lsof: -a AND, -d cwd only, -u uid, -F pn machine-readable. Exit 1 when nothing matches.
	let txt = "";
	try {
		txt = execFileSync("/usr/sbin/lsof", ["-a", "-d", "cwd", "-u", String(uid), "-n", "-P", "-w", "-F", "pn"], { env, encoding: "utf8", maxBuffer: 64 << 20 });
	} catch (e) {
		txt = e.stdout ?? "";
		if (e.status !== 1) throw e;
	}
	const hits = [];
	let pid = 0;
	for (const line of txt.split("\n")) {
		if (line[0] === "p") pid = +line.slice(1);
		else if (line[0] === "n") {
			const c = decodeLsof(line.slice(1));
			if (c === null) { hits.push(pid); continue; } // undecodable ⇒ count as inside (fail closed)
			if (c === root || c.startsWith(root + "/")) hits.push(pid);
		}
	}
	return { hits, raw: txt.length };
}

const work = tmp("piorch-proc-");
const wt = join(work, "Worktree Ü"); // space + non-ASCII
mkdirSync(wt);
const wtReal = realpathSync.native(wt);
const nonce = "AbCdEfGhIjKlMnOpQrStUv"; // 22 chars base64url, like an instanceId

// Fake worker: own process group (detached ⇒ setsid), cwd in the worktree, argv like a real worker,
// spawns an ordinary child (same group) and a detached grandchild (new session, escapes the group).
const WORKER = `
const {spawn}=require("child_process");
const a=spawn("/bin/sleep",["60"],{stdio:"ignore"});
const b=spawn("/bin/sleep",["61"],{stdio:"ignore",detached:true});b.unref();
console.log("READY "+JSON.stringify({child:a.pid,escaped:b.pid}));setInterval(()=>{},1e6);`;
const worker = spawn(process.execPath, ["-e", WORKER, "--", "--mode", "rpc", "--mode-instance", nonce, "--session-id", "x y"], {
	cwd: wt,
	detached: true,
	stdio: ["pipe", "pipe", "inherit"],
});
const kids = await new Promise((r) => worker.stdout.on("data", (d) => /READY (.*)/.test(String(d)) && r(JSON.parse(String(d).match(/READY (.*)/)[1]))));

let t0 = performance.now();
const table = processTable();
verdict("ps-table-cost", "INFO", `${table.length} processes of uid ${uid} in ${(performance.now() - t0).toFixed(1)} ms`);

const me = table.find((p) => p.pid === worker.pid);
check("identity-pgid-is-pid", me && me.pgid === worker.pid, `worker pid ${worker.pid} pgid ${me?.pgid} (detached ⇒ own group)`);
verdict("start-time", "INFO", process.platform === "darwin" ? "not available without /bin/ps (setuid); identity does not rely on it" : `start = ${me?.start} (clock ticks since boot, /proc stat field 22)`);
// Completeness rule (ADR-0011 §2.4): pids listed by pgrep but absent from the lsof scan are re-checked once; a pid
// that is still alive and still has no cwd entry is a persistent gap ⇒ "cannot establish" ⇒ quarantine.
const unseen = table.filter((p) => p.unseenByLsof).map((p) => p.pid);
const persistent = unseen.filter((pid) => {
	try {
		process.kill(pid, 0);
	} catch {
		return false; // exited meanwhile (pgrep/lsof themselves, short-lived processes)
	}
	const r = spawnSync("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "cwd", "-n", "-P", "-F", "pn"], { env, encoding: "utf8" });
	return !/^n/m.test(r.stdout ?? "");
});
check("lsof-coverage", persistent.length === 0, `${unseen.length} pid(s) missing from the first lsof scan (${unseen}); after re-check, persistent gaps: ${persistent.length ? persistent : "none"}`);
const found = discover(["--mode rpc", `--mode-instance ${nonce}`]);
check("discover-by-instance", found.length === 1 && found[0] === worker.pid, `pgrep matcher for '--mode rpc' ∩ '--mode-instance <id>': ${found}`);
const decoy = spawn("/bin/sh", ["-c", `: grep --mode rpc --mode-instance ${nonce}; sleep 5`], { stdio: "ignore" }); // both tokens, not a group leader
await sleep(200);
const withDecoy = discover(["--mode rpc", `--mode-instance ${nonce}`]);
const tableNow = processTable();
const strict = withDecoy.filter((pid) => tableNow.find((p) => p.pid === pid)?.pgid === pid);
check("decoy-rejected", strict.length === 1 && strict[0] === worker.pid, `a decoy whose argv contains both tokens but which is not a group leader is rejected: candidates ${withDecoy} ⇒ after pgid==pid ${strict}`);
decoy.kill();
const group = table.filter((p) => p.pgid === worker.pid).map((p) => p.pid);
check("group-members", group.includes(kids.child) && !group.includes(kids.escaped), `group ${worker.pid}: ${group} (escaped setsid child ${kids.escaped} not a member)`);

t0 = performance.now();
const scan = cwdScan(wtReal);
const scanMs = performance.now() - t0;
check("cwd-scan-finds-worker", scan.hits.includes(worker.pid), `cwd scan of ${JSON.stringify(wtReal)}: ${scan.hits} in ${scanMs.toFixed(0)} ms`);
check("cwd-scan-finds-children", scan.hits.includes(kids.child) && scan.hits.includes(kids.escaped), "children (incl. escaped) inherit the cwd and are found");

// Group termination (POSIX kill(-pgid))
process.kill(-worker.pid, "SIGTERM");
await sleep(300);
const after = processTable();
check("group-kill", !after.some((p) => p.pgid === worker.pid), `group ${worker.pid} empty after kill(-pgid, SIGTERM)`);
const escapedAlive = after.some((p) => p.pid === kids.escaped);
check("escaped-child-survives", escapedAlive, "setsid descendant survives group kill (ADR-0004 W5) and is still found by the cwd scan");
const scan2 = cwdScan(wtReal);
check("residue-detected", scan2.hits.includes(kids.escaped), `residue in worktree: ${scan2.hits}`);
process.kill(kids.escaped, "SIGKILL");
await sleep(200);
check("residue-cleared", !cwdScan(wtReal).hits.length, "after the residue exits the scan is empty");

// Path canonicalization used by cwd comparison
verdict("tmp-canonical", "INFO", `${tmp("x-").startsWith("/private/") ? "os.tmpdir() realpath is under /private (non-canonical /var symlink)" : "tmpdir canonical"}`);

summary("procs");
