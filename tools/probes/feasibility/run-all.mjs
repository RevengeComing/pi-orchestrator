// Runs every feasibility probe on the current platform and prints one summary line per probe.
// Usage: node tools/probes/feasibility/run-all.mjs [--json <file>]
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { join } from "node:path";

const probes = ["locks-flock", "locks-abstract", "locks-darwin-identity", "locks-sockets", "procs", "occupancy", "fs", "isolation-macos", "isolation-gaps", "isolation-gaps-linux", "pty", "pi-seatbelt-smoke"];
const all = [];
// On macOS the process-inspection probe also runs inside the hardened test profile, because the integration tests of
// the orchestrator will exercise the same lsof/pgrep path there.
const runs = probes.map((p) => ({ name: p, argv: [process.execPath, join(import.meta.dirname, `${p}.mjs`)] }));
if (process.platform === "darwin") {
	const { seatbeltProfile } = await import("../lib/seatbelt.mjs");
	const prof = join((await import("node:fs")).mkdtempSync(join((await import("node:os")).tmpdir(), "feas-sb-")), "p.sb");
	writeFileSync(prof, seatbeltProfile([]));
	runs.splice(runs.findIndex((r) => r.name === "procs") + 1, 0, { name: "procs-in-seatbelt", argv: ["/usr/bin/sandbox-exec", "-f", prof, process.execPath, join(import.meta.dirname, "procs.mjs")] });
	runs.splice(runs.findIndex((r) => r.name === "occupancy") + 1, 0, { name: "occupancy-in-seatbelt", argv: ["/usr/bin/sandbox-exec", "-f", prof, process.execPath, join(import.meta.dirname, "occupancy.mjs")] });
}
for (const { name: p, argv } of runs) {
	const r = spawnSync(argv[0], argv.slice(1), {
		encoding: "utf8",
		env: { ...process.env, FEASIBILITY_JSON: "1" },
		timeout: 300000,
	});
	const json = r.stdout.match(/^JSON (.*)$/m);
	const parsed = json ? { ...JSON.parse(json[1]), name: p } : { name: p, error: (r.stderr || r.stdout).slice(-500) };
	all.push(parsed);
	const res = parsed.results ?? [];
	const n = (s) => res.filter((x) => x.status === s).length;
	console.log(`${r.status === 0 ? "ok  " : "FAIL"} ${p.padEnd(18)} ${n("PASS")} PASS ${n("FAIL")} FAIL ${n("INFO")} INFO${parsed.error ? ` ERROR ${parsed.error}` : ""}`);
}
const i = process.argv.indexOf("--json");
if (i > 0 && process.argv[i + 1] === "auto") process.argv[i + 1] = join(import.meta.dirname, "..", "results", process.platform, "feasibility-results.json");
const { runEnvironment, piRelease } = await import("../lib/env.mjs");
if (i > 0) mkdirSync(dirname(process.argv[i + 1]), { recursive: true });
if (i > 0) writeFileSync(process.argv[i + 1], JSON.stringify({ ranAt: new Date().toISOString(), environment: runEnvironment(piRelease()), probes: all }, null, 2));
