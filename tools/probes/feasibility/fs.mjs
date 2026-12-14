// F-FS: persistence and filesystem behaviour used by ADR-0005 §5 and the canonical-path rules.
import { spawnSync } from "node:child_process";
import {
	closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync,
	statfsSync, statSync, symlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { join } from "node:path";
import { check, summary, tmp, verdict } from "./lib.mjs";

const dir = tmp("piorch-fs-");

// 1. Atomic + durable snapshot sequence (§5.2): O_EXCL temp, write, fsync, rename, fsync(dir)
{
	const target = join(dir, "registry.json");
	writeFileSync(target, "old");
	const t = join(dir, `.registry.json.tmp-${process.pid}`);
	const fd = openSync(t, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
	writeSync(fd, "new");
	fsyncSync(fd);
	closeSync(fd);
	renameSync(t, target);
	let dirFsync;
	try {
		const dfd = openSync(dir, constants.O_RDONLY);
		fsyncSync(dfd);
		closeSync(dfd);
		dirFsync = "OK";
	} catch (e) {
		dirFsync = e.code;
	}
	check("snapshot-sequence", readFileSync(target, "utf8") === "new" && dirFsync === "OK", `rename over existing ok; directory fsync ⇒ ${dirFsync}`);
	let excl;
	try {
		openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
		excl = "OK";
	} catch (e) {
		excl = e.code;
	}
	check("o-excl", excl === "EEXIST", `O_EXCL on existing ⇒ ${excl}`);
}

// 2. fsync cost (darwin: libuv uses fcntl(F_FULLFSYNC) → F_BARRIERFSYNC → fsync; slow ⇒ real cache flush)
{
	const p = join(dir, "j.jsonl");
	const fd = openSync(p, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT, 0o600);
	const n = 50;
	const t0 = performance.now();
	for (let i = 0; i < n; i++) {
		writeSync(fd, `{"seq":${i}}\n`);
		fsyncSync(fd);
	}
	const ms = (performance.now() - t0) / n;
	closeSync(fd);
	verdict("fsync-cost", "INFO", `${ms.toFixed(2)} ms per append+fsync (${process.platform === "darwin" ? (ms > 1 ? "consistent with F_FULLFSYNC" : "suspiciously fast: plain fsync?") : "fsync"})`);
}

// 3. Permissions: mode on create is honoured under the user's umask
{
	const p = join(dir, "perm");
	closeSync(openSync(p, "w", 0o600));
	mkdirSync(join(dir, "d"), { mode: 0o700 });
	const fm = statSync(p).mode & 0o777;
	const dm = statSync(join(dir, "d")).mode & 0o777;
	check("permissions", fm === 0o600 && dm === 0o700, `file ${fm.toString(8)}, dir ${dm.toString(8)} (umask ${process.umask().toString(8)})`);
}

// 4. Case sensitivity and case-canonical realpath (lock names hash realpath(worktree))
{
	const base = join(dir, "CaseTest");
	mkdirSync(base);
	let insensitive = false;
	try {
		statSync(join(dir, "casetest"));
		insensitive = true;
	} catch {}
	verdict("case-sensitivity", "INFO", insensitive ? "case-INSENSITIVE (APFS default)" : "case-sensitive");
	if (insensitive) {
		const js = realpathSync(join(dir, "casetest"));
		const nat = realpathSync.native(join(dir, "casetest"));
		verdict("realpath-js-case", "INFO", `fs.realpathSync("…/casetest") ⇒ …/${js.split("/").pop()}`);
		check("realpath-native-canonical-case", nat === base, `fs.realpathSync.native("…/casetest") ⇒ …/${nat.split("/").pop()} (must equal on-disk name)`);
	}
}

// 5. Unicode normalization: NFC vs NFD spellings of one name
{
	const nfc = "caf\u00e9";
	const nfd = "cafe\u0301";
	mkdirSync(join(dir, nfc));
	let same = false;
	try {
		same = statSync(join(dir, nfd)).ino === statSync(join(dir, nfc)).ino;
	} catch {}
	verdict("normalization-insensitive", "INFO", same ? "NFD spelling opens the NFC directory (normalization-insensitive)" : "distinct names");
	if (same) {
		const nat = realpathSync.native(join(dir, nfd));
		check("realpath-native-canonical-normalization", nat === join(dir, nfc), `realpath.native(NFD) returns ${nat.endsWith(nfc) ? "stored NFC" : "NFD as given"}`);
	}
}

// 6. Symlinked temp dirs and hard-link semantics used by artifacts (no-overwrite link, ADR-0009 §6.2)
{
	verdict("tmpdir-symlink", "INFO", `${process.env.TMPDIR ?? "/tmp"} → ${realpathSync.native(process.env.TMPDIR ?? "/tmp")}`);
	const a = join(dir, "a");
	writeFileSync(a, "x");
	let link;
	try {
		linkSync(a, join(dir, "b"));
		linkSync(a, join(dir, "b"));
		link = "OK";
	} catch (e) {
		link = e.code;
	}
	check("link-no-overwrite", link === "EEXIST", `second link() to an existing name ⇒ ${link}`);
	symlinkSync("loop", join(dir, "loop"));
	let loop;
	try {
		statSync(join(dir, "loop"));
	} catch (e) {
		loop = e.code;
	}
	check("symlink-loop-code", loop === "ELOOP", `self-referencing symlink ⇒ ${loop}`);
	let nofollow;
	try {
		openSync(join(dir, "loop"), constants.O_RDONLY | constants.O_NOFOLLOW);
	} catch (e) {
		nofollow = e.code;
	}
	verdict("o-nofollow-code", "INFO", `O_NOFOLLOW on a symlink ⇒ ${nofollow}`);
}

// 7. Filesystem type of the default state location
{
	const home = process.env.HOME;
	const sf = statfsSync(home);
	let name = "";
	if (process.platform === "darwin") name = spawnSync("/usr/sbin/diskutil", ["info", "-plist", home]).stdout?.toString().match(/<key>FilesystemType<\/key>\s*<string>([^<]+)/)?.[1] ?? "";
	verdict("state-fs-type", "INFO", `$HOME statfs type 0x${sf.type.toString(16)} ${name}`);
	verdict("lstat-symlink-mode", "INFO", `lstat on symlink isSymbolicLink=${lstatSync(join(dir, "loop")).isSymbolicLink()}`);
}

summary("fs");
