// Pseudo-terminal adapter for the TUI probes (no native modules).
// linux: util-linux `script -qfec <cmd> /dev/null`, exactly as before.
// darwin: BSD `script -qF /dev/null /bin/sh -c <cmd>`. BSD script calls tcgetattr/ioctl on its stdin and aborts on
// EOPNOTSUPP, which Node's socketpair stdio and macOS's socket-backed FIFOs return; an anonymous pipe returns
// ENOTTY, which script accepts. stdin is therefore relayed through `cat -u |`. The wrapper runs in its own process
// group and kill() signals the whole group (cat, script, Pi).
import { spawn } from "node:child_process";

export function spawnPty(shellCommand, opts) {
	if (process.platform !== "darwin") return spawn("script", ["-qfec", shellCommand, "/dev/null"], opts);
	const child = spawn("/bin/sh", ["-c", '/bin/cat -u | /usr/bin/script -qF /dev/null /bin/sh -c "$0"', shellCommand], {
		...opts,
		detached: true,
	});
	const ownKill = child.kill.bind(child);
	child.kill = (sig = "SIGTERM") => {
		try {
			process.kill(-child.pid, sig);
			return true;
		} catch {
			return ownKill(sig);
		}
	};
	return child;
}
