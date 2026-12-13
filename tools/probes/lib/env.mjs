// Probe environment: network-isolated re-exec, Pi release resolution, temporary agent dirs.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const PROBES_DIR = resolve(HERE, "..");
export const NETLOG_MODULE = join(HERE, "netlog.cjs");
export const PROBE_EXTENSION = join(PROBES_DIR, "ext", "probe-gate.ts");

/**
 * Re-exec the current script inside an unprivileged user+network namespace (loopback only).
 * Refuses to run on the host network: there is no silent fallback.
 */
/**
 * Pi release under test: $PI_PROBE_RELEASE, else the version pinned in the repository's package.json
 * (devDependencies @earendil-works/pi-coding-agent). Never silently follows `pi update`.
 */
export function targetVersion() {
	if (process.env.PI_PROBE_RELEASE) return process.env.PI_PROBE_RELEASE;
	const pkg = JSON.parse(readFileSync(join(PROBES_DIR, "..", "..", "package.json"), "utf8"));
	return pkg.devDependencies["@earendil-works/pi-coding-agent"];
}

export function ensureSandbox() {
	if (process.env.PROBE_SANDBOXED === "1") return;
	const check = spawnSync("unshare", ["--user", "--map-root-user", "--net", "true"]);
	if (check.status !== 0) {
		console.error("FATAL: user+network namespaces unavailable (unshare failed). Probes refuse to run on the host network.");
		process.exit(2);
	}
	const netlog = join(mkdtempSync(join(tmpdir(), "pi-probe-netlog-")), "netlog.jsonl");
	const script = process.argv[1];
	const args = process.argv.slice(2).map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" ");
	const agentRoot = join(homedir(), ".pi", "agent");
	const version = targetVersion();
	if (!existsSync(join(agentRoot, "install", "releases", version, "node_modules", ".bin", "pi"))) {
		console.error(`FATAL: Pi release ${version} is not installed under ${join(agentRoot, "install", "releases")}.`);
		process.exit(2);
	}
	const piNode = join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "pi-node", "current", "bin");
	const r = spawnSync(
		"unshare",
		["--user", "--map-root-user", "--net", "sh", "-c", `ip link set lo up && exec "${process.execPath}" "${script}" ${args}`],
		{
			stdio: "inherit",
			env: {
				...process.env,
				PROBE_SANDBOXED: "1",
				PI_PROBE_RELEASE: version,
				PATH: `${piNode}:${process.env.PATH ?? ""}`,
				PI_MANAGED_INSTALL_ROOT: join(agentRoot, "install"),
				PROBE_NETLOG: netlog,
				NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require ${NETLOG_MODULE}`.trim(),
				PI_OFFLINE: "1",
			},
		},
	);
	process.exit(r.status ?? 1);
}

export function piRelease() {
	const agentDir = join(homedir(), ".pi", "agent");
	const version = targetVersion();
	const releaseDir = join(agentDir, "install", "releases", version);
	const pkg = (name) => JSON.parse(readFileSync(join(releaseDir, "node_modules", name, "package.json"), "utf8"));
	return {
		version,
		releaseDir,
		// The release binary directly (the managed launcher would follow install/current-version).
		bin: join(releaseDir, "node_modules", ".bin", "pi"),
		modulesDir: join(releaseDir, "node_modules"),
		hostVersions: {
			"@earendil-works/pi-coding-agent": pkg("@earendil-works/pi-coding-agent").version,
			"@earendil-works/pi-ai": pkg("@earendil-works/pi-ai").version,
			"@earendil-works/pi-agent-core": pkg("@earendil-works/pi-agent-core").version,
			"@earendil-works/pi-tui": pkg("@earendil-works/pi-tui").version,
			typebox: pkg("typebox").version,
		},
	};
}

const mockModel = (id, extra = {}) => ({
	id,
	name: id,
	reasoning: true,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
	contextWindow: 200000,
	maxTokens: 4096,
	...extra,
});

/**
 * Temporary agent dir. Never touches ~/.pi/agent. All providers point at the local mock.
 * - mockgood: configured, authorized provider (openai-completions)
 * - mockbad: unlisted provider used to test unauthorized-provider denial
 * - anthropic/deepseek: built-in providers redirected to the mock (built-in code paths, no external traffic)
 */
export function makeAgentDir(mockUrl, { settings = {}, models = {}, auth } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pi-probe-agent-"));
	const work = mkdtempSync(join(tmpdir(), "pi-probe-work-"));
	const sessions = join(dir, "sessions");
	mkdirSync(sessions, { recursive: true });
	const s = {
		defaultProvider: "mockgood",
		defaultModel: "mock-a",
		defaultThinkingLevel: "off",
		quietStartup: true,
		cacheWarming: "off",
		retry: { enabled: true, maxRetries: 2, baseDelayMs: 300, maxAgentDelayMs: 2000 },
		...settings,
	};
	const m = {
		providers: {
			mockgood: {
				baseUrl: `${mockUrl}/good/v1`,
				api: "openai-completions",
				apiKey: "probe-key-good",
				compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: true },
				models: [mockModel("mock-a", models.mockA ?? {}), mockModel("mock-b")],
			},
			mockbad: {
				baseUrl: `${mockUrl}/bad/v1`,
				api: "openai-completions",
				apiKey: "probe-key-bad",
				models: [mockModel("mock-x")],
			},
			anthropic: { baseUrl: `${mockUrl}/anthropic`, apiKey: "probe-key-anthropic" },
			deepseek: { baseUrl: `${mockUrl}/deepseek`, apiKey: "probe-key-deepseek" },
			...(models.extraProviders ?? {}),
		},
	};
	writeFileSync(join(dir, "settings.json"), JSON.stringify(s, null, 2));
	writeFileSync(join(dir, "models.json"), JSON.stringify(m, null, 2));
	if (auth) writeFileSync(join(dir, "auth.json"), JSON.stringify(auth, null, 2), { mode: 0o600 });
	return { dir, work, sessions };
}

export function fileHash(path) {
	try {
		return createHash("sha256").update(readFileSync(path)).digest("hex");
	} catch {
		return "missing";
	}
}

export function readNetlog() {
	const f = process.env.PROBE_NETLOG;
	if (!f) return [];
	try {
		return readFileSync(f, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l));
	} catch {
		return [];
	}
}
