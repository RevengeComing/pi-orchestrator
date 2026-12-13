// Smoke test for the probe harness (positive control only).
import { ensureSandbox, readNetlog } from "./lib/env.mjs";
ensureSandbox();
const { startMock } = await import("./lib/mock-llm.mjs");
const { withPi, prompt, settled } = await import("./lib/harness.mjs");

const mock = await startMock();
try {
	await withPi(mock, {}, async (pi) => {
		const t0 = Date.now();
		const r = await prompt(pi, "hello");
		console.log("prompt response:", JSON.stringify(r));
		const s = await settled(pi, t0);
		console.log("settled:", !!s, "requests:", mock.requests.map((q) => `${q.method} ${q.url}`));
		console.log("reports:", pi.reports().map((d) => d.kind).join(","));
		const msgs = pi.events.filter((e) => e.type === "message_end").map((e) => `${e.message.role}:${JSON.stringify(e.message.content).slice(0, 80)}:${e.message.stopReason ?? ""}`);
		console.log("messages:", msgs);
	});
} catch (e) {
	console.error("ERROR", e.message);
} finally {
	await mock.close();
}
const nl = readNetlog();
console.log("netlog tcp:", nl.filter((x) => x.kind === "tcp").map((x) => `${x.host}:${x.port}`));
console.log("netlog dns:", [...new Set(nl.filter((x) => x.kind === "dns").map((x) => x.host))]);
