// F-ISO-GAPS-LINUX (linux only; NOT YET RUN — to be executed natively on Fedora, ADR-0011 §2.8 / decision P5).
// Linux analogue of gap G1: a network namespace does not hide filesystem unix sockets. A process inside the probe
// namespace may reach the user's D-Bus session bus ($XDG_RUNTIME_DIR/bus) and ask systemd --user to start a
// transient unit, which runs in the HOST network namespace. The escape targets a loopback trap on the host (no
// external traffic). Variants:
//   base     = the current backend: unshare --user --map-root-user --net
//   hardened = candidate closure: additionally --mount, with a private tmpfs over $XDG_RUNTIME_DIR and /run/dbus,
//              and DBUS_SESSION_BUS_ADDRESS removed.
// Positive control: the same escape without any namespace must reach the trap (otherwise the result is vacuous).
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { check, sleep, summary, verdict } from "./lib.mjs";

if (process.platform !== "linux") {
	verdict("platform", "INFO", `${process.platform}: linux only (run on Fedora)`);
	summary("isolation-gaps-linux");
	process.exit(0);
}
const runtime = process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid()}`;
if (spawnSync("systemd-run", ["--version"]).status !== 0) {
	verdict("systemd-run", "INFO", "systemd-run unavailable: route not present on this host");
	summary("isolation-gaps-linux");
	process.exit(0);
}

const hits = [];
const trap = createServer((c) => {
	hits.push(Date.now());
	c.destroy();
});
await new Promise((r) => trap.listen(0, "127.0.0.1", r));
const port = trap.address().port;
const escape = `systemd-run --user --quiet --collect --unit=piorch-feas-$$-$RANDOM /bin/bash -c 'exec 3<>/dev/tcp/127.0.0.1/${port}'`;

async function attempt(name, argv) {
	const before = hits.length;
	const r = spawnSync(argv[0], argv.slice(1), { encoding: "utf8", timeout: 20000 });
	await sleep(2000);
	return { name, reached: hits.length > before, status: r.status, out: `${r.stdout}${r.stderr}`.trim().slice(0, 300) };
}

const control = await attempt("control", ["/bin/sh", "-c", escape]);
check("control-reaches-trap", control.reached, `no namespace: ${control.reached ? "reached" : "did not reach"} the trap (${control.out})`);

const base = await attempt("base", ["unshare", "--user", "--map-root-user", "--net", "/bin/sh", "-c", `ip link set lo up; ${escape}`]);
verdict("gap1-linux-base", "INFO", `${base.reached ? "REPRODUCED: escape reached the host trap from inside the netns" : "not reproduced"} (${base.out})`);

const hardenedCmd = `ip link set lo up; mount -t tmpfs none '${runtime}' && (mount -t tmpfs none /run/dbus 2>/dev/null || true) && unset DBUS_SESSION_BUS_ADDRESS && ${escape}`;
const hardened = await attempt("hardened", ["unshare", "--user", "--map-root-user", "--net", "--mount", "/bin/sh", "-c", hardenedCmd]);
check("gap1-linux-hardened-closed", !hardened.reached, `with a private mount namespace hiding ${runtime} and /run/dbus: ${hardened.reached ? "STILL REACHED" : "blocked"} (${hardened.out})`);

trap.close();
summary("isolation-gaps-linux");
