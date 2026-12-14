// F-LOCK-1: kernel-held advisory file locks without native code.
// macOS/BSD: open(2) accepts O_EXLOCK/O_SHLOCK (flock(2) semantics, taken atomically with the open). Node does not
// name them in fs.constants but passes numeric flags straight to open(2) via libuv.
// Linux has no O_EXLOCK; this probe records that and exits (Linux keeps the abstract-socket lock, see report).
import { closeSync, fstatSync, openSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, runNode, sleep, startNode, summary, tmp, verdict, waitExit } from "./lib.mjs";

const O_SHLOCK = 0x10; // <sys/fcntl.h> on Darwin
const O_EXLOCK = 0x20;
const { O_RDWR, O_CREAT, O_NONBLOCK } = (await import("node:fs")).constants;

if (process.platform !== "darwin") {
	verdict("platform", "INFO", `${process.platform}: O_EXLOCK not available; probe applies to darwin only`);
	summary("locks-flock");
	process.exit(0);
}

const dir = tmp("piorch-flock-");
const lockPath = join(dir, "session.lock");

// Snippet run in children: acquire (EX|NB), report, optionally hold.
const ACQ = `
const fs=require("fs");const p=process.argv[1];const mode=process.argv[2];
const f=fs.constants.O_RDWR|fs.constants.O_CREAT|fs.constants.O_NONBLOCK|(mode==="sh"?0x10:0x20);
let fd;try{fd=fs.openSync(p,f,0o600)}catch(e){console.log("RESULT "+e.code);process.exit(0)}
console.log("RESULT OK");
if(process.argv[3]==="hold"){
  if(process.argv[4]==="spawn-child"){
    const {spawn}=require("child_process");
    // an ordinary child (bash) and a detached (setsid) grandchild that outlive us
    const a=spawn("/bin/sleep",["30"],{stdio:"ignore"});
    const b=spawn("/bin/sleep",["30"],{stdio:"ignore",detached:true});b.unref();
    console.log("READY "+JSON.stringify({kids:[a.pid,b.pid]}));
  } else console.log("READY");
  setInterval(()=>{},1e6);
} else { fs.closeSync(fd); }
`;
const tryAcquire = async (mode = "ex", path = lockPath) => (await runNode(ACQ, { args: [path, mode] })).stdout.match(/RESULT (\S+)/)?.[1];

// 1. Exclusive across processes
const holder = startNode(ACQ, { args: [lockPath, "ex", "hold"] });
await holder.ready;
check("exclusive-cross-process", (await tryAcquire()) === "EAGAIN", "second process gets EAGAIN (EWOULDBLOCK) while held");

check("probe-while-held", (await tryAcquire("sh")) === "EAGAIN", "shared-lock probe (O_SHLOCK|O_NONBLOCK) reports held");

// 2. Same-process second open conflicts (flock is per open file description), so an in-process registry is needed
const spPath = join(dir, "same-process.lock");
const fdA = openSync(spPath, O_RDWR | O_CREAT | O_NONBLOCK | O_EXLOCK, 0o600);
let sameProc;
try {
	closeSync(openSync(spPath, O_RDWR | O_CREAT | O_NONBLOCK | O_EXLOCK, 0o600));
	sameProc = "OK";
} catch (e) {
	sameProc = e.code;
}
closeSync(fdA);
check("same-process-reopen-conflicts", sameProc === "EAGAIN", `second open in the holding process: ${sameProc}`);

// 3. Release on SIGKILL
holder.child.kill("SIGKILL");
await waitExit(holder.child);
check("release-on-sigkill", (await tryAcquire()) === "OK", "acquirable immediately after the holder is SIGKILLed");

// 4. Not inherited by children (CLOEXEC): holder spawns sleep + detached sleep, then is SIGKILLed
const h2 = startNode(ACQ, { args: [lockPath, "ex", "hold", "spawn-child"] });
const { kids } = await h2.ready;
h2.child.kill("SIGKILL");
await waitExit(h2.child);
const afterKids = await tryAcquire();
check("not-inherited-by-descendants", afterKids === "OK", `children ${kids.join(",")} still alive; lock free: ${afterKids}`);
for (const k of kids) try { process.kill(k, "SIGKILL"); } catch {}

// 5. Race: 30 processes race for one fresh lock file, all holding briefly
const racePath = join(dir, "race.lock");
const RACE = `
const fs=require("fs");const p=process.argv[1];
const f=fs.constants.O_RDWR|fs.constants.O_CREAT|fs.constants.O_NONBLOCK|0x20;
const start=Number(process.argv[2]);while(Date.now()<start){}
try{fs.openSync(p,f,0o600);console.log("RESULT OK");setTimeout(()=>{},1500)}catch(e){console.log("RESULT "+e.code)}
`;
const start = Date.now() + 1500;
const race = await Promise.all(Array.from({ length: 30 }, () => runNode(RACE, { args: [racePath, String(start)] })));
const winners = race.filter((r) => r.stdout.includes("RESULT OK")).length;
const others = [...new Set(race.filter((r) => !r.stdout.includes("RESULT OK")).map((r) => r.stdout.trim()))];
check("race-exactly-one-winner", winners === 1, `30 racers: ${winners} winner(s); losers: ${others.join(",")}`);

// 6. Hazard: unlinking a held lock file lets a second process lock a new inode (double ownership).
//    Detection: holder compares fstat(fd) with stat(path) (dev+ino) in its periodic self-check.
const hazPath = join(dir, "hazard.lock");
const fdH = openSync(hazPath, O_RDWR | O_CREAT | O_NONBLOCK | O_EXLOCK, 0o600);
unlinkSync(hazPath);
const p = (await runNode(ACQ, { args: [hazPath, "ex"] })).stdout.match(/RESULT (\S+)/)?.[1];
let selfCheck;
try {
	const a = fstatSync(fdH);
	const b = statSync(hazPath);
	selfCheck = a.ino === b.ino && a.dev === b.dev ? "same-inode" : "inode-replaced";
} catch (e) {
	selfCheck = e.code;
}
check("unlink-hazard-detectable", p === "OK" && selfCheck !== "same-inode", `after unlink another process acquired: ${p}; holder self-check sees: ${selfCheck}`);
closeSync(fdH);

// 7. Probe tri-state: error other than EAGAIN/ENOENT ⇒ unknown (e.g. EACCES on an unreadable lock file)
const roPath = join(dir, "ro.lock");
writeFileSync(roPath, "", { mode: 0o000 });
const ro = await tryAcquire("sh", roPath);
check("probe-error-is-distinct", ro !== "OK" && ro !== "EAGAIN", `unreadable lock file ⇒ ${ro} (must map to 'unknown' ⇒ held)`);

// 8. Timing
const t0 = performance.now();
for (let i = 0; i < 200; i++) closeSync(openSync(join(dir, "t.lock"), O_RDWR | O_CREAT | O_NONBLOCK | O_EXLOCK, 0o600));
verdict("acquire-release-cost", "INFO", `${((performance.now() - t0) / 200).toFixed(3)} ms per open+lock+close`);

summary("locks-flock");
