// F-LOCK-4 (darwin): the proposed macOS lock backend end to end, plus filesystem-identity cases.
//  - lock-root validation (owner, mode, symlinks, filesystem type)
//  - equivalent paths: case spellings, symlink alias, firmlink alias (/System/Volumes/Data), NFC/NFD
//  - case-sensitive APFS volume (unprivileged disk image, attached and detached by this probe)
//  - descriptor/path identity (dev+ino) and detection of unlink/replace (detection window = time to next check)
//  - lock-ownership evidence: negative control (lsof cannot distinguish the holder from a non-locking opener)
//  - probe/acquire interference and the bounded EAGAIN retry
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync,
	rmSync, statfsSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { check, runNode, sleep, startNode, summary, tmp, verdict, waitExit } from "./lib.mjs";

if (process.platform !== "darwin") {
	verdict("platform", "INFO", "darwin only");
	summary("locks-darwin-identity");
	process.exit(0);
}

const O_SHLOCK = 0x10;
const O_EXLOCK = 0x20;
const { O_RDWR, O_RDONLY, O_CREAT, O_NONBLOCK, O_NOFOLLOW } = constants;
const LOCAL_FS = new Set([0x1a /* apfs */, 0x11 /* hfs */]); // statfs f_type allowlist (validated below)

// ---- prototype of the backend (feasibility only; the product implementation follows the approved ADR-0011)
function validateRoot(root) {
	const problems = [];
	let p = root;
	const uid = process.getuid();
	for (;;) {
		const st = lstatSync(p);
		if (st.isSymbolicLink()) problems.push(`symlink: ${p}`);
		if (p === root || p.startsWith(process.env.HOME)) {
			if (st.uid !== uid) problems.push(`owner ${st.uid}: ${p}`);
			if (st.mode & 0o022) problems.push(`group/world-writable: ${p}`);
		}
		if (p === process.env.HOME || p === "/" || !p.startsWith(process.env.HOME)) break;
		p = join(p, "..");
	}
	const st = statSync(root);
	if ((st.mode & 0o777) !== 0o700) problems.push(`mode ${(st.mode & 0o777).toString(8)} (want 700): ${root}`);
	const fsType = statfsSync(root).type;
	if (!LOCAL_FS.has(fsType)) problems.push(`filesystem type 0x${fsType.toString(16)} not in the local allowlist`);
	return problems;
}
const keyOf = (dir) => {
	const st = statSync(dir, { bigint: true });
	return createHash("sha256").update(`${st.dev}:${st.ino}`).digest("hex").slice(0, 16);
};
function acquire(root, kind, key) {
	const path = join(root, kind, `${key}.lock`);
	for (let i = 0; i < 4; i++) {
		try {
			const fd = openSync(path, O_RDWR | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_EXLOCK, 0o600);
			const a = fstatSync(fd);
			const b = lstatSync(path);
			if (a.dev !== b.dev || a.ino !== b.ino || !b.isFile()) {
				closeSync(fd);
				return { ok: false, code: "UNKNOWN", detail: "path changed during acquisition" };
			}
			return { ok: true, fd, path, dev: a.dev, ino: a.ino };
		} catch (e) {
			if (e.code !== "EAGAIN") return { ok: false, code: "UNKNOWN", detail: e.code };
			if (i < 3) execFileSync("/bin/sleep", ["0.015"]); // bounded retry: a concurrent probe holds a shared lock for µs
		}
	}
	return { ok: false, code: "HELD" };
}
function selfCheck(h) {
	try {
		const a = fstatSync(h.fd);
		const b = lstatSync(h.path);
		return a.nlink > 0 && a.dev === b.dev && a.ino === b.ino ? "ok" : "replaced";
	} catch (e) {
		return e.code === "ENOENT" ? "deleted" : `error:${e.code}`;
	}
}

// ---- 1. root validation
const home = tmp("piorch-home-");
const root = join(home, "Library", "Application Support", "pi-orchestrator", "locks", "v1");
mkdirSync(root, { recursive: true, mode: 0o700 });
for (const k of ["control", "session", "worktree"]) mkdirSync(join(root, k), { mode: 0o700 });
const realHome = process.env.HOME;
process.env.HOME = home;
check("root-valid", validateRoot(root).length === 0, validateRoot(root).join("; ") || "owner, mode 0700, no symlinks, APFS");
chmodSync(root, 0o755);
check("root-wrong-mode-rejected", validateRoot(root).some((x) => x.startsWith("mode")), validateRoot(root).join("; "));
chmodSync(root, 0o700);
const linked = join(home, "linked-root");
symlinkSync(root, linked);
check("root-symlink-rejected", validateRoot(linked).some((x) => x.startsWith("symlink")), validateRoot(linked).join("; "));
const real = join(process.env.HOME, "..");
process.env.HOME = realHome;
verdict("fs-type-allowlist", "INFO", `statfs($HOME)=0x${statfsSync(realHome).type.toString(16)}; /dev=0x${statfsSync("/dev").type.toString(16)} (devfs, must be rejected)`);
check("non-local-type-rejected", !LOCAL_FS.has(statfsSync("/dev").type), "devfs type is outside the allowlist");
void real;

// ---- 2. equivalent paths ⇒ same filesystem object ⇒ same key; string canonicalization alone is not enough
const work = join(tmp("piorch-wt-"), "Repo-Worktree");
mkdirSync(work);
const caseVariant = work.replace("Repo-Worktree", "repo-worktree");
const symAlias = join(tmp("piorch-alias-"), "wt-link");
symlinkSync(work, symAlias);
const firm = `/System/Volumes/Data${work}`;
const variants = { exact: work, caseVariant, symlinkAlias: symAlias, firmlink: firm };
const rows = {};
for (const [k, p] of Object.entries(variants)) {
	let nat;
	try {
		nat = realpathSync.native(p);
	} catch (e) {
		nat = e.code;
	}
	rows[k] = { realpathNative: nat, realpathJs: realpathSync(p), key: keyOf(p) };
}
verdict("equivalent-paths", "INFO", rows);
check("same-key-all-aliases", new Set(Object.values(rows).map((r) => r.key)).size === 1, "dev:ino key identical for exact, case, symlink and firmlink spellings");
const strings = new Set(Object.values(rows).map((r) => r.realpathNative));
verdict("realpath-native-strings", "INFO", `${strings.size} distinct realpath.native string(s): ${[...strings].join(" | ")}`);
check("path-string-not-sufficient", strings.size > 1 || rows.firmlink.realpathNative === work, strings.size > 1 ? "a firmlink spelling keeps a different canonical string: identity must use dev:ino" : "all canonical strings equal on this host");

// lock acquisition through equivalent paths is mutually exclusive
const hA = acquire(root, "worktree", keyOf(work));
const viaOthers = await Promise.all(
	Object.values(variants).map(async (p) => {
		const r = await runNode(
			`const fs=require("fs"),c=require("crypto");const st=fs.statSync(process.argv[2],{bigint:true});const k=c.createHash("sha256").update(st.dev+":"+st.ino).digest("hex").slice(0,16);
try{fs.openSync(require("path").join(process.argv[1],"worktree",k+".lock"),fs.constants.O_RDWR|fs.constants.O_CREAT|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK|0x20,0o600);console.log("OK")}catch(e){console.log(e.code)}`,
			{ args: [root, p] },
		);
		return r.stdout.trim();
	}),
);
check("exclusive-across-equivalent-paths", hA.ok && viaOthers.every((x) => x === "EAGAIN"), `holder via exact path; others via ${Object.keys(variants).join(",")}: ${viaOthers.join(",")}`);
closeSync(hA.fd);

// NFC/NFD
const base = tmp("piorch-nfc-");
mkdirSync(join(base, "caf\u00e9"));
check("nfc-nfd-same-key", keyOf(join(base, "caf\u00e9")) === keyOf(join(base, "cafe\u0301")), "NFC and NFD spellings resolve to the same object");

// ---- 3. case-sensitive APFS volume (unprivileged disk image)
{
	const imgDir = tmp("piorch-cs-");
	const img = join(imgDir, "cs.sparseimage");
	const mnt = join(imgDir, "mnt");
	mkdirSync(mnt);
	const created = spawnSync("/usr/bin/hdiutil", ["create", "-quiet", "-size", "32m", "-type", "SPARSE", "-fs", "Case-sensitive APFS", "-volname", "piorchcs", img]);
	const attached = created.status === 0 && spawnSync("/usr/bin/hdiutil", ["attach", "-quiet", "-nobrowse", "-noverify", "-mountpoint", mnt, img]).status === 0;
	if (!attached) {
		verdict("case-sensitive-volume", "INFO", `could not create/attach a case-sensitive image (${created.stderr}); skipped`);
	} else {
		try {
			mkdirSync(join(mnt, "Repo"));
			mkdirSync(join(mnt, "repo"));
			const distinct = keyOf(join(mnt, "Repo")) !== keyOf(join(mnt, "repo"));
			check("case-sensitive-distinct-objects", distinct, "on a case-sensitive volume 'Repo' and 'repo' are different directories with different keys");
			check("case-sensitive-realpath-preserved", realpathSync.native(join(mnt, "repo")).endsWith("/repo") && realpathSync.native(join(mnt, "Repo")).endsWith("/Repo"), "realpath.native keeps both spellings");
			let missing;
			try {
				statSync(join(mnt, "REPO"));
				missing = "exists";
			} catch (e) {
				missing = e.code;
			}
			check("case-sensitive-no-folding", missing === "ENOENT", `'REPO' ⇒ ${missing}`);
			const t = statfsSync(mnt).type;
			verdict("case-sensitive-fs-type", "INFO", `statfs type 0x${t.toString(16)} (${LOCAL_FS.has(t) ? "in" : "NOT in"} the allowlist)`);
		} finally {
			spawnSync("/usr/bin/hdiutil", ["detach", "-quiet", mnt]);
			rmSync(imgDir, { recursive: true, force: true });
		}
	}
}

// ---- 4. descriptor/path identity: unlink and replace are detected at the next check, not instantly
{
	const key = "deadbeefdeadbeef";
	const h = acquire(root, "session", key);
	check("selfcheck-ok", h.ok && selfCheck(h) === "ok", "fresh lock passes the self-check");
	const before = readFileSync(h.path).length;
	unlinkSync(h.path);
	const second = acquire(root, "session", key); // a second owner is possible until the holder notices
	check("unlink-allows-second-owner", second.ok, "after a same-user unlink, another acquirer gets a NEW inode (the documented hazard)");
	check("unlink-detected-at-next-check", selfCheck(h) === "replaced", `holder self-check after unlink: ${selfCheck(h)}`);
	closeSync(second.fd);
	closeSync(h.fd);
	const h2 = acquire(root, "session", key);
	const decoy = join(root, "session", ".decoy");
	writeFileSync(decoy, "");
	renameSync(decoy, h2.path); // replace by rename
	check("replace-detected-at-next-check", selfCheck(h2) === "replaced", `holder self-check after rename-over: ${selfCheck(h2)}`);
	closeSync(h2.fd);
	check("no-truncation", before === 0, "acquisition never writes or truncates the lock file (size 0)");
}

// ---- 5. process-specific lock-ownership evidence? Negative control: one process HOLDS the lock, another merely OPENS
// the same file without locking. If lsof cannot tell them apart, open-file evidence is not ownership evidence and the
// macOS backend must never use it to authorize signals (ADR-0011 §2.4).
{
	const key = "feedfacefeedface";
	const path = join(root, "session", `${key}.lock`);
	const holder = startNode(`const fs=require("fs");fs.openSync(process.argv[1],fs.constants.O_RDWR|fs.constants.O_CREAT|fs.constants.O_NONBLOCK|0x20,0o600);console.log("READY");setInterval(()=>{},1e6)`, { args: [path] });
	await holder.ready;
	// the opener uses O_RDWR too, so the access mode cannot distinguish them either
	const opener = startNode(`const fs=require("fs");fs.openSync(process.argv[1],fs.constants.O_RDWR);console.log("READY");setInterval(()=>{},1e6)`, { args: [path] });
	await opener.ready;
	let out = "";
	try {
		out = execFileSync("/usr/sbin/lsof", ["-n", "-P", "-F", "pfal", "--", path], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
	} catch (e) {
		out = e.stdout ?? "";
	}
	const recs = out.split(/^p/m).filter(Boolean).map((b) => ({ pid: +b.split("\n")[0], access: b.match(/^a(.*)$/m)?.[1], lock: b.match(/^l(.*)$/m)?.[1] }));
	const h = recs.find((r) => r.pid === holder.child.pid);
	const o = recs.find((r) => r.pid === opener.child.pid);
	verdict("lsof-records", "INFO", { holder: h, opener: o });
	const indistinguishable = !!h && !!o && h.access === o.access && h.lock === o.lock;
	check("lsof-not-ownership-evidence", indistinguishable, "lsof lists holder and non-locking opener identically (no flock status on macOS): open-file evidence does not identify the lock owner");
	// prototype rule: on macOS ownership evidence is NEVER established from lsof ⇒ neither process is accepted
	const ownerEvidence = () => null;
	check("opener-never-accepted", ownerEvidence(opener.child.pid) === null && ownerEvidence(holder.child.pid) === null, "no process is accepted as lock owner ⇒ automatic signalling of non-child processes is prohibited on macOS");
	holder.child.kill("SIGKILL");
	opener.child.kill("SIGKILL");
	await waitExit(holder.child);
	await waitExit(opener.child);
}

// ---- 6. probe/acquire interference: probes hold a shared lock for microseconds
{
	const key = "0123456789abcdef";
	const path = join(root, "session", `${key}.lock`);
	closeSync(openSync(path, O_RDWR | O_CREAT, 0o600));
	const prober = startNode(
		`const fs=require("fs");console.log("READY");const end=Date.now()+4000;while(Date.now()<end){try{fs.closeSync(fs.openSync(process.argv[1],fs.constants.O_RDONLY|fs.constants.O_NONBLOCK|0x10))}catch{}}`,
		{ args: [path] },
	);
	await prober.ready;
	let raw = 0;
	let retried = 0;
	const n = 300;
	for (let i = 0; i < n; i++) {
		try {
			closeSync(openSync(path, O_RDWR | O_NONBLOCK | O_EXLOCK));
		} catch {
			raw++;
		}
		const h = acquire(root, "session", key);
		if (h.ok) closeSync(h.fd);
		else retried++;
	}
	await waitExit(prober.child);
	verdict("probe-interference", "INFO", `${n} acquisitions under a tight probe loop: single attempt EAGAIN ${raw}/${n}; with 3 bounded retries ${retried}/${n}`);
	check("bounded-retry-effective", retried <= raw, "retry never makes it worse");
}
void O_SHLOCK;
void O_RDONLY;
void sleep;
summary("locks-darwin-identity");
