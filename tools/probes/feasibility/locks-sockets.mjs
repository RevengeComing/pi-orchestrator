// F-LOCK-2: socket-based lock alternatives, for comparison with flock.
//  a) Linux abstract namespace (current ADR-0006 mechanism) — availability only.
//  b) filesystem Unix socket — stale socket after SIGKILL (shows why takeover needs probe+unlink, which is racy).
//  c) loopback TCP port — exclusivity under libuv's SO_REUSEADDR, release on SIGKILL, wildcard co-binding.
import { createServer } from "node:net";
import { join } from "node:path";
import { check, runNode, startNode, summary, tmp, verdict, waitExit } from "./lib.mjs";

const listen = (srv, arg) =>
	new Promise((resolve) => {
		srv.once("error", (e) => resolve(e.code));
		srv.listen(arg, () => resolve("OK"));
	});

// a) abstract namespace
{
	const srv = createServer((s) => s.destroy());
	const r = await listen(srv, `\0piorch-feasibility-${process.pid}`);
	verdict("abstract-namespace", r === "OK" ? "INFO" : "INFO", `${process.platform}: bind "\\0…" ⇒ ${r}`);
	srv.close();
}

// b) filesystem Unix socket: stale after SIGKILL
{
	const dir = tmp("piorch-sock-");
	const path = join(dir, "s.sock");
	const HOLD = `const s=require("net").createServer(c=>c.destroy());s.listen(process.argv[1],()=>console.log("READY"));`;
	const h = startNode(HOLD, { args: [path] });
	await h.ready;
	h.child.kill("SIGKILL");
	await waitExit(h.child);
	const srv = createServer();
	const r = await listen(srv, path);
	check("fs-socket-stale-after-sigkill", r === "EADDRINUSE", `rebind after holder SIGKILL ⇒ ${r} (takeover would need probe+unlink: racy, rejected by ADR-0006 §3)`);
	srv.close();
	verdict("fs-socket-path-limit", "INFO", `sun_path limit: ${process.platform === "darwin" ? 104 : 108} bytes incl. NUL`);
}

// c) loopback TCP port
{
	const HOLD = `const s=require("net").createServer(c=>c.destroy());s.listen({host:process.argv[1],port:Number(process.argv[2]),exclusive:true},()=>{console.log("READY "+s.address().port)});s.on("error",e=>{console.log("RESULT "+e.code);process.exit(0)})`;
	const ONCE = HOLD.replace('console.log("READY "+s.address().port)', 'console.log("RESULT OK");process.exit(0)');
	const h = startNode(HOLD, { args: ["127.0.0.1", "0"] });
	const port = await h.ready;
	const second = await runNode(ONCE, { args: ["127.0.0.1", String(port)] });
	check("tcp-loopback-exclusive", second.stdout.includes("EADDRINUSE"), `second bind 127.0.0.1:${port} ⇒ ${second.stdout.trim()}`);
	const wildcard = await runNode(ONCE, { args: ["0.0.0.0", String(port)] });
	verdict("tcp-wildcard-cobind", "INFO", `another process binding 0.0.0.0:${port} while 127.0.0.1 is held ⇒ ${wildcard.stdout.trim()} (OK = squatting/co-binding possible)`);
	h.child.kill("SIGKILL");
	await waitExit(h.child);
	const again = await runNode(ONCE, { args: ["127.0.0.1", String(port)] });
	check("tcp-release-on-sigkill", again.stdout.includes("OK"), `rebind after SIGKILL ⇒ ${again.stdout.trim()}`);
}

summary("locks-sockets");
