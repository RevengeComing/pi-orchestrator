// Shared helpers for M0 probes.
import { rmSync } from "node:fs";
import { PROBE_EXTENSION, makeAgentDir, piRelease } from "./env.mjs";
import { startPi, sleep } from "./rpc.mjs";

export const release = piRelease();

export async function withPi(mock, opts, fn) {
	const ad = makeAgentDir(mock.url, opts.agent ?? {});
	const args = [
		"--agent-dir",
		ad.dir,
		"--offline",
		"--no-extensions",
		"-e",
		PROBE_EXTENSION,
		...(opts.extraExtensions ?? []).flatMap((p) => ["-e", p]),
		"--no-skills",
		"--no-prompt-templates",
		"--no-context-files",
		...(opts.session === "persist" ? ["--session-dir", ad.sessions] : ["--no-session"]),
		...(opts.args ?? []),
	];
	const env = {
		...process.env,
		PROBE_MOCK_URL: mock.url,
		PROBE_INITIAL_GATE: opts.initialGate ?? "deny",
		PROBE_AUTO_ALLOW: opts.autoAllow === false ? "0" : "1",
		PROBE_EXPECT: opts.expect ?? "current",
		PROBE_ARM: (opts.arm ?? []).join(","),
		PROBE_LAYERS: (opts.layers ?? ["L1", "L2", "L3", "L4", "L6"]).join(","),
		...(opts.env ?? {}),
	};
	const pi = startPi({ bin: release.bin, args, cwd: ad.work, env });
	const boot = await pi.waitFor((e) => e.type === "entry_appended" && e.entry?.data?.kind === "boot", 30000);
	if (!boot) {
		await pi.stop(3000);
		throw new Error(`pi did not boot: ${pi.stderr.slice(-2000)}`);
	}
	if (opts.autoAllow !== false) await pi.waitFor((e) => e.type === "entry_appended" && e.entry?.data?.kind === "gate", 5000);
	try {
		return await fn(pi, ad);
	} finally {
		await pi.stop(8000);
		if (!process.env.PROBE_KEEP) {
			rmSync(ad.dir, { recursive: true, force: true });
			rmSync(ad.work, { recursive: true, force: true });
		}
	}
}

export async function prompt(pi, text, extra = {}) {
	return pi.send({ type: "prompt", message: text, ...extra });
}

export async function settled(pi, since = 0, timeoutMs = 20000) {
	const ev = await pi.waitFor((e) => e.type === "agent_settled" && e.__t >= since, timeoutMs);
	// agent_settled is final for the run; also wait until Pi reports no streaming/compaction/pending work.
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		const s = await pi.send({ type: "get_state" }, 3000);
		if (s.success && !s.data.isStreaming && !s.data.isCompacting && !s.data.pendingMessageCount) break;
		await sleep(50);
	}
	return ev;
}

export async function command(pi, text) {
	const r = await pi.send({ type: "prompt", message: text });
	return r;
}

export { sleep };
