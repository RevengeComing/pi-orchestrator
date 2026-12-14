// F-LOCK-3 (linux only): the current ADR-0006 mechanism under the same checks as locks-flock.mjs, so both
// backends of the proposed lock interface are verified by one checklist (incl. K4: no inheritance by descendants).
import { connect, createServer } from "node:net";
import { check, runNode, startNode, summary, verdict, waitExit } from "./lib.mjs";

if (process.platform !== "linux") {
	verdict("platform", "INFO", `${process.platform}: abstract namespace unavailable; run on Linux`);
	summary("locks-abstract");
	process.exit(0);
}

const name = `\0pi-orchestrator-feasibility/${process.getuid()}/session/${process.pid}`;
const ACQ = `
const net=require("net");const name=process.argv[1];
const s=net.createServer(c=>c.destroy());
s.on("error",e=>{console.log("RESULT "+e.code);process.exit(0)});
s.listen(name,()=>{console.log("RESULT OK");
  if(process.argv[2]==="hold"){
    if(process.argv[3]==="spawn-child"){const {spawn}=require("child_process");
      const a=spawn("/bin/sleep",["30"],{stdio:"ignore"});const b=spawn("/bin/sleep",["30"],{stdio:"ignore",detached:true});b.unref();
      console.log("READY "+JSON.stringify({kids:[a.pid,b.pid]}))} else console.log("READY");
  } else process.exit(0)});`;
const tryAcquire = async () => (await runNode(ACQ, { args: [name] })).stdout.match(/RESULT (\S+)/)?.[1];
const probe = () =>
	new Promise((r) => {
		const s = connect(name);
		s.on("connect", () => (s.destroy(), r("held")));
		s.on("error", (e) => r(e.code === "ECONNREFUSED" ? "free" : `unknown:${e.code}`));
	});

const h = startNode(ACQ, { args: [name, "hold"] });
await h.ready;
check("exclusive-cross-process", (await tryAcquire()) === "EADDRINUSE", "second bind ⇒ EADDRINUSE");
check("probe-while-held", (await probe()) === "held", "connect probe ⇒ held");
h.child.kill("SIGKILL");
await waitExit(h.child);
check("probe-after-death", (await probe()) === "free", "connect probe after SIGKILL ⇒ free (ECONNREFUSED)");
check("release-on-sigkill", (await tryAcquire()) === "OK", "rebind immediately after SIGKILL");

const h2 = startNode(ACQ, { args: [name, "hold", "spawn-child"] });
const { kids } = await h2.ready;
h2.child.kill("SIGKILL");
await waitExit(h2.child);
check("K4-not-inherited-by-descendants", (await tryAcquire()) === "OK", `children ${kids} alive; lock free after holder death`);
for (const k of kids) try { process.kill(k, "SIGKILL"); } catch {}

// Process-specific ownership evidence (Linux): the LISTEN entry of the abstract name in /proc/net/unix has a socket
// inode; only a process with an fd "socket:[inode]" owns it. Negative control: a client CONNECTED to the name has a
// different socket and must never be accepted as the owner.
{
	const fs = await import("node:fs");
	const h3 = startNode(ACQ, { args: [name, "hold"] });
	await h3.ready;
	const client = startNode(`const s=require("net").connect(process.argv[1]);s.on("connect",()=>console.log("READY"));setInterval(()=>{},1e6)`, { args: [name] });
	await client.ready.catch(() => {}); // the server closes connections immediately; the client may already be gone
	const listenInode = fs.readFileSync("/proc/net/unix", "utf8").split("\n").map((l) => l.trim().split(/\s+/))
		.find((f) => f[7] === `@${name.slice(1)}` && f[5] === "01")?.[6];
	const owners = (pid) => {
		try {
			return fs.readdirSync(`/proc/${pid}/fd`).some((fd) => fs.readlinkSync(`/proc/${pid}/fd/${fd}`) === `socket:[${listenInode}]`);
		} catch {
			return false;
		}
	};
	check("owner-evidence-holder", !!listenInode && owners(h3.child.pid), `listening inode ${listenInode} held by the holder ${h3.child.pid}`);
	check("owner-evidence-client-rejected", !owners(client.child.pid), "a connected client is never accepted as the owner");
	h3.child.kill("SIGKILL");
	client.child.kill("SIGKILL");
	await waitExit(h3.child);
}

const start = Date.now() + 1500;
const RACE = ACQ.replace('const s=net.createServer', `const st=${start};while(Date.now()<st){};const s=net.createServer`).replace("else process.exit(0)", "else setTimeout(()=>process.exit(0),1500)");
const race = await Promise.all(Array.from({ length: 30 }, () => runNode(RACE, { args: [name + "-race"] })));
check("race-exactly-one-winner", race.filter((r) => r.stdout.includes("RESULT OK")).length === 1, "30 racers");
summary("locks-abstract");
