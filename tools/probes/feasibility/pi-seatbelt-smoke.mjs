// F-ISO-PI: the real Pi release (RPC mode, mock provider, fake credentials) runs inside the probe isolation of this
// platform (lib/env.mjs#ensureSandbox: Linux network namespace / macOS Seatbelt via lib/seatbelt-launch.mjs), with
// the positive controls C1/C2 and the backend-specific C2 error.
import { C2_EXPECTED_ERROR, ensureSandbox, readNetlog } from "../lib/env.mjs";
ensureSandbox();
const net = await import("node:net");
const { check, summary, verdict } = await import("./lib.mjs");
const { startMock } = await import("../lib/mock-llm.mjs");
const { withPi, prompt, settled, release } = await import("../lib/harness.mjs");

const backend = process.env.PROBE_SANDBOX_BACKEND;
const ext = await new Promise((r) => {
	const s = net.connect(443, "1.1.1.1");
	s.on("error", (e) => r(e.code));
	s.on("connect", () => {
		s.destroy();
		r("CONNECTED");
	});
});
const logged = readNetlog().some((x) => x.kind === "tcp" && x.host === "1.1.1.1");
check("C2-external-denied", logged && ext === C2_EXPECTED_ERROR[backend], `backend ${backend}: connect 1.1.1.1:443 ⇒ ${ext} (expected ${C2_EXPECTED_ERROR[backend]}), logged=${logged}`);

const mock = await startMock();
const allowed = (process.env.PROBE_MOCK_PORTS ?? "").split(",").filter(Boolean);
check("mock-on-held-socket", backend !== "seatbelt" || allowed.includes(String(mock.port)), `mock listening on ${mock.port} (allowlisted: ${allowed.join(",") || "n/a"})`);
try {
	await withPi(mock, {}, async (pi) => {
		const t0 = Date.now();
		const r = await prompt(pi, "hello");
		const s = await settled(pi, t0);
		const reqs = mock.requests.filter((q) => q.prefix === "/good");
		check("C1-pi-request-reaches-mock", r.success && !!s && reqs.length >= 1, `Pi ${release.version}: prompt ${r.success ? "ok" : "failed"}, settled=${!!s}, mock requests=${reqs.length}`);
	});
} catch (e) {
	check("C1-pi-request-reaches-mock", false, e.message.slice(0, 400));
} finally {
	await mock.close();
}
const nl = readNetlog();
verdict("netlog", "INFO", { tcp: [...new Set(nl.filter((x) => x.kind === "tcp").map((x) => `${x.host}:${x.port}`))], dns: [...new Set(nl.filter((x) => x.kind === "dns").map((x) => x.host))] });
summary("pi-seatbelt-smoke");
