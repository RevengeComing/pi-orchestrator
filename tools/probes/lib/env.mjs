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
	if (process.platform === "darwin") return ensureSeatbelt();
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
				PROBE_SANDBOX_BACKEND: "netns",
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

/**
 * macOS backend: Seatbelt (`sandbox-exec`), kernel-enforced, unprivileged, no host firewall change. The launcher
 * (lib/seatbelt-launch.mjs) binds the mock sockets, writes the hardened profile (lib/seatbelt.mjs), runs a preflight
 * inside it and refuses to run (exit 2) unless every isolation check holds; then it re-executes this script inside
 * the sandbox with the same environment contract as the Linux backend.
 */
function ensureSeatbelt() {
	if (!existsSync("/usr/bin/sandbox-exec")) {
		console.error("FATAL: /usr/bin/sandbox-exec unavailable. Probes refuse to run without enforced network isolation.");
		process.exit(2);
	}
	const netlog = join(mkdtempSync(join(tmpdir(), "pi-probe-netlog-")), "netlog.jsonl");
	const agentRoot = join(homedir(), ".pi", "agent");
	const version = targetVersion();
	if (!existsSync(join(agentRoot, "install", "releases", version, "node_modules", ".bin", "pi"))) {
		console.error(`FATAL: Pi release ${version} is not installed under ${join(agentRoot, "install", "releases")}.`);
		process.exit(2);
	}
	const piNode = join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "pi-node", "current", "bin");
	const r = spawnSync(process.execPath, [join(HERE, "seatbelt-launch.mjs"), process.argv[1], ...process.argv.slice(2)], {
		stdio: "inherit",
		env: {
			...process.env,
			PROBE_SANDBOXED: "1",
			PROBE_SANDBOX_BACKEND: "seatbelt",
			PI_PROBE_RELEASE: version,
			PATH: `${piNode}:${process.env.PATH ?? ""}`,
			PI_MANAGED_INSTALL_ROOT: join(agentRoot, "install"),
			PROBE_NETLOG: netlog,
			NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require ${NETLOG_MODULE}`.trim(),
			PI_OFFLINE: "1",
		},
	});
	process.exit(r.status ?? 1);
}

/** Expected error of the C2 positive control (external connect) per isolation backend. */
export const C2_EXPECTED_ERROR = { netns: "ENETUNREACH", seatbelt: "EPERM" };

/**
 * spawn options for a sub-probe (tui-probe, tui-mm) that starts its own mock: on macOS the remaining inherited mock
 * sockets are passed on as fds 3…; on Linux nothing changes.
 */
export function subprobeSpawnOptions() {
	const rest = (process.env.PROBE_MOCK_FDS ?? "").split(",").filter(Boolean).map(Number);
	if (!rest.length) return {};
	return {
		stdio: ["pipe", "pipe", "pipe", ...rest],
		env: { ...process.env, PROBE_MOCK_FDS: rest.map((_, i) => 3 + i).join(",") },
	};
}

/** Exact environment of a verification run (recorded in every result file). */
export function runEnvironment(release) {
	const git = (...a) => spawnSync("git", a, { cwd: join(PROBES_DIR, "..", ".."), encoding: "utf8" }).stdout?.trim() ?? "";
	const status = git("status", "--porcelain", "--untracked-files=all");
	const diff = spawnSync("git", ["diff", "HEAD", "--binary"], { cwd: join(PROBES_DIR, "..", ".."), maxBuffer: 256 << 20 }).stdout ?? Buffer.alloc(0);
	let os;
	if (process.platform === "darwin") {
		const v = (k) => spawnSync("/usr/bin/sw_vers", [k], { encoding: "utf8" }).stdout.trim();
		os = { name: v("-productName"), version: v("-productVersion"), build: v("-buildVersion") };
	} else {
		let pretty = "";
		try {
			pretty = readFileSync("/etc/os-release", "utf8").match(/^PRETTY_NAME="?([^"\n]*)/m)?.[1] ?? "";
		} catch {}
		os = { name: pretty || process.platform };
	}
	return {
		gitRevision: git("rev-parse", "HEAD"),
		gitDirty: status.length > 0,
		gitDirtyFiles: status ? status.split("\n").length : 0,
		gitDiffSha256: status ? createHash("sha256").update(diff).update(status).digest("hex") : null,
		os: { platform: process.platform, kernel: spawnSync("uname", ["-sr"], { encoding: "utf8" }).stdout.trim(), ...os },
		arch: process.arch,
		node: process.version,
		pi: release?.version,
		hostVersions: release?.hostVersions,
		sandboxBackend: process.env.PROBE_SANDBOX_BACKEND ?? null,
		sandboxProfile: process.env.PROBE_SEATBELT_PROFILE ?? null,
		sandboxPreflight: process.env.PROBE_SANDBOX_PREFLIGHT ? JSON.parse(process.env.PROBE_SANDBOX_PREFLIGHT) : null,
	};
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
