// Minimal Pi RPC client for probes: strict LF framing (not readline), id correlation, event buffer.
import { spawn } from "node:child_process";

export function startPi({ bin, args, cwd, env }) {
	const child = spawn(bin, ["--mode", "rpc", ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
	const events = [];
	const pending = new Map();
	const waiters = new Set();
	let stderr = "";
	let buf = Buffer.alloc(0);
	let nextId = 0;
	let exited = null;

	child.stdout.on("data", (d) => {
		buf = Buffer.concat([buf, d]);
		for (;;) {
			const i = buf.indexOf(0x0a);
			if (i < 0) break;
			let line = buf.subarray(0, i).toString("utf8");
			buf = buf.subarray(i + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (!line) continue;
			let rec;
			try {
				rec = JSON.parse(line);
			} catch {
				continue;
			}
			rec.__t = Date.now();
			if (rec.type === "response" && rec.id && pending.has(rec.id)) {
				pending.get(rec.id)(rec);
				pending.delete(rec.id);
				continue;
			}
			if (rec.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(rec.method)) {
				child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: rec.id, cancelled: true })}\n`);
			}
			events.push(rec);
			for (const w of [...waiters]) {
				if (w.pred(rec)) {
					waiters.delete(w);
					w.resolve(rec);
				}
			}
		}
	});
	child.stderr.on("data", (d) => {
		stderr += d.toString();
	});
	const exitPromise = new Promise((r) =>
		child.on("exit", (code, signal) => {
			exited = { code, signal, t: Date.now() };
			for (const [, res] of pending) res({ type: "response", success: false, error: "process exited" });
			pending.clear();
			r(exited);
		}),
	);

	return {
		child,
		events,
		get stderr() {
			return stderr;
		},
		get exited() {
			return exited;
		},
		exitPromise,
		send(cmd, timeoutMs = 20000) {
			const id = `r${++nextId}`;
			return new Promise((resolve) => {
				const timer = setTimeout(() => {
					pending.delete(id);
					resolve({ type: "response", success: false, error: `timeout ${cmd.type}` });
				}, timeoutMs);
				pending.set(id, (r) => {
					clearTimeout(timer);
					resolve(r);
				});
				child.stdin.write(`${JSON.stringify({ ...cmd, id })}\n`);
			});
		},
		waitFor(pred, timeoutMs = 15000) {
			const found = events.find(pred);
			if (found) return Promise.resolve(found);
			return new Promise((resolve) => {
				const w = { pred, resolve };
				waiters.add(w);
				setTimeout(() => {
					if (waiters.delete(w)) resolve(undefined);
				}, timeoutMs);
			});
		},
		reports(kind) {
			return events
				.filter((e) => e.type === "entry_appended" && e.entry?.customType === "probe.report")
				.map((e) => e.entry.data)
				.filter((d) => !kind || d.kind === kind);
		},
		async stop(timeoutMs = 10000) {
			if (exited) return exited;
			child.stdin.end();
			const t = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
			const r = await exitPromise;
			clearTimeout(t);
			return r;
		},
	};
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
