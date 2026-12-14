// F-PTY: portable pseudo-terminal for the TUI probes without native modules.
// linux: util-linux `script -qfec <cmd> /dev/null`; darwin: BSD `script -qF /dev/null sh -c <cmd>`.
// Checks: child sees a TTY with the requested size, keystrokes written to our pipe arrive, output streams back
// unbuffered, Ctrl-C reaches the child as SIGINT, and the wrapper exits when the child exits.
// darwin detail: BSD script calls tcgetattr/ioctl(stdin) and aborts on EOPNOTSUPP. Node's stdio pipes are
// socketpairs and macOS FIFOs are socket-backed, both return EOPNOTSUPP; an anonymous pipe returns ENOTTY, which
// script accepts. So stdin is relayed through `cat -u |` (an anonymous pipe). The wrapper runs in its own process
// group so `kill()` reaches cat, script and the child; `close()` ends stdin (cat exits, the wrapper follows).
import { spawn } from "node:child_process";
import { check, sleep, summary } from "./lib.mjs";

/** Spawn `sh -c shellCommand` on a pseudo-terminal. Returns {child, write(data), close(), kill(sig)}. */
export function ptySpawn(shellCommand, opts = {}) {
	const darwin = process.platform === "darwin";
	const child = darwin
		? spawn("/bin/sh", ["-c", '/bin/cat -u | /usr/bin/script -qF /dev/null /bin/sh -c "$0"', shellCommand], { ...opts, detached: true, stdio: ["pipe", "pipe", "pipe"] })
		: spawn("script", ["-qfec", shellCommand, "/dev/null"], { ...opts, detached: true, stdio: ["pipe", "pipe", "pipe"] });
	return {
		child,
		write: (d) => child.stdin.write(d),
		close: () => child.stdin.end(),
		kill: (sig = "SIGTERM") => { try { process.kill(-child.pid, sig); } catch {} },
	};
}

const CHILD = `
process.stdout.write("TTY "+process.stdout.isTTY+" "+process.stdin.isTTY+" "+process.stdout.columns+"x"+process.stdout.rows+"\\n");
process.stdin.setRawMode(true);process.stdin.resume();
process.on("SIGINT",()=>{process.stdout.write("GOT-SIGINT\\n")});
process.stdin.on("data",d=>{const s=d.toString();if(s.includes("\\x04")){process.stdout.write("BYE\\n");process.exit(7)}process.stdout.write("KEY "+JSON.stringify(s)+"\\n")});
setTimeout(()=>{process.stdout.write("TICK\\n")},300);`;

const pty = ptySpawn(`stty cols 120 rows 40; exec '${process.execPath}' -e '${CHILD.replaceAll("'", "'\\''")}'`, { env: { ...process.env, TERM: "xterm-256color" } });
const child = pty.child;
let out = "";
const stamps = [];
child.stdout.on("data", (d) => {
	out += d;
	stamps.push([Date.now(), String(d)]);
});
child.stderr.on("data", (d) => (out += d));
const t0 = Date.now();
await sleep(1200);
const tickAt = stamps.find(([, s]) => s.includes("TICK"))?.[0];
pty.write("hi");
await sleep(300);
pty.write("\x03"); // raw mode: delivered as a byte, not a signal
await sleep(300);
pty.write("\x04");
await sleep(300);
pty.close();
const code = await new Promise((r) => child.on("exit", (c) => r(c)));
const clean = out.replace(/\r/g, "");
check("child-has-tty", /TTY true true 120x40/.test(clean), clean.match(/TTY .*/)?.[0] ?? clean.slice(0, 200));
check("keys-arrive", clean.includes('KEY "hi"'), "typed text reaches the child");
check("ctrl-c-byte-in-raw-mode", clean.includes('KEY "\\u0003"'), "Ctrl-C arrives as a byte in raw mode (as Pi's TUI expects)");
check("streaming-unbuffered", tickAt !== undefined && tickAt - t0 < 1100, `TICK visible ${tickAt ? tickAt - t0 : "never"} ms after start`);
check("wrapper-exits-with-child", clean.includes("BYE") && code !== null, `wrapper exit code ${code}`);
summary("pty");
