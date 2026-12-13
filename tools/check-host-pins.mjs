// ADR-0001 C1: fail if host devDependency pins differ from what the installed Pi release ships.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const releaseDir =
	process.env.PI_RELEASE_DIR ??
	join(agentDir, "install", "releases", readFileSync(join(agentDir, "install", "current-version"), "utf8").trim());
const shipped = (name) => JSON.parse(readFileSync(join(releaseDir, "node_modules", name, "package.json"), "utf8")).version;
const HOST = ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "@earendil-works/pi-agent-core", "@earendil-works/pi-tui", "typebox"];
const root = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
let failed = false;
for (const name of HOST) {
	const pinned = root.devDependencies?.[name];
	const actual = shipped(name);
	const ok = pinned === actual;
	if (!ok) failed = true;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}: pinned=${pinned ?? "(missing)"} shipped=${actual}`);
}
process.exit(failed ? 1 : 0);
