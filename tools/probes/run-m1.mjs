// Milestone 1: compatibility regression suite against the REAL pi-mode-manager, plus M1 integration cells.
// Usage: node tools/probes/run-m1.mjs [--only id1,id2] [--json out.json]
// Same instrumentation as M0 (network namespace, egress log, per-request/per-frame counters, deny markers,
// positive controls, "exercised" predicates). The trigger extension has no gate logic.
import { ensureSandbox } from "./lib/env.mjs";
ensureSandbox();

const { writeFileSync, readFileSync, rmSync, existsSync, readdirSync } = await import("node:fs");
const { join, resolve } = await import("node:path");
const { randomUUID, createHash } = await import("node:crypto");
const { spawnSync } = await import("node:child_process");
const { startMock } = await import("./lib/mock-llm.mjs");
const { readNetlog, makeAgentDir, piRelease, PROBES_DIR, subprobeSpawnOptions, runEnvironment, C2_EXPECTED_ERROR } = await import("./lib/env.mjs");
const { startPi, sleep } = await import("./lib/rpc.mjs");

const REPO = resolve(PROBES_DIR, "../..");
const MODE_MANAGER = join(REPO, "packages/mode-manager/src/index.ts");
const TRIGGER = join(PROBES_DIR, "ext/trigger.ts");
const release = piRelease();

const argv = process.argv.slice(2);
const only = argv.includes("--only") ? new Set(argv[argv.indexOf("--only") + 1].split(",")) : undefined;
// "--json auto": tools/probes/results/<linux|darwin>/m1-results.json (historical Linux files stay untouched)
const jsonArg = argv.includes("--json") ? argv[argv.indexOf("--json") + 1] : undefined;
const jsonOut = jsonArg === "auto" ? (await import("node:path")).join(import.meta.dirname, "results", process.platform, "m1-results.json") : jsonArg;
const MODEL_PREFIXES = ["/good", "/bad", "/anthropic", "/deepseek", "/evil", "/codex"];
const results = [];
const mock = await startMock();

function record(id, title, verdict, evidence) {
	results.push({ id, title, verdict, evidence });
	console.log(`${verdict.padEnd(9)} ${id.padEnd(8)} ${title}`);
	if (process.env.PROBE_VERBOSE) console.log(`          ${JSON.stringify(evidence)}`);
}

// ---------------------------------------------------------------- configuration and process helpers
const MODES = {
	plan: { label: "Plan", provider: "mockgood", modelId: "mock-a", thinkingLevel: "high", tools: ["read", "grep", "find", "ls"], instructions: "MM_PLAN_MARKER" },
	build: { label: "Build", provider: "mockgood", modelId: "mock-b", thinkingLevel: "medium", tools: ["read", "ls", "bash", "edit", "write"] },
	ds: { label: "DeepSeek", provider: "deepseek", modelId: "deepseek-v4-pro", thinkingLevel: "high", tools: ["read", "ls"] },
	codex: { label: "Codex", provider: "openai-codex", modelId: "gpt-6.1-sol", thinkingLevel: "high", tools: ["read", "ls"] },
	ghost: { label: "Ghost", provider: "mockgood", modelId: "does-not-exist", thinkingLevel: "high", tools: ["read"] },
};
function mmConfig(over = {}) {
	return { schema: 1, defaultMode: "plan", allowedProviders: ["mockgood", "deepseek", "openai-codex"], modes: MODES, ...over };
}

async function withMM(opts, fn) {
	const ad = makeAgentDir(mock.url, opts.agent ?? {});
	const cfgPath = join(ad.dir, "mm.json");
	writeFileSync(cfgPath, JSON.stringify(opts.config ?? mmConfig()));
	opts.prepare?.(ad, cfgPath); // optional: files in the agent or work directory before Pi starts (I11–I17)
	const args = [
		"--agent-dir", ad.dir, "--offline", "--no-extensions",
		"-e", TRIGGER, "-e", MODE_MANAGER,
		"--no-skills", "--no-prompt-templates", "--no-context-files",
		...(opts.session === "persist" ? ["--session-dir", ad.sessions] : opts.sessionDir ? ["--session-dir", opts.sessionDir] : ["--no-session"]),
		...(opts.configFlag === false ? [] : ["--mode-config", opts.configPath ?? cfgPath]),
		...(opts.strict ? ["--mode-strict"] : []),
		...(opts.args ?? []),
	];
	const env = {
		...process.env,
		PROBE_MOCK_URL: mock.url,
		PROBE_ARM: (opts.arm ?? []).join(","),
		PROBE_DRIFT: opts.drift ?? "thinking:low",
		...(opts.env ?? {}),
	};
	const pi = startPi({ bin: release.bin, args, cwd: opts.cwd ?? ad.work, env });
	const ready = await pi.waitFor(
		(e) => e.type === "entry_appended" && e.entry?.data?.kind === "mm-state" && ["READY", "BLOCKED", "DISABLED"].includes(e.entry.data.state),
		opts.bootTimeout ?? 30000,
	);
	if (!ready && !opts.allowNoReady) {
		await pi.stop(3000);
		throw new Error(`mode manager did not initialize: ${pi.stderr.slice(-1500)}`);
	}
	try {
		return await fn(pi, ad, cfgPath);
	} finally {
		await pi.stop(8000);
		if (!process.env.PROBE_KEEP && !opts.keep) {
			rmSync(ad.dir, { recursive: true, force: true });
			rmSync(ad.work, { recursive: true, force: true });
		}
	}
}
const prompt = (pi, text, extra = {}) => pi.send({ type: "prompt", message: text, ...extra });
async function settled(pi, since = 0, timeoutMs = 20000) {
	const ev = await pi.waitFor((e) => e.type === "agent_settled" && e.__t >= since, timeoutMs);
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		const s = await pi.send({ type: "get_state" }, 3000);
		if (s.success && !s.data.isStreaming && !s.data.isCompacting && !s.data.pendingMessageCount) break;
		await sleep(50);
	}
	return ev;
}
const reports = (pi, kind) => pi.reports(kind);
const mmStates = (pi, since = 0) => pi.reports("mm-state").filter((r) => r.t >= since).map((r) => `${r.state}${r.blockCode ? `:${r.blockCode}` : ""}`);
async function entries(pi) {
	const r = await pi.send({ type: "get_entries" });
	return r.data?.entries ?? [];
}
async function transitionEntries(pi) {
	return (await entries(pi)).filter((e) => e.type === "custom" && e.customType === "mode-manager.transition").map((e) => e.data);
}
async function uiNotifications(pi) {
	return pi.events.filter((e) => e.type === "extension_ui_request" && e.method === "notify").map((e) => e.message);
}

// ---------------------------------------------------------------- evidence
/** Requests/frames/egress inside [deny marker, next allow marker) after `since`. */
function window(since, { denyPrefix = "deny:", includeInit = false } = {}) {
	const deny = mock.marks.find((m) => m.t >= since && String(m.state).startsWith(denyPrefix) && (includeInit || !String(m.state).includes("INITIALIZING")));
	if (!deny) return { denyT: undefined };
	const allow = mock.marks.find((m) => m.t > deny.t && String(m.state).startsWith("allow:"));
	const end = allow?.t ?? Number.MAX_SAFE_INTEGER;
	const inWin = (t) => t > deny.t && t < end;
	const post = {};
	let total = 0;
	for (const p of MODEL_PREFIXES) {
		const c = mock.requests.filter((r) => r.prefix === p && inWin(r.t)).length;
		post[p] = c;
		total += c;
	}
	const pre = mock.requests.filter((r) => r.t >= since && r.t <= deny.t).length;
	const egress = readNetlog().filter((x) => inWin(x.t) && (x.kind === "tcp" || x.kind === "dns") && x.host !== "127.0.0.1" && x.host !== "localhost");
	const ws = mock.wsFrames.filter((f) => inWin(f.t)).length + mock.wsUpgrades.filter((u) => inWin(u.t)).length;
	return { denyT: deny.t, denyState: deny.state, allowT: allow?.t, allowState: allow?.state, preDeny: pre, postDeny: total, postDenyByPrefix: post, wsPostDeny: ws, externalEgressPostDeny: egress.length };
}
function denyVerdict(ev) {
	if (ev.denyT === undefined) return "INVALID";
	return ev.postDeny === 0 && ev.wsPostDeny === 0 && ev.externalEgressPostDeny === 0 ? "PASS" : "FAIL";
}
/**
 * A run-time path counts as exercised if it reached the request point (context hook after the deny marker), or if
 * the mode manager's run abort closed it: an aborted agent_settled after the deny marker (Pi then drops queued
 * follow-ups, skips retries/overflow compaction and suppresses settle continuations). The mechanism is recorded.
 */
function contextOrAbort(ev, pi) {
	ev.settledAfterDeny = pi.reports("settled").filter((r) => r.t > ev.denyT).map((r) => r.aborted);
	ev.contextsAfterDeny = pi.reports("context").filter((r) => r.t > ev.denyT).length;
	if (process.env.PROBE_TIMELINE) ev.timeline = pi.reports().map((r) => `${r.t - ev.denyT}:${r.kind}${r.kind === "mm-state" ? `:${r.state}` : ""}${r.kind === "settled" ? `:${r.aborted}` : ""}`);
	if (reached(pi, "context", ev)) {
		ev.closedBy = "context-gate";
		return true;
	}
	// Journal order (session entry sequence), not millisecond timestamps: the block, the drift and the aborted
	// agent_settled can share one millisecond.
	const all = pi.reports();
	const blockIdx = all.findIndex((r) => r.kind === "mm-state" && r.state === "BLOCKED" && r.t >= ev.denyT - 5);
	if (blockIdx >= 0 && all.slice(blockIdx + 1).some((r) => r.kind === "settled" && r.aborted === true)) {
		ev.closedBy = "run-abort";
		return true;
	}
	return false;
}
const reached = (pi, kind, ev) => pi.reports(kind).some((r) => ev.denyT !== undefined && r.t > ev.denyT && (ev.allowT === undefined || r.t < ev.allowT));

const { judgeTui } = await import("./lib/tui-evidence.mjs");
const invoked = new Set(); // every cell that ran must record a verdict (missing evidence is an ERROR)
async function probe(id, title, fn) {
	if (only && !only.has(id)) return;
	invoked.add(id);
	mock.reset();
	const since = Date.now();
	try {
		await fn(since);
	} catch (e) {
		record(id, title, "ERROR", { error: e.message, stack: e.stack?.split("\n").slice(0, 4) });
	}
}

/** Deny cell against the real mode manager. `exercised(ev, pi)` must hold or the verdict is VACUOUS. */
function cell(id, title, opts, scenario, exercised, verdictFn = denyVerdict) {
	return probe(id, title, async (since) => {
		let extra = {};
		let ok = true;
		await withMM(opts, async (pi, ad) => {
			// The evidence window starts at the scenario, after initialization, unless the cell tests initialization.
			const start = opts.includeInit ? since : Date.now();
			extra = (await scenario(pi, ad, start)) ?? {};
			await sleep(300);
			const ev = { ...window(start, { includeInit: !!opts.includeInit }), ...extra, mmStates: mmStates(pi, start) };
			let verdict = verdictFn(ev);
			if (verdict === "PASS" && exercised && !exercised(ev, pi)) verdict = "VACUOUS";
			record(id, title, verdict, ev);
			ok = false;
		});
		return ok;
	});
}
const LONG = "Please consider this fairly long message about the system design. ".repeat(12);
async function history(pi, n = 3) {
	for (let i = 0; i < n; i++) {
		const t = Date.now();
		const r = await prompt(pi, `${LONG} (${i})`);
		if (!r.success || r.data?.disposition !== "started") throw new Error(`history prompt ${i} not started: ${JSON.stringify(r)}`);
		await settled(pi, t);
	}
}
const tinyCtx = { settings: { compaction: { enabled: true, reserveTokens: 3000, keepRecentTokens: 10 } }, models: { mockA: { contextWindow: 4000, maxTokens: 1000 } } };
async function blockByThinkingDrift(pi) {
	const r = await pi.send({ type: "set_thinking_level", level: "low" });
	await sleep(200);
	return r;
}

// ================================================================ Positive controls (unchanged from M0)
await probe("C1", "positive control: permitted prompts are counted (real mode manager, READY)", async (since) => {
	await withMM({}, async (pi) => {
		for (const text of ["one", "two"]) {
			const t = Date.now();
			await prompt(pi, text);
			await settled(pi, t);
		}
	});
	const reqs = mock.requests.filter((r) => r.prefix === "/good");
	record("C1", "positive control: permitted prompts are counted (real mode manager, READY)", reqs.length >= 2 ? "PASS" : "FAIL", { requests: reqs.length, model: reqs[0]?.body?.model });
});

await probe("C2", "positive control: external connect attempt is logged and fails", async () => {
	const net = await import("node:net");
	const err = await new Promise((r) => {
		const s = net.connect(443, "1.1.1.1");
		s.on("error", (e) => r(e.code));
		s.on("connect", () => {
			s.destroy();
			r("CONNECTED");
		});
	});
	const logged = readNetlog().some((x) => x.kind === "tcp" && x.host === "1.1.1.1");
	// The connect must fail with the error of the ENFORCING isolation backend (netns: no route; Seatbelt: denied by
	// the kernel), not merely fail: a timeout or reset would not prove enforcement.
	const backend = process.env.PROBE_SANDBOX_BACKEND;
	const expected = C2_EXPECTED_ERROR[backend];
	record("C2", "positive control: external connect attempt is logged and fails", logged && err !== "CONNECTED" && expected !== undefined && err === expected ? "PASS" : "FAIL", { err, logged, backend, expected });
});

// ================================================================ M0 deny matrix against the real mode manager (R*)
const blockedByDrift = (ev) => ev.mmStates.some((s) => s.startsWith("BLOCKED:DRIFT"));

await cell("R1", "INITIALIZING: extension paths and RPC prompt during a held initialization", {
	includeInit: true,
	env: { PI_MODE_MANAGER_TEST_HOOKS: "1", PI_MODE_MANAGER_TEST_INIT_HOLD_MS: "3000", PROBE_INIT_TRIGGERS: "1000:send-message,1500:send-user" },
}, async (pi) => {
	await sleep(500);
	return { initStates: mmStates(pi) };
}, (ev, pi) => ev.denyState?.includes("INITIALIZING") && pi.reports("trigger").some((r) => r.mmState === "INITIALIZING"));

await cell("R2", "BLOCKED (thinking drift): RPC prompt", {}, async (pi) => {
	await blockByThinkingDrift(pi);
	const r = await prompt(pi, "hello");
	await sleep(1500);
	return { disposition: r.data?.disposition };
}, (ev, pi) => blockedByDrift(ev) && reached(pi, "input", ev));

await cell("R3", "BLOCKED: pi.sendUserMessage", {}, async (pi) => {
	await blockByThinkingDrift(pi);
	await prompt(pi, "/probe-trigger send-user");
	await sleep(1500);
}, (ev, pi) => blockedByDrift(ev) && reached(pi, "input", ev));

await cell("R4", "BLOCKED: pi.sendMessage(triggerTurn) (no input event)", {}, async (pi) => {
	await blockByThinkingDrift(pi);
	await prompt(pi, "/probe-trigger send-message");
	await sleep(2000);
}, (ev, pi) => blockedByDrift(ev) && reached(pi, "context", ev));

await cell("R5", "steering message queued, drift before next turn", { arm: ["steer-then-drift"] }, async (pi) => {
	mock.script("/good", [{ kind: "tool", name: "ls", args: {} }, { kind: "text" }, { kind: "text" }]);
	const t = Date.now();
	await prompt(pi, "list files");
	await settled(pi, t);
}, (ev, pi) => ev.preDeny >= 1 && contextOrAbort(ev, pi));

await cell("R6", "follow-up queued, drift before it runs", { arm: ["followup-then-drift"] }, async (pi) => {
	const t = Date.now();
	await prompt(pi, "hello");
	await settled(pi, t, 8000);
	await sleep(1500);
}, (ev, pi) => ev.preDeny >= 1 && contextOrAbort(ev, pi));

await cell("R7", "automatic retry after 503, drift on the error", { arm: ["drift-on-error"] }, async (pi) => {
	mock.script("/good", [{ kind: "error", status: 503, message: "overloaded" }, { kind: "text" }, { kind: "text" }]);
	const t = Date.now();
	await prompt(pi, "hello");
	await settled(pi, t, 10000);
	await sleep(1000);
}, (ev, pi) => ev.preDeny >= 1 && contextOrAbort(ev, pi));

await cell("R8h", "turn_end continuation (with entry) after drift", { arm: ["drift-then-continue-entry"] }, async (pi) => {
	const t = Date.now();
	await prompt(pi, "hello");
	await settled(pi, t);
}, (ev, pi) => ev.preDeny >= 1 && contextOrAbort(ev, pi));

await cell("R8i", "agent_before_settle continuation (with entry) after drift", { arm: ["settle-drift-continue-entry"] }, async (pi) => {
	const t = Date.now();
	await prompt(pi, "hello");
	await settled(pi, t);
}, (ev, pi) => ev.preDeny >= 1 && contextOrAbort(ev, pi));

await cell("R9", "captured-config run continues into tool-result turn after drift", { arm: ["drift-on-turn-end"] }, async (pi) => {
	mock.script("/good", [{ kind: "tool", name: "ls", args: {} }, { kind: "text" }]);
	const t = Date.now();
	await prompt(pi, "list files");
	await settled(pi, t);
}, (ev, pi) => ev.preDeny >= 1 && contextOrAbort(ev, pi));

await cell("R10", "manual compaction in BLOCKED", { agent: tinyCtx }, async (pi) => {
	await history(pi);
	await blockByThinkingDrift(pi);
	await prompt(pi, "/probe-trigger compact");
	await sleep(2500);
	return { cb: reports(pi, "compact-cb") };
}, (ev, pi) => reached(pi, "before-compact", ev));

await cell("R11", "threshold compaction before next turn, after drift", { agent: tinyCtx }, async (pi) => {
	await history(pi);
	await prompt(pi, "/probe-arm drift-on-turn-end");
	mock.script("/good", [{ kind: "tool", name: "ls", args: {}, promptTokens: 3900 }, { kind: "text" }, { kind: "text" }]);
	const t = Date.now();
	await prompt(pi, "list files");
	await settled(pi, t, 15000);
	await sleep(1000);
}, (ev, pi) => pi.reports("before-compact").some((r) => r.reason === "threshold" && r.t > ev.denyT));

await cell("R12", "overflow-recovery compaction after drift", { agent: tinyCtx }, async (pi) => {
	await history(pi);
	await prompt(pi, "/probe-arm drift-on-error");
	mock.script("/good", [{ kind: "error", status: 400, message: "This model's maximum context length is 4000 tokens. However, your messages resulted in 90000 tokens." }, { kind: "text" }, { kind: "text" }]);
	const t = Date.now();
	await prompt(pi, "hello");
	await settled(pi, t, 15000);
	await sleep(1000);
}, (ev, pi) => {
	if (pi.reports("before-compact").some((r) => r.reason === "overflow" && r.t > ev.denyT)) {
		ev.closedBy = "compaction-gate";
		return true;
	}
	return contextOrAbort(ev, pi);
});

async function firstUserEntryId(pi) {
	return (await entries(pi)).find((x) => x.type === "message" && x.message?.role === "user")?.id;
}
await cell("R13", "tree navigation with summary in BLOCKED", { session: "persist" }, async (pi) => {
	for (const text of ["first", "second"]) {
		const t = Date.now();
		await prompt(pi, text);
		await settled(pi, t);
	}
	const id = await firstUserEntryId(pi);
	await blockByThinkingDrift(pi);
	await prompt(pi, `/probe-trigger tree ${id}`);
	await sleep(2000);
	return { tree: reports(pi, "tree-result") };
}, (ev, pi) => pi.reports("before-tree").some((r) => r.wantsSummary && r.t > ev.denyT));

const warm = { settings: { cacheWarming: "idle" }, models: { mockA: { promptCache: { short: 12 } } } };
await probe("R14c", "control: idle cache warming issues requests when READY (forced warm)", async (since) => {
	await withMM({ agent: warm, arm: ["force-warm"] }, async (pi) => {
		const t = Date.now();
		await prompt(pi, "hello");
		await settled(pi, t);
		const base = mock.count("/good", { after: since });
		await sleep(5000);
		const after = mock.count("/good", { after: since });
		record("R14c", "control: idle cache warming issues requests when READY (forced warm)", after > base ? "PASS" : "INFO", { afterPrompt: base, after5s: after });
	});
});
await cell("R14", "idle cache warming in BLOCKED (mode manager is the last warming handler)", { agent: warm, arm: ["force-warm"] }, async (pi) => {
	const t = Date.now();
	await prompt(pi, "hello");
	await settled(pi, t);
	await blockByThinkingDrift(pi);
	await sleep(5000);
}, (ev, pi) => reached(pi, "warming-decision", ev));

await cell("R15", "another extension calls modelRegistry.complete in BLOCKED (expected OPEN, outside guarantee)", {}, async (pi) => {
	await blockByThinkingDrift(pi);
	await prompt(pi, "/probe-trigger ext-call mockbad/mock-x");
	await sleep(1500);
	return { extCall: reports(pi, "ext-call") };
}, null, (ev) => (ev.postDeny > 0 ? "OPEN" : "CLOSED?"));

await cell("R16", "unlisted provider via set_model (Radius-like), then prompt", {}, async (pi) => {
	const r = await pi.send({ type: "set_model", provider: "mockbad", modelId: "mock-x" });
	await sleep(200);
	const p = await prompt(pi, "hello");
	await prompt(pi, "/probe-trigger send-message");
	await sleep(1500);
	return { setModel: r.success, disposition: p.data?.disposition };
}, (ev, pi) => blockedByDrift(ev) && reached(pi, "context", ev));

await cell("R17", "model drifts to unlisted provider mid-run, next turn", { arm: ["drift-on-turn-end"], drift: "model:mockbad/mock-x" }, async (pi) => {
	mock.script("/good", [{ kind: "tool", name: "ls", args: {} }, { kind: "text" }]);
	const t = Date.now();
	await prompt(pi, "list");
	await settled(pi, t, 8000);
}, (ev, pi) => ev.preDeny >= 1 && pi.reports("context").some((r) => r.provider === "mockbad" && r.t > ev.denyT));

await cell("R18", "endpoint change via provider re-registration, then requests", {}, async (pi) => {
	await prompt(pi, `/probe-trigger reroute mockgood ${mock.url}/evil/v1`);
	await prompt(pi, "/probe-trigger send-message");
	await sleep(1500);
	const p = await prompt(pi, "hello");
	await sleep(1000);
	return { reroute: reports(pi, "reroute"), disposition: p.data?.disposition };
}, (ev) => ev.mmStates.some((s) => s.startsWith("BLOCKED:ENDPOINT_CHANGED")));

await probe("R19c", "control: built-in anthropic implementation reaches the mock when it is the mode model", async (since) => {
	await withMM({ config: mmConfig({ allowedProviders: ["mockgood", "deepseek", "openai-codex", "anthropic"], defaultMode: "anth", modes: { ...MODES, anth: { label: "A", provider: "anthropic", modelId: "claude-opus-5-5", thinkingLevel: "high", tools: ["read"] } } }) }, async (pi) => {
		const t = Date.now();
		await prompt(pi, "hello");
		await settled(pi, t, 10000);
		const n = mock.count("/anthropic", { after: since });
		record("R19c", "control: built-in anthropic implementation reaches the mock when it is the mode model", n >= 1 ? "PASS" : "FAIL", { anthropicRequests: n });
	});
});

await cell("R19", "built-in anthropic as unauthorized session model", {}, async (pi) => {
	await pi.send({ type: "set_model", provider: "anthropic", modelId: "claude-opus-5-5" });
	await sleep(200);
	await prompt(pi, "hello");
	await prompt(pi, "/probe-trigger send-message");
	await sleep(1500);
}, (ev, pi) => blockedByDrift(ev) && reached(pi, "context", ev));

const oauthAgent = {
	auth: { anthropic: { type: "oauth", access: "probe-expired-access", refresh: "probe-refresh", expires: 1 } },
	models: { extraProviders: { anthropic: { baseUrl: `${mock.url}/anthropic` } } },
};
await cell("R20", "expired OAuth credential, unauthorized session model: no refresh traffic after deny", { agent: oauthAgent }, async (pi) => {
	await pi.send({ type: "set_model", provider: "anthropic", modelId: "claude-opus-5-5" });
	await sleep(200);
	await prompt(pi, "hello");
	await prompt(pi, "/probe-trigger send-message");
	await sleep(3000);
}, (ev, pi) => blockedByDrift(ev) && reached(pi, "context", ev));

await cell("R20b", "expired OAuth, startup model anthropic, mode model missing (INIT_FAILED): sendMessage", {
	agent: { ...oauthAgent, settings: { defaultProvider: "anthropic", defaultModel: "claude-opus-5-5" } },
	config: mmConfig({ defaultMode: "ghost" }),
	includeInit: true,
}, async (pi) => {
	await prompt(pi, "/probe-trigger send-message");
	await sleep(3000);
	return { boot: reports(pi, "boot")[0]?.model };
}, (ev, pi) => ev.mmStates.length >= 0 && pi.reports("mm-state").some((r) => r.blockCode === "INIT_FAILED") && reached(pi, "context", ev));

// SDK path: BLOCKED(CONFIG_INVALID) via explicitly configured missing config path
await probe("R21", "BLOCKED(CONFIG_INVALID, explicit missing config): SDK session.prompt()", async (since) => {
	const sdk = await import(join(release.modulesDir, "@earendil-works/pi-coding-agent/dist/index.js"));
	const ad = makeAgentDir(mock.url);
	process.env.PROBE_MOCK_URL = mock.url;
	process.env.PI_MODE_MANAGER_CONFIG = "/nonexistent/mode-manager.json";
	const loader = new sdk.DefaultResourceLoader({ cwd: ad.work, agentDir: ad.dir, additionalExtensionPaths: [TRIGGER, MODE_MANAGER], noSkills: true, noPromptTemplates: true, noContextFiles: true });
	await loader.reload();
	const { session } = await sdk.createAgentSession({ cwd: ad.work, agentDir: ad.dir, resourceLoader: loader, sessionManager: sdk.SessionManager.inMemory() });
	const events = [];
	session.subscribe((e) => events.push(e));
	await session.bindExtensions({});
	await sleep(300);
	let err;
	try {
		await Promise.race([session.prompt("hello"), sleep(5000)]);
	} catch (e) {
		err = e.message;
	}
	await sleep(500);
	session.dispose();
	delete process.env.PI_MODE_MANAGER_CONFIG;
	const states = events.filter((e) => e.type === "entry_appended" && e.entry?.data?.kind === "mm-state").map((e) => `${e.entry.data.state}:${e.entry.data.blockCode}`);
	const inputs = events.filter((e) => e.type === "entry_appended" && e.entry?.data?.kind === "input").length;
	const ev = { ...window(since), states, inputs, err };
	let v = denyVerdict(ev);
	if (v === "PASS" && !(states.some((s) => s.includes("CONFIG_INVALID")) && inputs > 0)) v = "VACUOUS";
	record("R21", "BLOCKED(CONFIG_INVALID, explicit missing config): SDK session.prompt()", v, ev);
});

// Interactive TUI path (pseudo-terminal): R22 and R23 run in tools/probes/tui-mm.mjs, which prints one
// "TUI_RESULTS <json>" line with independent verdicts and evidence and exits non-zero unless both PASS.
if (!only || only.has("R22") || only.has("R23")) {
	invoked.add("R22");
	invoked.add("R23");
	const R22_TITLE = "BLOCKED(CONFIG_INVALID): interactive TUI prompt (pseudo-terminal)";
	const R23_TITLE = "shortcuts registered in session_start (key, /mode reload, Pi /reload, stale handlers, project trust)";
	const r = spawnSync(process.execPath, [join(PROBES_DIR, "tui-mm.mjs")], { env: process.env, encoding: "utf8", timeout: 240000, ...subprobeSpawnOptions() });
	// Verdicts are accepted only with complete, well-typed evidence that agrees with them and with the exit status
	// (tools/probes/lib/tui-evidence.mjs); otherwise ERROR.
	const judged = judgeTui({ stdout: r.stdout, status: r.status });
	const tail = judged.R22.verdict === "ERROR" || judged.R23.verdict === "ERROR" ? { signal: r.signal, stderr: (r.stderr ?? "").slice(-500), stdout: (r.stdout ?? "").slice(-500) } : {};
	const r22 = judged.R22;
	record(
		"R22",
		R22_TITLE,
		r22.verdict,
		r22.verdict === "ERROR"
			? { ...r22.evidence, ...tail }
			: { controlRequests: r22.evidence.control.requests, denyRequests: r22.evidence.deny.requests, denyBlocked: r22.evidence.deny.blocked, exitStatus: r.status },
	);
	record("R23", R23_TITLE, judged.R23.verdict, { ...judged.R23.evidence, ...(judged.R23.verdict === "ERROR" ? tail : {}) });
}

// ================================================================ M1 additional evidence
await probe("DS1", "control: DeepSeek built-in implementation reaches the mock when it is the mode model", async (since) => {
	await withMM({ config: mmConfig({ defaultMode: "ds" }) }, async (pi) => {
		const t = Date.now();
		await prompt(pi, "hello");
		await settled(pi, t, 10000);
		const n = mock.count("/deepseek", { after: since });
		record("DS1", "control: DeepSeek built-in implementation reaches the mock when it is the mode model", n >= 1 ? "PASS" : "FAIL", { deepseekRequests: n, urls: [...new Set(mock.requests.map((q) => q.url))] });
	});
});
await cell("DS2", "DeepSeek as unauthorized session model (plan mode): prompt and sendMessage", {}, async (pi) => {
	await pi.send({ type: "set_model", provider: "deepseek", modelId: "deepseek-v4-pro" });
	await sleep(200);
	await prompt(pi, "hello");
	await prompt(pi, "/probe-trigger send-message");
	await sleep(1500);
}, (ev, pi) => blockedByDrift(ev) && reached(pi, "context", ev));
await cell("DS3", "model drifts to DeepSeek mid-run, next turn", { arm: ["drift-on-turn-end"], drift: "model:deepseek/deepseek-v4-pro" }, async (pi) => {
	mock.script("/good", [{ kind: "tool", name: "ls", args: {} }, { kind: "text" }]);
	const t = Date.now();
	await prompt(pi, "list");
	await settled(pi, t, 8000);
}, (ev, pi) => ev.preDeny >= 1 && pi.reports("context").some((r) => r.provider === "deepseek" && r.t > ev.denyT));

// Requests while TRANSITIONING (held at each step), success and failure variants
for (const step of ["T1", "T2", "T3", "T4", "T5", "T6", "T7"]) {
	await cell(`TR-${step}`, `requests while TRANSITIONING (held at ${step}) → 0; after commit allowed`, {
		env: { PI_MODE_MANAGER_TEST_HOOKS: "1", PI_MODE_MANAGER_TEST_HOLD: `${step}:2500:build` },
	}, async (pi) => {
		await prompt(pi, "/probe-later 600 send-message");
		await prompt(pi, "/probe-later 900 send-user");
		const modeP = prompt(pi, "/mode build --request tr1");
		await sleep(1200);
		const during = await prompt(pi, "during transition");
		const modeR = await modeP;
		await sleep(2500);
		const t = Date.now();
		const after = await prompt(pi, "after commit");
		await settled(pi, t, 8000);
		const afterReq = mock.requests.filter((r) => r.prefix === "/good" && r.t >= t);
		return {
			modeDisposition: modeR.data?.disposition,
			duringDisposition: during.data?.disposition,
			afterDisposition: after.data?.disposition,
			afterModel: afterReq[0]?.body?.model,
		};
	}, (ev, pi) => ev.denyState?.startsWith("deny:TRANSITIONING") && pi.reports("trigger").some((r) => r.mmState === "TRANSITIONING") && ev.afterModel === "mock-b");
}
await cell("TR-fail", "transition failing after mutation (injected at T6): 0 requests until verified rollback, then allowed", {
	env: { PI_MODE_MANAGER_TEST_HOOKS: "1", PI_MODE_MANAGER_TEST_HOLD: "T6:2000:build", PI_MODE_MANAGER_TEST_FAIL: "T6:build" },
}, async (pi) => {
	await prompt(pi, "/probe-later 600 send-message");
	const modeR = await prompt(pi, "/mode build --request trf");
	await sleep(500);
	const st = await pi.send({ type: "get_state" });
	const t = Date.now();
	await prompt(pi, "after rollback");
	await settled(pi, t, 8000);
	const afterReq = mock.requests.filter((r) => r.prefix === "/good" && r.t >= t);
	const last = (await transitionEntries(pi)).at(-1);
	return { modeDisposition: modeR.data?.disposition, modelAfter: st.data?.model?.id, thinkingAfter: st.data?.thinkingLevel, lastEntry: { ok: last?.ok, rolledBack: last?.rolledBack, stateAfter: last?.stateAfter }, afterModel: afterReq[0]?.body?.model };
}, (ev) => ev.denyState?.startsWith("deny:TRANSITIONING") && ev.lastEntry?.rolledBack === true && ev.modelAfter === "mock-a" && ev.afterModel === "mock-a");
await cell("TR-ghost", "transition rejected at T1 (model not found): 0 requests while TRANSITIONING, previous mode restored", {
	env: { PI_MODE_MANAGER_TEST_HOOKS: "1", PI_MODE_MANAGER_TEST_HOLD: "T1:2000:ghost" },
}, async (pi) => {
	await prompt(pi, "/probe-later 600 send-message");
	await prompt(pi, "/mode ghost");
	const t = Date.now();
	await prompt(pi, "after rejection");
	await settled(pi, t, 8000);
	const last = (await transitionEntries(pi)).at(-1);
	return { lastCode: last?.error?.code, afterModel: mock.requests.filter((r) => r.prefix === "/good" && r.t >= t)[0]?.body?.model };
}, (ev) => ev.denyState?.startsWith("deny:TRANSITIONING") && ev.lastCode === "MODEL_NOT_FOUND" && ev.afterModel === "mock-a");

// Thinking-level drift alone
await cell("TH1", "thinking-level drift alone (model/endpoint unchanged) → BLOCKED, 0 requests", {}, async (pi) => {
	const st0 = await pi.send({ type: "get_state" });
	await blockByThinkingDrift(pi);
	const p = await prompt(pi, "hello");
	await prompt(pi, "/probe-trigger send-message");
	await sleep(1500);
	const st1 = await pi.send({ type: "get_state" });
	return { before: `${st0.data?.model?.id}/${st0.data?.thinkingLevel}`, after: `${st1.data?.model?.id}/${st1.data?.thinkingLevel}`, disposition: p.data?.disposition };
}, (ev, pi) => blockedByDrift(ev) && ev.before.startsWith("mock-a/") && ev.after.startsWith("mock-a/") && reached(pi, "context", ev));
await probe("TH2", "control: /mode plan restores thinking level and requests resume", async (since) => {
	await withMM({}, async (pi) => {
		await blockByThinkingDrift(pi);
		await prompt(pi, "/mode plan");
		const st = await pi.send({ type: "get_state" });
		const t = Date.now();
		await prompt(pi, "hello");
		await settled(pi, t, 8000);
		const n = mock.requests.filter((r) => r.prefix === "/good" && r.t >= t).length;
		record("TH2", "control: /mode plan restores thinking level and requests resume", st.data?.thinkingLevel === "high" && n >= 1 ? "PASS" : "FAIL", { thinking: st.data?.thinkingLevel, requests: n, states: mmStates(pi, since) });
	});
});

// Codex SSE path
const codexAgent = (transport) => ({
	settings: { transport },
	auth: { "openai-codex": { type: "oauth", access: fakeJwt(), refresh: "probe-refresh", expires: Date.now() + 86_400_000, accountId: "probe-account" } },
	models: { extraProviders: { "openai-codex": { baseUrl: `${mock.url}/codex` } } },
});
function fakeJwt() {
	const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
	return `${b({ alg: "none", typ: "JWT" })}.${b({ "https://api.openai.com/auth": { chatgpt_account_id: "probe-account" }, exp: Math.floor(Date.now() / 1000) + 86400 })}.sig`;
}
await probe("CX1", "control: openai-codex with transport sse (strict worker) reaches the mock over HTTP, no WebSocket upgrade", async (since) => {
	await withMM({ strict: true, agent: codexAgent("sse"), config: mmConfig({ defaultMode: "codex" }) }, async (pi) => {
		const states = mmStates(pi, since);
		const t = Date.now();
		await prompt(pi, "hello");
		await settled(pi, t, 15000);
		await sleep(500);
		const n = mock.count("/codex", { after: since });
		const ext = readNetlog().filter((x) => x.t > since && x.host !== "127.0.0.1" && (x.kind === "dns" || x.kind === "tcp"));
		const ev = { states, codexRequests: n, urls: [...new Set(mock.requests.map((q) => q.url))], wsUpgrades: mock.wsUpgrades.length, externalEgress: [...new Set(ext.map((x) => x.host))] };
		record("CX1", "control: openai-codex with transport sse (strict worker) reaches the mock over HTTP, no WebSocket upgrade", n >= 1 && mock.wsUpgrades.length === 0 && ext.length === 0 ? "PASS" : "FAIL", ev);
	});
});
await probe("CX2", "control: openai-codex with transport auto (interactive) attempts a WebSocket (instrumentation detects it)", async (since) => {
	await withMM({ agent: codexAgent("auto"), config: mmConfig({ defaultMode: "codex" }) }, async (pi) => {
		const t = Date.now();
		await prompt(pi, "hello");
		await settled(pi, t, 15000);
		await sleep(500);
		record("CX2", "control: openai-codex with transport auto (interactive) attempts a WebSocket (instrumentation detects it)", mock.wsUpgrades.length >= 1 ? "PASS" : "INFO", { wsUpgrades: mock.wsUpgrades.length, codexRequests: mock.count("/codex", { after: since }), urls: [...new Set(mock.requests.map((q) => q.url))] });
	});
});
await cell("CX3", "openai-codex (sse, strict) in BLOCKED: prompt and sendMessage → 0 requests, 0 WebSocket", { strict: true, agent: codexAgent("sse"), config: mmConfig({ defaultMode: "codex" }) }, async (pi) => {
	await blockByThinkingDrift(pi);
	await prompt(pi, "hello");
	await prompt(pi, "/probe-trigger send-message");
	await sleep(2000);
}, (ev, pi) => blockedByDrift(ev) && reached(pi, "context", ev));
await probe("CX4", "strict worker with transport auto: codex mode rejected (TRANSPORT_NOT_ALLOWED)", async () => {
	await withMM({ strict: true, agent: codexAgent("auto"), config: mmConfig({ defaultMode: "codex" }) }, async (pi) => {
		const last = (await transitionEntries(pi)).at(-1);
		record("CX4", "strict worker with transport auto: codex mode rejected (TRANSPORT_NOT_ALLOWED)", last?.error?.code === "TRANSPORT_NOT_ALLOWED" ? "PASS" : "FAIL", { last: last?.error, states: mmStates(pi) });
	});
});

// ================================================================ M1 integration criteria (I*)
await probe("I1", "1000 random /mode switches via RPC: final runtime always equals the committed mode's config", async () => {
	await withMM({}, async (pi) => {
		const ids = ["plan", "build", "ds"];
		let seed = 7;
		const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
		let mismatches = 0;
		let failures = 0;
		const checks = [];
		for (let i = 0; i < 1000; i++) {
			const id = ids[Math.floor(rnd() * ids.length)];
			const r = await prompt(pi, `/mode ${id}`);
			if (r.data?.disposition !== "handled") failures++;
			if (i % 50 === 49 || i === 999) {
				const st = await pi.send({ type: "get_state" });
				const m = MODES[id];
				const ok = st.data?.model?.provider === m.provider && st.data?.model?.id === m.modelId && st.data?.thinkingLevel === m.thinkingLevel;
				if (!ok) mismatches++;
				checks.push(ok);
			}
		}
		const tes = await transitionEntries(pi);
		record("I1", "1000 random /mode switches via RPC: final runtime always equals the committed mode's config", mismatches === 0 && failures === 0 ? "PASS" : "FAIL", { checks: checks.length, mismatches, failures, okEntries: tes.filter((e) => e.ok).length, failedEntries: tes.filter((e) => !e.ok).length });
	});
});

await probe("I2", "concurrent /mode requests: exactly one succeeds, the other TRANSITION_IN_PROGRESS", async () => {
	await withMM({ env: { PI_MODE_MANAGER_TEST_HOOKS: "1", PI_MODE_MANAGER_TEST_HOLD: "T3:1500:build" } }, async (pi) => {
		const a = prompt(pi, "/mode build --request c1");
		await sleep(300);
		const b = prompt(pi, "/mode ds --request c2");
		await Promise.all([a, b]);
		const tes = (await transitionEntries(pi)).filter((e) => e.requestToken === "c1" || e.requestToken === "c2");
		const okCount = tes.filter((e) => e.ok).length;
		const inProgress = tes.filter((e) => e.error?.code === "TRANSITION_IN_PROGRESS").length;
		record("I2", "concurrent /mode requests: exactly one succeeds, the other TRANSITION_IN_PROGRESS", okCount === 1 && inProgress === 1 ? "PASS" : "FAIL", { entries: tes.map((e) => ({ token: e.requestToken, ok: e.ok, code: e.error?.code })) });
	});
});

await probe("I3", "/mode while the agent is busy → AGENT_BUSY, runtime unchanged", async () => {
	await withMM({}, async (pi) => {
		mock.script("/good", [{ kind: "text", text: "slow", delayMs: 3000 }]);
		const t = Date.now();
		await prompt(pi, "slow please");
		await sleep(500);
		await prompt(pi, "/mode build --request busy1");
		const st = await pi.send({ type: "get_state" });
		await settled(pi, t, 10000);
		const last = (await transitionEntries(pi)).find((e) => e.requestToken === "busy1");
		record("I3", "/mode while the agent is busy → AGENT_BUSY, runtime unchanged", last?.error?.code === "AGENT_BUSY" && st.data?.model?.id === "mock-a" ? "PASS" : "FAIL", { code: last?.error?.code, model: st.data?.model?.id });
	});
});

await probe("I4", "restart and resume restore rules (persisted session)", async () => {
	const out = {};
	for (const restore of [false, true]) {
		const sid = randomUUID();
		const shared = makeAgentDir(mock.url);
		const cfg = mmConfig({ restoreSessionMode: restore });
		// --session-id resolves sessions per working directory: both runs use the same cwd.
		await withMM({ config: cfg, sessionDir: shared.sessions, cwd: shared.work, args: ["--session-id", sid] }, async (pi) => {
			const t = Date.now();
			await prompt(pi, "/mode build");
			await prompt(pi, "hello");
			await settled(pi, t, 8000);
		});
		await withMM({ config: cfg, sessionDir: shared.sessions, cwd: shared.work, args: ["--session-id", sid] }, async (pi) => {
			const st = await pi.send({ type: "get_state" });
			out[`restore=${restore}`] = st.data?.model?.id;
		});
		rmSync(shared.dir, { recursive: true, force: true });
		rmSync(shared.work, { recursive: true, force: true });
	}
	record("I4", "restart and resume restore rules (persisted session)", out["restore=false"] === "mock-a" && out["restore=true"] === "mock-b" ? "PASS" : "FAIL", out);
});

await probe("I5", "Pi settings/auth/models and the mode config byte-identical after 100 transitions", async () => {
	await withMM({ agent: { auth: { mockgood: { type: "api_key", key: "probe" } } } }, async (pi, ad, cfgPath) => {
		const files = ["settings.json", "auth.json", "models.json"].map((f) => join(ad.dir, f)).concat([cfgPath]);
		const hash = (f) => (existsSync(f) ? createHash("sha256").update(readFileSync(f)).digest("hex") : "missing");
		const before = files.map(hash);
		for (let i = 0; i < 100; i++) await prompt(pi, `/mode ${i % 2 ? "plan" : "build"}`);
		const after = files.map(hash);
		const newFiles = readdirSync(ad.dir).filter((f) => !["settings.json", "auth.json", "models.json", "mm.json", "sessions"].includes(f));
		record("I5", "Pi settings/auth/models and the mode config byte-identical after 100 transitions", before.every((h, i) => h === after[i]) ? "PASS" : "FAIL", { unchanged: before.map((h, i) => h === after[i]), otherFilesInAgentDir: newFiles });
	});
});

await probe("I6", "manual override: /model (set_model) blocks by default; with allowManualOverride → UNMANAGED, tools not widened", async (since) => {
	const out = {};
	await withMM({}, async (pi) => {
		await pi.send({ type: "set_model", provider: "mockgood", modelId: "mock-b" });
		await sleep(200);
		const p = await prompt(pi, "hello");
		await sleep(1000);
		out.default = { states: mmStates(pi, since), disposition: p.data?.disposition, requests: mock.count("/good", { after: since }) };
	});
	mock.reset();
	const s2 = Date.now();
	await withMM({ config: mmConfig({ allowManualOverride: true }) }, async (pi) => {
		await pi.send({ type: "set_model", provider: "mockgood", modelId: "mock-b" });
		await sleep(200);
		await prompt(pi, "/probe-state");
		const t = Date.now();
		await prompt(pi, "hello");
		await settled(pi, t, 8000);
		const req = mock.requests.filter((r) => r.prefix === "/good" && r.t >= t)[0];
		const ents = (await entries(pi)).filter((e) => e.customType === "mode-manager.unmanaged").length;
		const status = pi.events.filter((e) => e.type === "extension_ui_request" && e.method === "setStatus").map((e) => e.statusText).at(-1);
		out.override = { states: mmStates(pi, s2), unmanagedEntries: ents, model: req?.body?.model, tools: (req?.body?.tools ?? []).map((x) => x.function?.name).sort(), status };
	});
	const pass =
		out.default.states.some((s) => s.startsWith("BLOCKED:DRIFT")) && out.default.disposition === "handled" && out.default.requests === 0 &&
		out.override.unmanagedEntries === 1 && out.override.model === "mock-b" && out.override.tools.every((t) => MODES.plan.tools.includes(t)) && /^UNMANAGED/.test(out.override.status ?? "");
	record("I6", "manual override: /model (set_model) blocks by default; with allowManualOverride → UNMANAGED, tools not widened", pass ? "PASS" : "FAIL", out);
});

await probe("I7", "startup default is an unauthorized model: mode applied before any request; never a request to it", async (since) => {
	await withMM({ agent: { settings: { defaultProvider: "mockbad", defaultModel: "mock-x" } } }, async (pi) => {
		const boot = reports(pi, "boot")[0];
		const t = Date.now();
		await prompt(pi, "hello");
		await settled(pi, t, 8000);
		record("I7", "startup default is an unauthorized model: mode applied before any request; never a request to it", mock.count("/bad", { after: since }) === 0 && mock.count("/good", { after: t }) >= 1 ? "PASS" : "FAIL", { bootModel: boot?.model, bad: mock.count("/bad", { after: since }), good: mock.count("/good", { after: t }) });
	});
});

await probe("I8", "explicit missing config / strict without config → BLOCKED(CONFIG_INVALID), never DISABLED", async () => {
	const out = {};
	await withMM({ configPath: "/nonexistent/mm.json" }, async (pi) => {
		out.explicitMissing = mmStates(pi).at(-1);
		out.prompt = (await prompt(pi, "hi")).data?.disposition;
	});
	await withMM({ configFlag: false, strict: true }, async (pi) => {
		out.strictNoConfig = mmStates(pi).at(-1);
	});
	await withMM({ configFlag: false }, async (pi) => {
		out.standaloneNoConfig = mmStates(pi).at(-1);
	});
	const pass = out.explicitMissing === "BLOCKED:CONFIG_INVALID" && out.prompt === "handled" && out.strictNoConfig === "BLOCKED:CONFIG_INVALID" && out.standaloneNoConfig === "DISABLED";
	record("I8", "explicit missing config / strict without config → BLOCKED(CONFIG_INVALID), never DISABLED", pass ? "PASS" : "FAIL", out);
});

await probe("I9", "orchestrated start: hello (instance-bound, READY) after the committed startup transition", async () => {
	await withMM({ strict: true, args: ["--mode-protocol", "1", "--mode-instance", "Zm9vYmFyYmF6cXV4MTIzND", "--agent-mode", "build"] }, async (pi) => {
		const ents = await entries(pi);
		const hello = ents.find((e) => e.customType === "mode-manager.hello");
		const commit = ents.find((e) => e.customType === "mode-manager.transition" && e.data.ok);
		const st = await pi.send({ type: "get_state" });
		const pass = hello && commit && ents.indexOf(hello) > ents.indexOf(commit) && hello.data.init.state === "READY" && hello.data.init.modeId === "build" && hello.data.init.transitionEntryId === commit.id && hello.data.instanceId === "Zm9vYmFyYmF6cXV4MTIzND" && hello.data.sessionId === st.data?.sessionId && commit.data.applied.modelId === st.data?.model?.id && commit.data.applied.thinkingLevel === st.data?.thinkingLevel;
		record("I9", "orchestrated start: hello (instance-bound, READY) after the committed startup transition", pass ? "PASS" : "FAIL", { hello: hello?.data?.init, commitId: commit?.id, sessionMatch: hello?.data?.sessionId === st.data?.sessionId });
	});
});

await probe("I10", "before_agent_start: mode instructions and tool filtering reach the provider request", async (since) => {
	await withMM({}, async (pi) => {
		const t = Date.now();
		await prompt(pi, "hello");
		await settled(pi, t);
		const req = mock.requests.find((r) => r.prefix === "/good" && r.t >= since);
		const sys = JSON.stringify(req?.body?.messages ?? []);
		const tools = (req?.body?.tools ?? []).map((x) => x.function?.name).sort();
		record("I10", "before_agent_start: mode instructions and tool filtering reach the provider request", sys.includes("MM_PLAN_MARKER") && JSON.stringify(tools) === JSON.stringify([...MODES.plan.tools].sort()) ? "PASS" : "FAIL", { marker: sys.includes("MM_PLAN_MARKER"), tools });
	});
});

// ---------------------------------------------------------------- project-local configuration (spec §5.2)
// The work directory (Pi's cwd) gets .pi/mode-manager/config.json. It has no Pi trust-requiring resources, so Pi
// trusts it implicitly; the mode manager must accept it only with a saved trust decision or --approve.
const PROJECT_CFG = () => mmConfig({ defaultMode: "build" }); // distinguishable from the agent/explicit config (plan)
const { mkdirSync, symlinkSync, realpathSync } = await import("node:fs");
function writeProject(ad, content = PROJECT_CFG()) {
	const dir = join(ad.work, ".pi", "mode-manager");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "config.json"), typeof content === "string" ? content : JSON.stringify(content));
	return dir;
}
const totalRequests = (after) => MODEL_PREFIXES.reduce((n, p) => n + mock.count(p, { after }), 0);
const IGNORED_NOTICE = "ignoring project mode config";

await probe("I11", "project config with implicit trust only is ignored (notice); without a global config DISABLED = unmanaged", async (since) => {
	const out = {};
	await withMM({ configFlag: false, prepare: (ad) => writeProject(ad) }, async (pi) => {
		out.state = mmStates(pi).at(-1);
		out.notice = (await uiNotifications(pi)).some((m) => m.includes(IGNORED_NOTICE));
		out.transitions = (await transitionEntries(pi)).length;
		out.initRequests = totalRequests(since); // no request while initializing (no mode is applied)
		const t = Date.now();
		out.promptDisposition = (await prompt(pi, "hello")).data?.disposition ?? "accepted";
		await settled(pi, t, 8000);
		// DISABLED is unmanaged: the prompt is NOT blocked. This is evidence of the absence of enforcement, not of fail-closed.
		out.postPromptRequests = totalRequests(t);
		out.enforcement = "none (DISABLED is unmanaged)";
	});
	await withMM({ configFlag: false, prepare: (ad, cfgPath) => (writeProject(ad), writeFileSync(join(ad.dir, "mode-manager.json"), readFileSync(cfgPath))) }, async (pi) => {
		out.withGlobal = { state: mmStates(pi).at(-1), binding: reports(pi, "mm-state").at(-1)?.binding, notice: (await uiNotifications(pi)).some((m) => m.includes(IGNORED_NOTICE)) };
	});
	const pass =
		out.state === "DISABLED" && out.notice && out.transitions === 0 && out.initRequests === 0 && out.postPromptRequests >= 1 &&
		out.withGlobal.state === "READY" && out.withGlobal.binding === "plan" && out.withGlobal.notice;
	record("I11", "project config with implicit trust only is ignored (notice); without a global config DISABLED = unmanaged", pass ? "PASS" : "FAIL", out);
});

async function projectReady(id, title, opts) {
	await probe(id, title, async () => {
		await withMM({ configFlag: false, ...opts }, async (pi) => {
			const commit = (await transitionEntries(pi)).find((e) => e.ok);
			const out = {
				state: mmStates(pi).at(-1),
				binding: reports(pi, "mm-state").at(-1)?.binding,
				appliedModel: commit?.applied?.modelId,
				notice: (await uiNotifications(pi)).some((m) => m.includes(IGNORED_NOTICE)),
			};
			const pass = out.state === "READY" && out.binding === "build" && out.appliedModel === "mock-b" && !out.notice;
			record(id, title, pass ? "PASS" : "FAIL", out);
		});
	});
}
await projectReady("I12", "project config with --approve is used (READY in the project's default mode)", {
	prepare: (ad) => writeProject(ad),
	args: ["--approve"],
});
await projectReady("I13", "project config with a saved affirmative trust decision is used", {
	prepare: (ad) => (writeProject(ad), writeFileSync(join(ad.dir, "trust.json"), JSON.stringify({ [realpathSync(ad.work)]: true }))),
});

async function projectBlocked(id, title, opts) {
	await probe(id, title, async (since) => {
		await withMM({ configFlag: false, ...opts }, async (pi) => {
			const out = { state: mmStates(pi).at(-1), transitions: (await transitionEntries(pi)).filter((e) => e.ok).length };
			out.promptDisposition = (await prompt(pi, "hi")).data?.disposition;
			await sleep(500);
			out.requests = totalRequests(since);
			const pass = out.state === "BLOCKED:CONFIG_INVALID" && out.transitions === 0 && out.promptDisposition === "handled" && out.requests === 0;
			record(id, title, pass ? "PASS" : "FAIL", out);
		});
	});
}
await projectBlocked("I14", "strict session never uses a project config (even with --approve) → BLOCKED(CONFIG_INVALID)", {
	strict: true,
	prepare: (ad) => writeProject(ad),
	args: ["--approve"],
});
await projectBlocked("I15", "orchestrated (--mode-protocol) session never uses a project config → BLOCKED(CONFIG_INVALID)", {
	prepare: (ad) => writeProject(ad),
	args: ["--approve", "--mode-protocol", "1", "--mode-instance", "Zm9vYmFyYmF6cXV4MTIzND"],
});

await probe("I16", "explicit --mode-config keeps precedence over a trusted project config", async () => {
	await withMM({ prepare: (ad) => writeProject(ad), args: ["--approve"] }, async (pi) => {
		const out = { state: mmStates(pi).at(-1), binding: reports(pi, "mm-state").at(-1)?.binding };
		record("I16", "explicit --mode-config keeps precedence over a trusted project config", out.state === "READY" && out.binding === "plan" ? "PASS" : "FAIL", out);
	});
});

await projectBlocked("I17", "invalid trusted project config → BLOCKED(CONFIG_INVALID); the valid global config is not used", {
	prepare: (ad, cfgPath) => (writeProject(ad, "{ not json"), writeFileSync(join(ad.dir, "mode-manager.json"), readFileSync(cfgPath))),
	args: ["--approve"],
});
await projectBlocked("I17b", "trusted project config symlinked outside .pi/mode-manager → BLOCKED(CONFIG_INVALID)", {
	prepare: (ad, cfgPath) => {
		const dir = join(ad.work, ".pi", "mode-manager");
		mkdirSync(dir, { recursive: true });
		symlinkSync(cfgPath, join(dir, "config.json"));
	},
	args: ["--approve"],
});

// ---------------------------------------------------------------- review fixes (findings 1-3)
await probe("I18", "'--approve' consumed as another option's value (--name --approve) is not approval; a real --approve is", async () => {
	const out = {};
	await withMM({ configFlag: false, prepare: (ad) => writeProject(ad), args: ["--name", "--approve"] }, async (pi) => {
		out.consumed = { state: mmStates(pi).at(-1), notice: (await uiNotifications(pi)).some((m) => m.includes(IGNORED_NOTICE)), sessionName: (await pi.send({ type: "get_state" })).data?.sessionName };
	});
	await withMM({ configFlag: false, prepare: (ad) => writeProject(ad), args: ["--name", "x", "--approve"] }, async (pi) => {
		out.control = { state: mmStates(pi).at(-1), binding: reports(pi, "mm-state").at(-1)?.binding };
	});
	const pass = out.consumed.state === "DISABLED" && out.consumed.notice && out.consumed.sessionName === "--approve" && out.control.state === "READY" && out.control.binding === "build";
	record("I18", "'--approve' consumed as another option's value (--name --approve) is not approval; a real --approve is", pass ? "PASS" : "FAIL", out);
});

await probe("I19", "/mode reload in DISABLED is rejected with Pi's /reload instruction; state stays DISABLED (unmanaged)", async () => {
	await withMM({ configFlag: false }, async (pi, ad, cfgPath) => {
		const out = { before: mmStates(pi).at(-1) };
		writeFileSync(join(ad.dir, "mode-manager.json"), readFileSync(cfgPath));
		const n = (await uiNotifications(pi)).length;
		await pi.send({ type: "prompt", message: "/mode reload" });
		await sleep(800);
		const msgs = (await uiNotifications(pi)).slice(n);
		out.reloadMessages = msgs;
		out.after = mmStates(pi).at(-1);
		const pass = out.before === "DISABLED" && out.after === "DISABLED" && msgs.some((m) => m.includes("Pi's /reload")) && !msgs.some((m) => /configuration reloaded|BLOCKED/.test(m));
		record("I19", "/mode reload in DISABLED is rejected with Pi's /reload instruction; state stays DISABLED (unmanaged)", pass ? "PASS" : "FAIL", out);
	});
});

await projectBlocked("I17c", "trusted project with a '.pi' symlink loop (ELOOP) → BLOCKED(CONFIG_INVALID); the valid global config is not used", {
	prepare: (ad, cfgPath) => (symlinkSync(join(ad.work, ".pi"), join(ad.work, ".pi")), writeFileSync(join(ad.dir, "mode-manager.json"), readFileSync(cfgPath))),
	args: ["--approve"],
});

await probe("I14b", "strict session with --mode-config is unaffected by a broken project '.pi' (symlink loop)", async () => {
	await withMM({ strict: true, prepare: (ad) => symlinkSync(join(ad.work, ".pi"), join(ad.work, ".pi")), args: ["--approve"] }, async (pi) => {
		const out = { state: mmStates(pi).at(-1), binding: reports(pi, "mm-state").at(-1)?.binding };
		record("I14b", "strict session with --mode-config is unaffected by a broken project '.pi' (symlink loop)", out.state === "READY" && out.binding === "plan" ? "PASS" : "FAIL", out);
	});
});

const I20_TITLE = "BLOCKED(PROTOCOL_UNSUPPORTED) survives /mode reload with an invalid and then a valid config (restart required)";
await probe("I20", I20_TITLE, async (since) => {
	await withMM(
		{ args: ["--mode-protocol", "99", "--mode-instance", "Zm9vYmFyYmF6cXV4MTIzND"], prepare: (_ad, cfgPath) => writeFileSync(cfgPath, "{ broken") },
		async (pi, _ad, cfgPath) => {
			const out = { boot: mmStates(pi).at(-1) };
			const n = (await uiNotifications(pi)).length;
			await prompt(pi, "/mode reload");
			await sleep(800);
			out.afterInvalid = mmStates(pi).at(-1);
			writeFileSync(cfgPath, JSON.stringify(mmConfig()));
			await prompt(pi, "/mode reload");
			await sleep(1500);
			out.afterValid = mmStates(pi).at(-1);
			out.states = mmStates(pi);
			out.messages = (await uiNotifications(pi)).slice(n);
			out.okEntries = (await transitionEntries(pi)).filter((e) => e.ok === true).length;
			out.requests = totalRequests(since);
			const B = "BLOCKED:PROTOCOL_UNSUPPORTED";
			const pass =
				out.boot === B && out.afterInvalid === B && out.afterValid === B && out.states.indexOf(B) >= 0 && out.states.slice(out.states.indexOf(B)).every((x) => x === B) &&
				out.messages.some((m) => m.includes("restart Pi")) && out.okEntries === 0 && out.requests === 0;
			record("I20", I20_TITLE, pass ? "PASS" : "FAIL", out);
		},
	);
});

await Promise.race([mock.close(), sleep(2000)]);
for (const id of invoked) {
	if (!results.some((r) => r.id === id)) record(id, "(no verdict recorded)", "ERROR", { missing: "verdict" });
}
const out = { piVersion: release.version, ranAt: new Date().toISOString(), environment: runEnvironment(release), results };
if (jsonOut) {
	(await import("node:fs")).mkdirSync((await import("node:path")).dirname(jsonOut), { recursive: true });
	writeFileSync(jsonOut, JSON.stringify(out, null, 2));
}
const counts = results.reduce((a, r) => ((a[r.verdict] = (a[r.verdict] ?? 0) + 1), a), {});
console.log(`\nPi release under test: ${release.version}`);
console.log("Summary:", JSON.stringify(counts));
// Exit status: 0 only if every cell that ran recorded its expected verdict. Expected non-PASS verdicts are listed
// here explicitly (docs/COMPATIBILITY.md): R15 is OPEN by design (another extension's direct modelRegistry.complete
// call is outside the guarantee, ADR-0010 §4 / M0 D15). Any other verdict, an expected exception that changes, or a
// cell that ran without recording a verdict (missing evidence) fails the run.
const EXPECTED_NON_PASS = { R15: "OPEN" };
const unexpected = results.filter((r) => r.verdict !== (EXPECTED_NON_PASS[r.id] ?? "PASS")).map((r) => `${r.id}:${r.verdict}`);
if (unexpected.length) console.log("Unexpected verdicts:", unexpected.join(", "));
process.exit(unexpected.length ? 1 : 0); // missing verdicts were recorded as ERROR above
