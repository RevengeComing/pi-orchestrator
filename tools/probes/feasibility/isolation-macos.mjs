// F-ISO: native macOS network isolation for the probe suite with Seatbelt (`sandbox-exec`), no privileges, no
// firewall changes. Policy: deny all network operations except loopback TCP to an explicit allowlist of ports
// (the mock providers). Denials must be enforced by the kernel (EPERM), not merely logged.
// No external traffic is generated: "external" targets are TEST-NET-1 (192.0.2.1, RFC 5737) and a host-local
// listener on a non-allowlisted port (positive control: reachable outside the sandbox).
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { check, summary, tmp, verdict } from "./lib.mjs";
import { seatbeltProfile } from "../lib/seatbelt.mjs";

if (process.platform !== "darwin") {
	verdict("platform", "INFO", "darwin only");
	summary("isolation-macos");
	process.exit(0);
}

const listenOn = (host) =>
	new Promise((resolve) => {
		const s = createServer((c) => { c.on("error", () => {}); c.end("HTTP/1.0 200 OK\r\ncontent-length: 2\r\n\r\nhi"); });
		s.listen(0, host, () => resolve(s));
	});
const allowed = await listenOn("127.0.0.1"); // the "mock provider"
const forbidden = await listenOn("127.0.0.1"); // any other local service (e.g. a local proxy)
const allowedPort = allowed.address().port;
// a port reserved by the parent for a mock server started INSIDE the sandbox (bind, read, close, pass down)
const reserved = await listenOn("127.0.0.1");
const ownPort = reserved.address().port;
await new Promise((r) => reserved.close(r));
const forbiddenPort = forbidden.address().port;

const dir = tmp("piorch-sb-");
const profile = join(dir, "probe.sb");
writeFileSync(profile, seatbeltProfile([allowedPort, ownPort]));

const PROBE = `
const net=require("net"),dns=require("dns"),{execFileSync}=require("child_process");
const [allowed,forbidden,own,sandboxed]=process.argv.slice(1).map(Number);
const tcp=(host,port)=>new Promise(r=>{const s=net.connect({host,port});const t=setTimeout(()=>{s.destroy();r("TIMEOUT")},3000);
  s.on("connect",()=>{clearTimeout(t);s.destroy();r("CONNECTED")});s.on("error",e=>{clearTimeout(t);r(e.code)})});
const listen=(port)=>new Promise(r=>{const s=net.createServer();s.on("error",e=>r(e.code));s.listen(port,"127.0.0.1",()=>{const p=s.address().port;
  net.connect(p,"127.0.0.1").on("connect",function(){this.destroy();s.close();r("OK")}).on("error",e=>{s.close();r("SELF-CONNECT "+e.code)})})});
(async()=>{
  const out={};
  out.allowed=await tcp("127.0.0.1",allowed);
  out.forbiddenLoopback=await tcp("127.0.0.1",forbidden);
  // external targets only inside the sandbox: the unsandboxed control never sends traffic off the host
  if(!sandboxed){out.allowed2=out.allowed;}
  out.testNet=sandboxed?await tcp("192.0.2.1",443):"skipped";
  out.ipv6=await tcp("::1",forbidden);
  out.dns=!sandboxed?"skipped":await new Promise(r=>dns.lookup("example.com",(e,a)=>r(e?e.code:"RESOLVED "+a)));
  out.ownServer=await listen(own);out.ownServerEphemeral=await listen(0);
  out.udp=!sandboxed?"skipped":await new Promise(r=>{const s=require("dgram").createSocket("udp4");s.on("error",e=>{s.close();r(e.code)});s.send("x",53,"192.0.2.1",e=>{s.close();r(e?e.code:"SENT")})});
  if(sandboxed){try{execFileSync("/usr/bin/curl",["-sS","-m","3","http://192.0.2.1/"],{stdio:"pipe"});out.childCurl="OK"}catch(e){out.childCurl=String(e.stderr).trim().slice(0,120)}}
  try{execFileSync("/usr/bin/curl",["-sS","-m","3","http://127.0.0.1:"+allowed+"/"],{stdio:"pipe"});out.childAllowed="OK"}catch(e){out.childAllowed=String(e.stderr).trim().slice(0,120)||"exit "+e.status}
  console.log("RESULT "+JSON.stringify(out));
})();`;

// async: the parent's event loop must keep serving the "mock" while the child runs
const run = (sandboxed) =>
	new Promise((resolve) => {
		const argv = sandboxed ? ["/usr/bin/sandbox-exec", "-f", profile, process.execPath] : [process.execPath];
		const c = spawn(argv[0], [...argv.slice(1), "-e", PROBE, String(allowedPort), String(forbiddenPort), String(ownPort), sandboxed ? "1" : "0"]);
		let out = "";
		let err = "";
		c.stdout.on("data", (d) => (out += d));
		c.stderr.on("data", (d) => (err += d));
		c.on("close", () => {
			const m = out.match(/RESULT (.*)/);
			resolve(m ? JSON.parse(m[1]) : { error: err || out });
		});
	});

const host = await run(false);
verdict("control-unsandboxed", "INFO", host);
check("positive-control", host.allowed === "CONNECTED" && host.forbiddenLoopback === "CONNECTED", "both loopback listeners reachable without the sandbox");

const sb = await run(true);
verdict("sandboxed", "INFO", sb);
check("allowlisted-port-reachable", sb.allowed === "CONNECTED", `mock port ${allowedPort}: ${sb.allowed}`);
check("other-loopback-denied", sb.forbiddenLoopback === "EPERM", `other loopback port ${forbiddenPort}: ${sb.forbiddenLoopback}`);
check("ipv6-loopback-denied", sb.ipv6 === "EPERM" || sb.ipv6 === "ECONNREFUSED", `::1:${forbiddenPort}: ${sb.ipv6}`);
check("external-denied-by-kernel", sb.testNet === "EPERM", `192.0.2.1:443: ${sb.testNet} (EPERM = denied, not a timeout)`);
check("dns-denied", sb.dns !== undefined && !String(sb.dns).startsWith("RESOLVED"), `dns.lookup: ${sb.dns}`);
check("udp-denied", sb.udp === "EPERM", `udp send: ${sb.udp}`);
check("own-mock-server-works", sb.ownServer === "OK", `mock inside the sandbox on reserved port ${ownPort}: ${sb.ownServer}`);
verdict("ephemeral-mock-port", "INFO", `mock on an ephemeral (non-allowlisted) port: ${sb.ownServerEphemeral} ⇒ the harness must pre-reserve mock ports`);
check("child-process-inherits", sb.childCurl !== "OK" && sb.childAllowed === "OK", `curl to TEST-NET: ${sb.childCurl}; curl to the mock: ${sb.childAllowed}`);

const ver = spawnSync("/usr/bin/sandbox-exec", ["-n", "no-network", "/usr/bin/true"]);
verdict("sandbox-exec-available", "INFO", `exit ${ver.status}; sandbox-exec is marked deprecated in its man page but ships with macOS ${spawnSync("/usr/bin/sw_vers", ["-productVersion"]).stdout}`.trim());

allowed.close();
forbidden.close();
summary("isolation-macos");
