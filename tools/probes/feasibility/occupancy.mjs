// F-OCC: filesystem-aware workspace occupancy (ADR-0011 §2.5 / ProcessInspector.cwdHolders) — prototype + cases.
// A process occupies a worktree if its cwd IS the worktree root or a descendant, decided by DIRECTORY IDENTITY
// (dev, ino), never by comparing path strings. Result per process: inside | outside | unknown; any unknown makes the
// whole scan unknown (ok:false ⇒ quarantine), never "empty".
//
// Algorithm (shared):
//  1. R = (dev, ino) of the worktree root.
//  2. For each in-scope process: cwd path P (as reported) and cwd identity C (macOS: lsof D/i fields; Linux:
//     stat("/proc/<pid>/cwd")). stat(P) must equal C, else unknown (renamed, deleted, other namespace, races).
//  3. Walk P, dirname(P), …, "/" by stat: any ancestor with identity R ⇒ inside. This covers every alias that preserves
//     identity on the walked path (macOS firmlinks, case/normalization spellings, Linux bind mounts of the worktree or
//     of an ancestor).
//  4. Linux only: aliases of a worktree DESCENDANT (bind mount of W/sub elsewhere) are not on the walked path; the
//     process's own /proc/<pid>/mountinfo lists them: a mount whose device equals R's device and whose fs-root lies
//     inside W's fs-root ⇒ any cwd under that mount point is inside.
//  5. If the cwd is on a filesystem type outside the identity-preserving local allowlist (FUSE, network, overlay …),
//     an alias could hide the relationship ⇒ unknown.
//  6. Otherwise outside.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readlinkSync, readdirSync, rmdirSync, statSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { check, sleep, summary, tmp, verdict } from "./lib.mjs";

const uid = process.getuid();
const env = { ...process.env, LC_ALL: "C" };
const id = (st) => `${st.dev}:${st.ino}`;
const statId = (p) => id(statSync(p, { bigint: true }));

// ---- filesystem types per platform (identity-preserving, local)
const LOCAL_TYPES = process.platform === "darwin" ? new Set(["apfs", "hfs", "devfs", "autofs"]) : new Set(["ext2", "ext3", "ext4", "btrfs", "xfs", "tmpfs", "proc", "sysfs", "devtmpfs", "devpts", "cgroup2", "autofs", "efivarfs", "securityfs", "pstore", "bpf", "tracefs", "debugfs", "configfs", "hugetlbfs", "mqueue", "fusectl", "binfmt_misc", "rpc_pipefs", "ramfs", "vfat"]);
let darwinMounts = null; // one mount-table read per scan on macOS (global table)
function mountTable(pid) {
	if (process.platform === "darwin") {
		if (darwinMounts) return darwinMounts;
		// "<src> on <mountpoint> (<type>, …)"
		return (darwinMounts = spawnSync("/sbin/mount", [], { env, encoding: "utf8" })
			.stdout.split("\n")
			.map((l) => l.match(/^.* on (.*) \(([^,)]+)/))
			.filter(Boolean)
			.map((m) => ({ mountPoint: m[1], type: m[2] })));
	}
	// /proc/<pid>/mountinfo: id parent major:minor root mountpoint opts … - fstype source superopts
	const unesc = (s) => s.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
	return readFileSync(`/proc/${pid}/mountinfo`, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => {
			const [a, b] = l.split(" - ");
			const f = a.split(" ");
			const [maj, min] = f[2].split(":").map(Number);
			return { devMajor: maj, devMinor: min, root: unesc(f[3]), mountPoint: unesc(f[4]), type: b.split(" ")[0] };
		});
}
const under = (p, base) => p === base || p.startsWith(base.endsWith("/") ? base : `${base}/`);
const mountOf = (table, p) => table.filter((m) => under(p, m.mountPoint)).sort((x, y) => y.mountPoint.length - x.mountPoint.length)[0];

// ---- per-platform process cwd source
function processCwds() {
	if (process.platform === "darwin") {
		const out = spawnSync("/usr/sbin/lsof", ["-a", "-d", "cwd", "-u", String(uid), "-n", "-P", "-F", "pDin"], { env, encoding: "utf8", maxBuffer: 64 << 20 });
		if (out.status !== 0 && out.status !== 1) return { ok: false, reason: `lsof exit ${out.status}` };
		const rows = [];
		let cur;
		for (const l of out.stdout.split("\n")) {
			const t = l[0];
			const v = l.slice(1);
			if (t === "p") rows.push((cur = { pid: +v }));
			else if (cur && t === "D") cur.dev = BigInt(parseInt(v, 16));
			else if (cur && t === "i") cur.ino = BigInt(v);
			else if (cur && t === "n") cur.path = decodeLsof(v);
		}
		return { ok: true, rows: rows.map((r) => ({ pid: r.pid, path: r.path, cwdId: r.dev !== undefined && r.ino !== undefined ? `${r.dev}:${r.ino}` : null })) };
	}
	const rows = [];
	for (const d of readdirSync("/proc")) {
		if (!/^\d+$/.test(d)) continue;
		try {
			if (statSync(`/proc/${d}`).uid !== uid) continue; // effective-uid scope
			rows.push({ pid: +d, path: readlinkSync(`/proc/${d}/cwd`), cwdId: statId(`/proc/${d}/cwd`) });
		} catch (e) {
			if (e.code === "ENOENT") continue; // exited
			rows.push({ pid: +d, path: null, cwdId: null }); // in scope but unreadable ⇒ unknown
		}
	}
	return { ok: true, rows };
}
function decodeLsof(s) {
	const bytes = [];
	for (let i = 0; i < s.length; i++) {
		if (s[i] !== "\\") { bytes.push(...Buffer.from(s[i], "utf8")); continue; }
		const n = s[i + 1];
		if (n === "x" && /^[0-9a-f]{2}$/i.test(s.slice(i + 2, i + 4))) { bytes.push(parseInt(s.slice(i + 2, i + 4), 16)); i += 3; }
		else if (n === "\\") { bytes.push(92); i += 1; }
		else return null;
	}
	return Buffer.from(bytes).toString("utf8");
}

/** inside | outside | unknown(reason) for one process. */
function classify(row, rootId, rootFs) {
	if (!row.path || !row.cwdId) return { v: "unknown", why: "cwd unreadable" };
	let st;
	try {
		st = statId(row.path);
	} catch (e) {
		return { v: "unknown", why: `cwd path ${e.code} (deleted or renamed)` };
	}
	if (st !== row.cwdId) return { v: "unknown", why: "reported cwd path no longer names the process's cwd" };
	for (let p = row.path; ; p = dirname(p)) {
		try {
			if (statId(p) === rootId) return { v: "inside", why: `ancestor ${p}` };
		} catch {
			return { v: "unknown", why: `ancestor ${p} unreadable` };
		}
		if (p === "/") break;
	}
	let table;
	try {
		table = mountTable(row.pid);
	} catch {
		return { v: "unknown", why: "mount table unreadable" };
	}
	if (process.platform === "linux" && rootFs) {
		for (const m of table) {
			if (m.devMajor === rootFs.major && m.devMinor === rootFs.minor && under(m.root, rootFs.fsRoot) && under(row.path, m.mountPoint)) {
				return { v: "inside", why: `bind-mount alias ${m.mountPoint} of ${m.root}` };
			}
		}
	}
	const mnt = mountOf(table, row.path);
	if (!mnt || !LOCAL_TYPES.has(mnt.type)) return { v: "unknown", why: `cwd on filesystem type ${mnt?.type ?? "?"} (aliasing cannot be excluded)` };
	return { v: "outside" };
}

export function cwdHolders(rootRealpath) {
	darwinMounts = null;
	let rootId;
	let rootFs = null;
	try {
		rootId = statId(rootRealpath);
		if (process.platform === "linux") {
			const st = statSync(rootRealpath);
			const major = Math.floor(st.dev / 256) & 0xfff; // glibc encoding for small numbers
			const minor = (st.dev & 0xff) | ((st.dev >> 12) & 0xfff00);
			const m = mountOf(mountTable("self"), rootRealpath);
			rootFs = { major, minor, fsRoot: join(m.root, rootRealpath.slice(m.mountPoint.length)) };
		}
	} catch (e) {
		return { ok: false, reason: `worktree root: ${e.message}` };
	}
	const src = processCwds();
	if (!src.ok) return src;
	const pids = [];
	const unknown = [];
	for (const row of src.rows) {
		const c = classify(row, rootId, rootFs);
		if (c.v === "inside") pids.push(row.pid);
		else if (c.v === "unknown") unknown.push({ pid: row.pid, why: c.why });
	}
	return unknown.length ? { ok: false, reason: "occupancy cannot be established", unknown, pids } : { ok: true, pids };
}

// ================= cases
const parent = tmp("piorch-occ-");
const W = join(parent, "Work-Tree");
mkdirSync(join(W, "sub", "deep"), { recursive: true });
mkdirSync(join(parent, "Work-Tree-other"));
mkdirSync(join(parent, "outside"));
symlinkSync(join(W, "sub"), join(parent, "link-to-sub"));
const kids = [];
const sitIn = async (dir, label) => {
	const c = spawn("/bin/sh", ["-c", `cd "$0" && exec sleep 60`, dir], { stdio: "ignore" });
	kids.push(c);
	await sleep(150);
	return { pid: c.pid, label };
};
const baseline = cwdHolders(W);
verdict("baseline", "INFO", baseline.ok ? `ok, ${baseline.pids.length} holders` : { reason: baseline.reason, unknown: baseline.unknown?.slice(0, 5) });
check("baseline-established", baseline.ok && baseline.pids.length === 0, "an untouched host: occupancy is established and empty (no spurious unknowns)");

const cases = [];
cases.push({ ...(await sitIn(W, "exact root")), expect: "inside" });
cases.push({ ...(await sitIn(join(W, "sub", "deep"), "descendant")), expect: "inside" });
cases.push({ ...(await sitIn(join(parent, "link-to-sub"), "via symlink alias of a descendant")), expect: "inside" });
cases.push({ ...(await sitIn(join(parent, "outside"), "outside")), expect: "outside" });
cases.push({ ...(await sitIn(join(parent, "Work-Tree-other"), "string-prefix sibling")), expect: "outside" });
if (process.platform === "darwin") {
	cases.push({ ...(await sitIn(`/System/Volumes/Data${join(W, "sub", "deep")}`, "firmlink spelling of a descendant")), expect: "inside" });
	cases.push({ ...(await sitIn(join(parent, "work-tree", "SUB"), "case-variant spelling")), expect: "inside" });
}
const res = cwdHolders(W);
for (const c of cases) {
	const inside = res.pids?.includes(c.pid);
	check(`case: ${c.label}`, c.expect === "inside" ? inside : !inside, `pid ${c.pid}: ${inside ? "inside" : "not inside"} (expected ${c.expect})`);
}
// regression: what a string-containment check would have concluded for the same processes
{
	const real = (await import("node:fs")).realpathSync.native(W);
	const src = processCwds();
	const missed = cases.filter((c) => c.expect === "inside").filter((c) => {
		const row = src.rows.find((r) => r.pid === c.pid);
		return row && !under(row.path, real);
	});
	verdict("string-containment-would-miss", "INFO", missed.length ? missed.map((c) => `${c.label} (reported cwd ${src.rows.find((r) => r.pid === c.pid).path})`) : "none on this host");
}
check("scan-established", res.ok, res.ok ? "all processes classified" : JSON.stringify(res.unknown?.slice(0, 5)));

// deleted cwd ⇒ unknown, never "empty"
mkdirSync(join(parent, "doomed"));
const doomed = await sitIn(join(parent, "doomed"), "deleted cwd");
rmdirSync(join(parent, "doomed"));
const del = cwdHolders(W);
check("deleted-cwd-is-unknown", !del.ok && del.unknown.some((u) => u.pid === doomed.pid), `process with a deleted cwd ⇒ ${del.ok ? "established (WRONG)" : `unknown: ${del.unknown.find((u) => u.pid === doomed.pid)?.why}`}`);

// Linux: bind-mount aliases in a private user+mount namespace (unprivileged), whole tree and a descendant
if (process.platform === "linux") {
	for (const [label, src] of [["bind alias of the worktree, cwd = descendant", W], ["bind alias of a descendant, cwd below it", join(W, "sub")]]) {
		const alias = tmp("piorch-alias-");
		const c = spawn("unshare", ["--user", "--map-root-user", "--mount", "/bin/sh", "-c", `mount --bind "$0" "$1" && cd "$1/${src === W ? "sub/deep" : "deep"}" && exec sleep 60`, src, alias], { stdio: "ignore" });
		kids.push(c);
		await sleep(500);
		const r = cwdHolders(W);
		// the process inside the namespace is the sleep (child pid of unshare after exec chain: same pid)
		check(`linux: ${label}`, r.pids?.includes(c.pid) || (!r.ok && r.unknown.some((u) => u.pid === c.pid)), r.ok ? `holders ${r.pids}` : `unknown ${JSON.stringify(r.unknown.slice(0, 3))}`);
		c.kill("SIGKILL");
	}
}

for (const k of kids) k.kill("SIGKILL");
summary("occupancy");
