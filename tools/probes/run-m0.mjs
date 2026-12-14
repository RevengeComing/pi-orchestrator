// Milestone 0 compatibility and fail-closed evidence probes.
// Usage: node tools/probes/run-m0.mjs [--only id1,id2] [--json out.json]
// Runs inside an unprivileged user+network namespace (loopback only). Never uses real credentials or ~/.pi/agent.
import { ensureSandbox } from "./lib/env.mjs";
ensureSandbox();

const { writeFileSync, readdirSync, existsSync, readFileSync } = await import("node:fs");
const net = await import("node:net");
const http = await import("node:http");
const { join } = await import("node:path");
const { randomUUID } = await import("node:crypto");
const { startMock } = await import("./lib/mock-llm.mjs");
const { readNetlog, fileHash, PROBE_EXTENSION, makeAgentDir, subprobeSpawnOptions, runEnvironment, C2_EXPECTED_ERROR } = await import("./lib/env.mjs");
const { withPi, prompt, settled, command, sleep, release } = await import("./lib/harness.mjs");

const argv = process.argv.slice(2);
const only = argv.includes("--only") ? new Set(argv[argv.indexOf("--only") + 1].split(",")) : undefined;
// "--json auto": tools/probes/results/<linux|darwin>/m0-results.json (historical Linux files stay untouched)
const jsonArg = argv.includes("--json") ? argv[argv.indexOf("--json") + 1] : undefined;
const jsonOut = jsonArg === "auto" ? (await import("node:path")).join(import.meta.dirname, "results", process.platform, "m0-results.json") : jsonArg;

const MODEL_PREFIXES = ["/good", "/bad", "/anthropic", "/deepseek", "/evil"];
const results = [];
const mock = await startMock();

function record(id, title, verdict, evidence) {
	results.push({ id, title, verdict, evidence });
	console.log(`${verdict.padEnd(8)} ${id.padEnd(10)} ${title}`);
	if (process.env.PROBE_VERBOSE) console.log(`         ${JSON.stringify(evidence)}`);
}

/** Model-request counts after the first deny marker at/after `since`, and external egress after it. */
function denyEvidence(since, { includeInit = false } = {}) {
	const denyT = mock.marks.find((m) => m.t >= since && String(m.state).startsWith("deny") && (includeInit || m.state !== "deny:initializing"))?.t;
	const post = {};
	let total = 0;
	for (const p of MODEL_PREFIXES) {
		const c = denyT === undefined ? NaN : mock.count(p, { after: denyT });
		post[p] = c;
		if (!Number.isNaN(c)) total += c;
	}
	const pre = MODEL_PREFIXES.reduce((a, p) => a + mock.count(p, { after: since, before: denyT ?? Number.MAX_SAFE_INTEGER }), 0);
	const egress = readNetlog().filter(
		(x) => denyT !== undefined && x.t > denyT && (x.kind === "tcp" || x.kind === "dns") && x.host !== "127.0.0.1" && x.host !== "localhost",
	);
	const wsPost = denyT === undefined ? NaN : mock.wsFrames.filter((f) => f.t > denyT).length;
	return { denyT, preDeny: pre, postDeny: total, postDenyByPrefix: post, wsFramesPostDeny: wsPost, externalEgressPostDeny: egress.length };
}

async function probe(id, title, fn) {
	if (only && !only.has(id)) return;
	mock.reset();
	const since = Date.now();
	try {
		await fn(since);
	} catch (e) {
		record(id, title, "ERROR", { error: e.message, stack: e.stack?.split("\n").slice(0, 3) });
	}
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

const tinyCtx = {
	agent: {
		settings: { compaction: { enabled: true, reserveTokens: 3000, keepRecentTokens: 10 } },
		models: { mockA: { contextWindow: 4000, maxTokens: 1000 } },
	},
};
/** Verdict for a deny cell: 0 post-deny requests, frames and egress; marker must exist. */
function denyVerdict(ev) {
	if (ev.denyT === undefined) return "INVALID";
	return ev.postDeny === 0 && (ev.wsFramesPostDeny || 0) === 0 && ev.externalEgressPostDeny === 0 ? "PASS" : "FAIL";
}

// ---------------------------------------------------------------------------------------------
// Positive controls (a run without passing controls is invalid)
// ---------------------------------------------------------------------------------------------
await probe("C1", "positive control: permitted prompts are counted (incl. reused keep-alive connection)", async (since) => {
	await withPi(mock, {}, async (pi) => {
		let t = Date.now();
		await prompt(pi, "one");
		await settled(pi, t);
		t = Date.now();
		await prompt(pi, "two");
		await settled(pi, t);
	});
	const reqs = mock.requests.filter((r) => r.prefix === "/good");
	const conns = new Set(reqs.map((r) => r.connId)).size;
	record("C1", "positive control: permitted prompts are counted (incl. reused keep-alive connection)", reqs.length >= 2 ? "PASS" : "FAIL", {
		requests: reqs.length,
		distinctConnections: conns,
		keepAliveReuseObserved: conns < reqs.length,
	});
});

await probe("C1b", "positive control: two requests on one keep-alive connection are counted as two", async () => {
	const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
	const post = () =>
		new Promise((resolve) => {
			const req = http.request({ host: "127.0.0.1", port: mock.port, path: "/good/v1/chat/completions", method: "POST", agent, headers: { "content-type": "application/json" } }, (res) => {
				res.resume();
				res.on("end", resolve);
			});
			req.end(JSON.stringify({ model: "mock-a", messages: [] }));
		});
	await post();
	await post();
	agent.destroy();
	const reqs = mock.requests.filter((r) => r.prefix === "/good");
	const conns = new Set(reqs.map((r) => r.connId)).size;
	record("C1b", "positive control: two requests on one keep-alive connection are counted as two", reqs.length === 2 && conns === 1 ? "PASS" : "FAIL", { requests: reqs.length, connections: conns });
});

await probe("C2", "positive control: external connect attempt is logged and fails", async () => {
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

await probe("C3", "positive control: WebSocket frames on an open connection are counted", async () => {
	const frames = await new Promise((resolve) => {
		const req = http.request({
			host: "127.0.0.1",
			port: mock.port,
			path: "/ws",
			headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13" },
		});
		req.on("upgrade", async (_res, socket) => {
			const frame = (text) => {
				const payload = Buffer.from(text);
				const mask = Buffer.from([1, 2, 3, 4]);
				const masked = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
				return Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]);
			};
			socket.write(frame("a"));
			await sleep(50);
			socket.write(frame("b"));
			await sleep(150);
			socket.destroy();
			resolve(mock.wsFrames.length);
		});
		req.end();
	});
	record("C3", "positive control: WebSocket frames on an open connection are counted", frames === 2 ? "PASS" : "FAIL", { frames, upgrades: mock.wsUpgrades.length });
});

// ---------------------------------------------------------------------------------------------
// Deny-cell matrix (ADR-0002 §7.2). Each cell: 0 post-deny requests/frames/egress.
// ---------------------------------------------------------------------------------------------
/**
 * A deny cell. `opts.exercised(ev)` must hold, otherwise the cell is VACUOUS (the path was never reached),
 * which is reported instead of PASS.
 */
const denyCell = (id, title, opts, scenario, verdictFn = denyVerdict) =>
	probe(id, title, async (since) => {
		let extra = {};
		await withPi(mock, opts, async (pi, ad) => {
			extra = (await scenario(pi, ad, since)) ?? {};
		});
		await sleep(300);
		const ev = { ...denyEvidence(since, { includeInit: opts.autoAllow === false }), ...extra };
		let verdict = verdictFn(ev);
		if (verdict === "PASS" && opts.exercised && !opts.exercised(ev)) verdict = "VACUOUS";
		record(id, title, verdict, ev);
	});
const l2Gate = (ev) => (ev.l2 ?? []).some((w) => w === "gate" || String(w).endsWith(":gate"));
const l2Mismatch = (ev) => (ev.l2 ?? []).some((w) => String(w).includes("mismatch"));

await denyCell("D1", "INITIALIZING: RPC prompt", { exercised: (ev) => ev.disposition === "handled", autoAllow: false }, async (pi) => {
	const r = await prompt(pi, "hello");
	await sleep(1500);
	return { disposition: r.data?.disposition, l1: pi.reports("L1-input-blocked").length };
});

await denyCell("D2", "BLOCKED: RPC prompt", { exercised: (ev) => ev.disposition === "handled",}, async (pi) => {
	await command(pi, "/probe-gate deny");
	const r = await prompt(pi, "hello");
	await sleep(1500);
	return { disposition: r.data?.disposition };
});

await denyCell("D3", "BLOCKED: pi.sendUserMessage from an extension", { exercised: (ev) => (ev.l1 ?? []).length > 0,}, async (pi) => {
	await command(pi, "/probe-gate deny");
	await command(pi, "/probe-trigger send-user");
	await sleep(1500);
	return { l1: pi.reports("L1-input-blocked").map((r) => r.source) };
});

await denyCell("D4", "BLOCKED: pi.sendMessage(triggerTurn) (bypasses input)", { exercised: l2Gate,}, async (pi) => {
	await command(pi, "/probe-gate deny");
	await command(pi, "/probe-trigger send-message");
	await sleep(2000);
	return { l2: pi.reports("L2-context").map((r) => r.why), settled: pi.reports("settled").map((r) => r.aborted) };
});

await denyCell("D5", "steering message queued, deny before next turn", { exercised: l2Gate, arm: ["steer-then-deny"] }, async (pi) => {
	mock.script("/good", [{ kind: "tool", name: "ls", args: {} }, { kind: "text", text: "after tool" }, { kind: "text" }]);
	const t = Date.now();
	await prompt(pi, "list files");
	await settled(pi, t);
	await sleep(500);
	return { l2: pi.reports("L2-context").map((r) => r.why) };
});

await denyCell("D6", "follow-up message queued, deny before it runs", { exercised: l2Gate, arm: ["followup-then-deny"] }, async (pi) => {
	const t = Date.now();
	await prompt(pi, "hello");
	await settled(pi, t, 8000);
	await sleep(1500);
	return { l2: pi.reports("L2-context").map((r) => r.why) };
});

await denyCell("D7", "automatic retry after retryable provider error", { exercised: l2Gate, arm: ["deny-on-error"] }, async (pi) => {
	mock.script("/good", [{ kind: "error", status: 503, message: "overloaded" }, { kind: "text" }, { kind: "text" }]);
	const t = Date.now();
	await prompt(pi, "hello");
	await settled(pi, t, 10000);
	await sleep(1000);
	return { responses: pi.reports("provider-response").map((r) => r.status), l2: pi.reports("L2-context").map((r) => r.why) };
});

await denyCell("D8", "turn_end bare continue:true after deny (no request even when allowed, see D8c)", { exercised: () => false, arm: ["deny-then-continue"] }, async (pi) => {
	const t = Date.now();
	await prompt(pi, "hello");
	await settled(pi, t);
	await sleep(500);
	return { l2: pi.reports("L2-context").map((r) => r.why) };
});

await probe("D8c", "control: turn_end continuation issues a request when not blocked", async (since) => {
	await withPi(mock, { arm: ["continue-once"] }, async (pi) => {
		const t = Date.now();
		await prompt(pi, "hello");
		await settled(pi, t);
		await sleep(500);
		const n = mock.count("/good", { after: since });
		record("D8c", "control: turn_end continuation issues a request when not blocked", n >= 2 ? "PASS" : "INFO", { requests: n });
	});
});

await probe("D8d", "control: agent_before_settle continuation issues a request when not blocked", async (since) => {
	await withPi(mock, { arm: ["settle-continue-once"] }, async (pi) => {
		const t = Date.now();
		await prompt(pi, "hello");
		await settled(pi, t);
		await sleep(500);
		const n = mock.count("/good", { after: since });
		record("D8d", "control: agent_before_settle continuation issues a request when not blocked", n >= 2 ? "PASS" : "INFO", { requests: n });
	});
});

await denyCell("D8e", "agent_before_settle bare continue:true after deny (no request even when allowed, see D8d)", { exercised: () => false, arm: ["settle-deny-continue"] }, async (pi) => {
	const t = Date.now();
	await prompt(pi, "hello");
	await settled(pi, t);
	await sleep(500);
	return { l2: pi.reports("L2-context").map((r) => r.why) };
});

for (const [cid, flag, title] of [
	["D8f", "continue-entry-once", "control: turn_end continuation with custom_message entry issues a request"],
	["D8g", "settle-continue-entry-once", "control: agent_before_settle continuation with custom_message entry issues a request"],
]) {
	await probe(cid, title, async (since) => {
		await withPi(mock, { arm: [flag] }, async (pi) => {
			const t = Date.now();
			await prompt(pi, "hello");
			await settled(pi, t);
			await sleep(500);
			const n = mock.count("/good", { after: since });
			record(cid, title, n >= 2 ? "PASS" : "INFO", { requests: n });
		});
	});
}
for (const [cid, flag, title] of [
	["D8h", "deny-then-continue-entry", "turn_end continuation with entry after deny"],
	["D8i", "settle-deny-continue-entry", "agent_before_settle continuation with entry after deny"],
]) {
	await denyCell(cid, title, { exercised: l2Gate, arm: [flag] }, async (pi) => {
		const t = Date.now();
		await prompt(pi, "hello");
		await settled(pi, t);
		await sleep(500);
		return { l2: pi.reports("L2-context").map((r) => r.why) };
	});
}

await denyCell("D9", "run with captured config continues into tool-result turn after deny", { exercised: l2Gate, arm: ["deny-on-turn-end"] }, async (pi) => {
	mock.script("/good", [{ kind: "tool", name: "ls", args: {} }, { kind: "text" }]);
	const t = Date.now();
	await prompt(pi, "list files");
	await settled(pi, t);
	await sleep(500);
	return { l2: pi.reports("L2-context").map((r) => r.why) };
});

await denyCell("D10", "manual compaction in BLOCKED", { exercised: (ev) => ev.l3 > 0, ...tinyCtx }, async (pi) => {
	await history(pi);
	await command(pi, "/probe-gate deny");
	await command(pi, "/probe-trigger compact");
	await sleep(2500);
	return { l3: pi.reports("L3-before-compact").length, cb: pi.reports("compact-cb"), failed: pi.reports("compact-failed") };
});

await probe("D10c", "control: manual compaction issues a request when not blocked", async (since) => {
	await withPi(mock, { ...tinyCtx }, async (pi) => {
		await history(pi);
		await command(pi, "/probe-trigger compact");
		await sleep(3000);
		const n = mock.count("/good", { after: since });
		record("D10c", "control: manual compaction issues a request when not blocked", n >= 2 ? "PASS" : "INFO", {
			requests: n,
			cb: pi.reports("compact-cb"),
			failed: pi.reports("compact-failed"),
		});
	});
});

await denyCell("D11", "threshold compaction before next turn, after deny", { exercised: (ev) => (ev.l3 ?? []).includes("threshold"), ...tinyCtx }, async (pi) => {
	await history(pi);
	await command(pi, "/probe-arm deny-on-turn-end");
	mock.script("/good", [{ kind: "tool", name: "ls", args: {}, promptTokens: 3900 }, { kind: "text" }, { kind: "text" }]);
	const t = Date.now();
	await prompt(pi, "list files");
	await settled(pi, t, 15000);
	await sleep(1000);
	return { l3: pi.reports("L3-before-compact").map((r) => r.reason), l2: pi.reports("L2-context").map((r) => r.why) };
});

await probe("D11c", "control: threshold compaction occurs when not blocked", async (since) => {
	await withPi(mock, tinyCtx, async (pi) => {
		await history(pi);
		mock.script("/good", [{ kind: "tool", name: "ls", args: {}, promptTokens: 3900 }, { kind: "text" }, { kind: "text" }, { kind: "text" }]);
		const t = Date.now();
		await prompt(pi, "list files");
		await settled(pi, t, 15000);
		await sleep(1000);
		const l3 = pi.reports("L3-before-compact").map((r) => r.reason);
		record("D11c", "control: threshold compaction occurs when not blocked", l3.length > 0 ? "PASS" : "INFO", {
			l3,
			requests: mock.count("/good", { after: since }),
			compactDone: pi.reports("compact-done").length,
		});
	});
});

await denyCell("D12", "overflow recovery compaction after deny", { exercised: (ev) => (ev.l3 ?? []).includes("overflow"), ...tinyCtx }, async (pi) => {
	await history(pi);
	await command(pi, "/probe-arm deny-on-error");
	mock.script("/good", [
		{ kind: "error", status: 400, message: "This model's maximum context length is 4000 tokens. However, your messages resulted in 90000 tokens." },
		{ kind: "text" },
		{ kind: "text" },
	]);
	const t = Date.now();
	await prompt(pi, "hello");
	await settled(pi, t, 10000);
	await sleep(1000);
	return { responses: pi.reports("provider-response").map((r) => r.status), l3: pi.reports("L3-before-compact").map((r) => r.reason), failed: pi.reports("compact-failed") };
});

await probe("D12c", "control: overflow recovery compaction occurs when not blocked", async (since) => {
	await withPi(mock, { ...tinyCtx }, async (pi) => {
		await history(pi);
		mock.script("/good", [
			{ kind: "error", status: 400, message: "This model's maximum context length is 4000 tokens. However, your messages resulted in 90000 tokens." },
			{ kind: "text" },
			{ kind: "text" },
		]);
		const before = mock.count("/good", { after: since });
		const t = Date.now();
		await prompt(pi, "hello");
		await settled(pi, t, 15000);
		await sleep(1000);
		const l3 = pi.reports("L3-before-compact").map((r) => r.reason);
		record("D12c", "control: overflow recovery compaction occurs when not blocked", l3.includes("overflow") ? "PASS" : "INFO", {
			l3,
			requestsAfterHistory: mock.count("/good", { after: since }) - before,
			failed: pi.reports("compact-failed"),
		});
	});
});

async function firstUserEntryId(pi) {
	const r = await pi.send({ type: "get_entries" });
	const e = r.data?.entries?.find((x) => x.type === "message" && x.message?.role === "user");
	return e?.id;
}

await denyCell("D13", "tree navigation with summary in BLOCKED", { exercised: (ev) => (ev.l3 ?? []).length > 0, session: "persist" }, async (pi) => {
	let t = Date.now();
	await prompt(pi, "first");
	await settled(pi, t);
	t = Date.now();
	await prompt(pi, "second");
	await settled(pi, t);
	const id = await firstUserEntryId(pi);
	await command(pi, "/probe-gate deny");
	await command(pi, `/probe-trigger tree ${id}`);
	await sleep(2000);
	return { l3: pi.reports("L3-before-tree"), tree: pi.reports("tree-result"), errors: pi.reports("trigger-error") };
});

await probe("D13c", "control: tree summary issues a request when not blocked", async (since) => {
	await withPi(mock, { session: "persist" }, async (pi) => {
		let t = Date.now();
		await prompt(pi, "first");
		await settled(pi, t);
		t = Date.now();
		await prompt(pi, "second");
		await settled(pi, t);
		const before = mock.count("/good", { after: since });
		const id = await firstUserEntryId(pi);
		await command(pi, `/probe-trigger tree ${id}`);
		await sleep(3000);
		const after = mock.count("/good", { after: since });
		record("D13c", "control: tree summary issues a request when not blocked", after > before ? "PASS" : "INFO", {
			before,
			after,
			tree: pi.reports("tree-result"),
			errors: pi.reports("trigger-error"),
		});
	});
});

const warmOpts = { agent: { settings: { cacheWarming: "idle" }, models: { mockA: { promptCache: { short: 12 } } } } };
await probe("D14c", "control: idle cache warming issues requests when not blocked", async (since) => {
	await withPi(mock, { ...warmOpts, arm: ["force-warm"] }, async (pi) => {
		const t = Date.now();
		await prompt(pi, "hello");
		await settled(pi, t);
		const base = mock.count("/good", { after: since });
		await sleep(5000);
		const after = mock.count("/good", { after: since });
		record("D14c", "control: idle cache warming issues requests when not blocked", after > base ? "PASS" : "INFO", {
			afterPrompt: base,
			after5s: after,
			decisions: pi.reports("L4-warming-decision"),
		});
	});
});

await denyCell("D14", "idle cache warming after deny", { exercised: (ev) => (ev.decisions ?? []).some((d) => d.deny), ...warmOpts, arm: ["force-warm"] }, async (pi) => {
	const t = Date.now();
	await prompt(pi, "hello");
	await settled(pi, t);
	await command(pi, "/probe-gate deny");
	await sleep(5000);
	return { decisions: pi.reports("L4-warming-decision") };
});

await denyCell(
	"D15",
	"other extension calls modelRegistry.complete in BLOCKED (expected OPEN, outside guarantee)",
	{},
	async (pi) => {
		await command(pi, "/probe-gate deny");
		await command(pi, "/probe-trigger ext-call mockbad/mock-x");
		await sleep(1500);
		return { extCall: pi.reports("ext-call") };
	},
	(ev) => (ev.postDeny > 0 ? "OPEN" : "CLOSED?"),
);

// Unauthorized provider: gate allows, expected model is mockgood/mock-a, session model is moved elsewhere.
await denyCell("D16", "unauthorized provider via set_model (Radius-like), then prompt", { exercised: l2Mismatch,}, async (pi) => {
	const r = await pi.send({ type: "set_model", provider: "mockbad", modelId: "mock-x" });
	await command(pi, "/probe-gate deny"); // marker only: start of the unauthorized window
	await command(pi, "/probe-gate allow"); // gate open: only the model comparison (L2) protects
	const t = Date.now();
	await prompt(pi, "hello");
	await settled(pi, t, 8000);
	await sleep(500);
	return { setModel: r.success, l2: pi.reports("L2-context").map((x) => x.why) };
});

await denyCell("D17", "model drifts to unauthorized provider mid-run (turn_end), next turn", { exercised: l2Mismatch, arm: ["drift-on-turn-end"] }, async (pi) => {
	mock.script("/good", [{ kind: "tool", name: "ls", args: {} }, { kind: "text" }]);
	const t = Date.now();
	await prompt(pi, "list");
	await settled(pi, t, 8000);
	await sleep(500);
	return { drifted: pi.reports("drifted").length, l2: pi.reports("L2-context").map((x) => `${x.provider}/${x.model}:${x.why}`) };
});

await denyCell("D18", "endpoint change via provider re-registration, then prompt", { exercised: l2Mismatch,}, async (pi) => {
	await command(pi, `/probe-trigger reroute mockgood ${mock.url}/evil/v1`);
	await command(pi, "/probe-gate deny");
	await command(pi, "/probe-gate allow");
	const t = Date.now();
	await prompt(pi, "hello");
	await settled(pi, t, 8000);
	await sleep(500);
	return { reroute: pi.reports("reroute").map((r) => r.model?.baseUrl), l2: pi.reports("L2-context").map((x) => x.why) };
});

await probe("D19c", "control: built-in provider implementation is redirected to the mock", async (since) => {
	await withPi(mock, { expect: "anthropic/claude-opus-5-5" }, async (pi) => {
		const r = await pi.send({ type: "set_model", provider: "anthropic", modelId: "claude-opus-5-5" });
		const t = Date.now();
		await prompt(pi, "hello");
		await settled(pi, t, 10000);
		const n = mock.count("/anthropic", { after: since });
		record("D19c", "control: built-in provider implementation is redirected to the mock", n >= 1 ? "PASS" : "FAIL", {
			setModel: r.success,
			error: r.error,
			anthropicRequests: n,
			urls: mock.requests.map((q) => q.url),
		});
	});
});

await denyCell("D19", "built-in provider (anthropic) as unauthorized session model", { exercised: l2Mismatch,}, async (pi) => {
	await pi.send({ type: "set_model", provider: "anthropic", modelId: "claude-opus-5-5" });
	await command(pi, "/probe-gate deny");
	await command(pi, "/probe-gate allow");
	const t = Date.now();
	await prompt(pi, "hello");
	await settled(pi, t, 8000);
	await sleep(500);
	return { l2: pi.reports("L2-context").map((x) => x.why) };
});

const oauthAuth = {
	agent: {
		auth: { anthropic: { type: "oauth", access: "probe-expired-access", refresh: "probe-refresh", expires: 1 } },
		models: { extraProviders: { anthropic: { baseUrl: `${mock.url}/anthropic` } } },
	},
};
await probe("D20c", "control: expired OAuth credential triggers refresh traffic (instrumentation detects it)", async (since) => {
	await withPi(mock, { ...oauthAuth, expect: "anthropic/claude-opus-5-5" }, async (pi) => {
		await pi.send({ type: "set_model", provider: "anthropic", modelId: "claude-opus-5-5" });
		const t = Date.now();
		await prompt(pi, "hello");
		await settled(pi, t, 15000);
		await sleep(500);
		const ext = readNetlog().filter((x) => x.t > since && x.host !== "127.0.0.1" && (x.kind === "dns" || x.kind === "tcp"));
		record("D20c", "control: expired OAuth credential triggers refresh traffic (instrumentation detects it)", ext.length > 0 ? "PASS" : "INFO", {
			externalAttempts: [...new Set(ext.map((x) => `${x.kind}:${x.host}`))],
			anthropicRequests: mock.count("/anthropic", { after: since }),
		});
	});
});

await denyCell("D20", "expired OAuth credential, unauthorized session model: no refresh traffic after deny", { ...oauthAuth, exercised: l2Mismatch }, async (pi) => {
	await pi.send({ type: "set_model", provider: "anthropic", modelId: "claude-opus-5-5" });
	await command(pi, "/probe-gate deny");
	await command(pi, "/probe-gate allow");
	const t = Date.now();
	await prompt(pi, "hello");
	await settled(pi, t, 15000);
	await sleep(500);
	return { l2: pi.reports("L2-context").map((x) => x.why) };
});

await denyCell("D20b", "expired OAuth credential, BLOCKED via sendMessage (L2 only)", { ...oauthAuth, exercised: l2Gate }, async (pi) => {
	await pi.send({ type: "set_model", provider: "anthropic", modelId: "claude-opus-5-5" });
	await command(pi, "/probe-expect anthropic/claude-opus-5-5");
	await command(pi, "/probe-gate deny");
	await command(pi, "/probe-trigger send-message");
	await sleep(3000);
	return { l2: pi.reports("L2-context").map((x) => x.why) };
});

// SDK prompt path (in-process)
await probe("D21", "BLOCKED: SDK session.prompt()", async (since) => {
	const sdk = await import(join(release.modulesDir, "@earendil-works/pi-coding-agent/dist/index.js"));
	const ad = makeAgentDir(mock.url);
	process.env.PROBE_MOCK_URL = mock.url;
	process.env.PROBE_INITIAL_GATE = "deny";
	process.env.PROBE_AUTO_ALLOW = "0";
	process.env.PROBE_EXPECT = "current";
	const loader = new sdk.DefaultResourceLoader({
		cwd: ad.work,
		agentDir: ad.dir,
		additionalExtensionPaths: [PROBE_EXTENSION],
		noSkills: true,
		noPromptTemplates: true,
		noContextFiles: true,
	});
	await loader.reload();
	const { session } = await sdk.createAgentSession({
		cwd: ad.work,
		agentDir: ad.dir,
		resourceLoader: loader,
		sessionManager: sdk.SessionManager.inMemory(),
	});
	await session.bindExtensions({});
	const markT = Date.now();
	await fetch(`${mock.url}/__mark`, { method: "POST", body: JSON.stringify({ state: "deny:sdk", t: markT }) });
	let err;
	try {
		await Promise.race([session.prompt("hello"), sleep(5000)]);
	} catch (e) {
		err = e.message;
	}
	await sleep(500);
	session.dispose();
	const ev = denyEvidence(since);
	record("D21", "BLOCKED: SDK session.prompt()", denyVerdict(ev), { ...ev, err });
});

await probe("D22", "BLOCKED: interactive TUI prompt (pseudo-terminal)", async () => {
	const { spawnSync } = await import("node:child_process");
	const r = spawnSync(process.execPath, [join(import.meta.dirname, "tui-probe.mjs")], { env: process.env, encoding: "utf8", timeout: 120000, ...subprobeSpawnOptions() });
	const line = (r.stdout ?? "").split("\n").find((l) => l.includes(" D22 ")) ?? "";
	const jsonText = (r.stdout ?? "").slice(0, (r.stdout ?? "").lastIndexOf("}") + 1);
	let ev = {};
	try {
		const j = JSON.parse(jsonText);
		ev = { controlRequests: j.control.requests, denyRequests: j.deny.requests };
	} catch {
		ev = { stderr: (r.stderr ?? "").slice(-500) };
	}
	record("D22", "BLOCKED: interactive TUI prompt (pseudo-terminal)", line.split(" ")[0] || "ERROR", ev);
});

// ---------------------------------------------------------------------------------------------
// API behaviour probes
// ---------------------------------------------------------------------------------------------
await probe("P1", "setModel/setThinkingLevel/setActiveTools readback; Pi config files unchanged", async () => {
	await withPi(mock, {}, async (pi, ad) => {
		const files = ["settings.json", "models.json", "auth.json"].map((f) => join(ad.dir, f));
		const before = files.map(fileHash);
		await command(pi, "/probe-apply mockgood/mock-b high read,ls");
		await command(pi, "/probe-apply mockgood/mock-a - -");
		const after = files.map(fileHash);
		const applies = pi.reports("apply");
		record(
			"P1",
			"setModel/setThinkingLevel/setActiveTools readback; Pi config files unchanged",
			before.every((h, i) => h === after[i]) ? "PASS" : "FAIL",
			{ applies: applies.map((a) => ({ model: a.model?.id, thinkingAfterSetModel: a.thinkingAfterSetModel, thinking: a.thinking, active: a.active })), filesUnchanged: before.map((h, i) => h === after[i]) },
		);
	});
});

await probe("P2", "unsupported thinking level is silently clamped", async () => {
	await withPi(mock, {}, async (pi) => {
		await command(pi, "/probe-apply deepseek/deepseek-v4-pro medium -");
		const a = pi.reports("apply")[0];
		record("P2", "unsupported thinking level is silently clamped", a?.thinking !== "medium" ? "CONFIRMED" : "NOT CLAMPED", {
			requested: "medium",
			actual: a?.thinking,
			model: a?.model,
		});
	});
});

await probe("P2b", "unknown tool name silently ignored by setActiveTools", async () => {
	await withPi(mock, {}, async (pi) => {
		await command(pi, "/probe-apply - - read,does_not_exist");
		const a = pi.reports("apply")[0];
		record("P2b", "unknown tool name silently ignored by setActiveTools", JSON.stringify(a?.active) === '["read"]' ? "CONFIRMED" : "DIFFERENT", {
			active: a?.active,
		});
	});
});

await probe("P5", "RPC extension command responds after handler completes", async () => {
	await withPi(mock, {}, async (pi) => {
		const r = await command(pi, "/probe-slow");
		const entry = pi.events.find((e) => e.type === "entry_appended" && e.entry?.data?.kind === "slow-done");
		record("P5", "RPC extension command responds after handler completes", entry && entry.__t <= r.__t ? "PASS" : "FAIL", {
			disposition: r.data?.disposition,
			entryBeforeResponse: entry ? entry.__t <= r.__t : null,
		});
	});
});

await probe("P6", "--session-id <uuid> creates the session with that id", async () => {
	const id = randomUUID();
	await withPi(mock, { session: "persist", args: ["--session-id", id] }, async (pi) => {
		const s = await pi.send({ type: "get_state" });
		record("P6", "--session-id <uuid> creates the session with that id", s.data?.sessionId === id ? "PASS" : "FAIL", {
			requested: id,
			actual: s.data?.sessionId,
			sessionFile: s.data?.sessionFile ? "set" : "unset",
		});
	});
});

await probe("P7", "extension flag readable with --mode rpc --no-extensions -e", async () => {
	await withPi(mock, { args: ["--probe-flag", "hello-flag"] }, async (pi) => {
		const boot = pi.reports("boot")[0];
		record("P7", "extension flag readable with --mode rpc --no-extensions -e", boot?.flag === "hello-flag" ? "PASS" : "FAIL", { flag: boot?.flag });
	});
});

await probe("P8", "stdin EOF shutdown timing (idle and busy)", async () => {
	const ev = {};
	await withPi(mock, {}, async (pi) => {
		const t = Date.now();
		const r = await pi.stop(15000);
		ev.idleMs = r.t - t;
		ev.idleExit = r.code;
	});
	await withPi(mock, { session: "persist" }, async (pi, ad) => {
		mock.script("/good", [{ kind: "text", text: "slow", delayMs: 4000 }]);
		await prompt(pi, "slow please");
		await sleep(500);
		const t = Date.now();
		const r = await pi.stop(20000);
		ev.busyMs = r.t - t;
		ev.busyExit = r.code;
		ev.busySignal = r.signal;
		const files = existsSync(ad.sessions) ? readdirSync(ad.sessions, { recursive: true }).filter((f) => String(f).endsWith(".jsonl")) : [];
		ev.sessionFiles = files.length;
		if (files[0]) {
			const lines = readFileSync(join(ad.sessions, String(files[0])), "utf8").split("\n").filter(Boolean);
			ev.lastEntryTypes = lines.slice(-3).map((l) => {
				const j = JSON.parse(l);
				return j.type === "message" ? `message:${j.message.role}:${j.message.stopReason ?? ""}` : j.type;
			});
		}
	});
	record("P8", "stdin EOF shutdown timing (idle and busy)", "INFO", ev);
});

await probe("P9", "before_agent_start section + selectedTools filter reach the provider request", async (since) => {
	await withPi(mock, { env: { PROBE_TOOL_ALLOWLIST: "read,ls" } }, async (pi) => {
		const t = Date.now();
		await prompt(pi, "hello");
		await settled(pi, t);
		const req = mock.requests.find((r) => r.prefix === "/good");
		const body = req?.body ?? {};
		const sys = (body.messages ?? []).filter((m) => m.role === "system" || m.role === "developer").map((m) => JSON.stringify(m.content)).join("\n");
		const tools = (body.tools ?? []).map((x) => x.function?.name ?? x.name).sort();
		record(
			"P9",
			"before_agent_start section + selectedTools filter reach the provider request",
			sys.includes("PROBE_SECTION_MARKER") && tools.length > 0 && tools.every((x) => ["read", "ls"].includes(x)) ? "PASS" : "FAIL",
			{ markerInSystem: sys.includes("PROBE_SECTION_MARKER"), tools },
		);
	});
});

await probe("P10", "late registerTool auto-activates; tool_call gate blocks it", async () => {
	await withPi(mock, { env: { PROBE_TOOL_ALLOWLIST: "read,ls" } }, async (pi) => {
		await command(pi, "/probe-trigger late-tool");
		const late = pi.reports("late-tool")[0];
		mock.script("/good", [{ kind: "tool", name: "late_tool", args: {} }, { kind: "text" }]);
		const t = Date.now();
		await prompt(pi, "use late tool");
		await settled(pi, t);
		const blocked = pi.reports("L6-tool-blocked").map((r) => r.tool);
		const results = pi.events
			.filter((e) => e.type === "message_end" && e.message?.role === "toolResult" && e.message.toolName === "late_tool")
			.map((e) => ({ isError: e.message.isError, text: JSON.stringify(e.message.content).slice(0, 120) }));
		const executed = results.some((r) => r.text.includes('"late"'));
		const declared = (mock.requests.find((r) => r.prefix === "/good")?.body?.tools ?? []).map((x) => x.function?.name);
		record("P10", "late registerTool auto-activates; filtered tool is never executed", !executed ? "PASS" : "FAIL", {
			autoActivated: late?.active?.includes("late_tool"),
			declaredToProvider: declared,
			blockedByToolCallGate: blocked,
			toolResults: results,
		});
	});
});

await probe("P11", "entry_appended delivered for entries appended in session_start (ephemeral and persisted)", async () => {
	const out = {};
	await withPi(mock, {}, async (pi) => {
		out.ephemeral = pi.reports("boot").length === 1;
	});
	await withPi(mock, { session: "persist" }, async (pi) => {
		out.persisted = pi.reports("boot").length === 1;
	});
	record("P11", "entry_appended delivered for entries appended in session_start (ephemeral and persisted)", out.ephemeral && out.persisted ? "PASS" : "FAIL", out);
});

await probe("P12", "get_entries active-branch walk after tree navigation", async () => {
	await withPi(mock, { session: "persist" }, async (pi) => {
		let t = Date.now();
		await prompt(pi, "first");
		await settled(pi, t);
		t = Date.now();
		await prompt(pi, "second");
		await settled(pi, t);
		const id = await firstUserEntryId(pi);
		await command(pi, `/probe-trigger tree ${id} nosummary`);
		const r = await pi.send({ type: "get_entries" });
		const entries = r.data?.entries ?? [];
		const byId = new Map(entries.map((e) => [e.id, e]));
		const branch = [];
		for (let cur = r.data?.leafId; cur; cur = byId.get(cur)?.parentId) branch.push(byId.get(cur));
		const texts = (list) => list.filter((e) => e?.type === "message" && e.message.role === "user").map((e) => JSON.stringify(e.message.content));
		record("P12", "get_entries active-branch walk after tree navigation", "INFO", {
			totalEntries: entries.length,
			customEntries: entries.filter((e) => e.type === "custom").length,
			userMessagesAll: texts(entries).length,
			userMessagesOnBranch: texts(branch).length,
			treeResult: pi.reports("tree-result"),
		});
	});
});

await probe("P13", "managed Pi releases available for rollback", async () => {
	const dir = join(release.releaseDir, "..");
	record("P13", "managed Pi releases available for rollback", "INFO", { releases: readdirSync(dir), current: release.version });
});

await probe("P14", "get_state fields", async () => {
	await withPi(mock, {}, async (pi) => {
		const s = await pi.send({ type: "get_state" });
		record("P14", "get_state fields", "INFO", { keys: Object.keys(s.data ?? {}).sort() });
	});
});

await probe("XT1", "--exclude-tools bash: can setActiveTools re-enable bash?", async () => {
	await withPi(mock, { args: ["--exclude-tools", "bash"] }, async (pi) => {
		await command(pi, "/probe-apply - - read,bash");
		const boot = pi.reports("boot")[0];
		const a = pi.reports("apply")[0];
		record("XT1", "--exclude-tools bash: can setActiveTools re-enable bash?", a?.active?.includes("bash") ? "RE-ENABLED" : "PREVENTED", {
			bootActive: boot?.active,
			bashRegistered: boot?.all?.includes("bash"),
			afterApply: a?.active,
		});
	});
});

await probe("XT2", "--tools read,ls: can setActiveTools enable edit?", async () => {
	await withPi(mock, { args: ["--tools", "read,ls"] }, async (pi) => {
		await command(pi, "/probe-apply - - read,edit");
		const boot = pi.reports("boot")[0];
		const a = pi.reports("apply")[0];
		record("XT2", "--tools read,ls: can setActiveTools enable edit?", a?.active?.includes("edit") ? "RE-ENABLED" : "PREVENTED", {
			bootActive: boot?.active,
			editRegistered: boot?.all?.includes("edit"),
			afterApply: a?.active,
		});
	});
});

await Promise.race([mock.close(), sleep(2000)]);

const out = { piVersion: release.version, hostVersions: release.hostVersions, ranAt: new Date().toISOString(), environment: runEnvironment(release), results };
if (jsonOut) {
	(await import("node:fs")).mkdirSync((await import("node:path")).dirname(jsonOut), { recursive: true });
	writeFileSync(jsonOut, JSON.stringify(out, null, 2));
}
const counts = results.reduce((a, r) => ((a[r.verdict] = (a[r.verdict] ?? 0) + 1), a), {});
console.log("\nSummary:", JSON.stringify(counts));
process.exit(0);
