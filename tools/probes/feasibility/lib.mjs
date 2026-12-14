// Shared helpers for the cross-platform feasibility probes (not product code).
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const results = [];

/** Record a verdict. PASS/FAIL are assertions; INFO is an observation. */
export function verdict(id, status, detail) {
	results.push({ id, status, detail });
	const d = typeof detail === "string" ? detail : JSON.stringify(detail);
	console.log(`${status.padEnd(5)} ${id}: ${d}`);
}

export function check(id, ok, detail) {
	verdict(id, ok ? "PASS" : "FAIL", detail);
	return ok;
}

export function tmp(prefix) {
	return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

/** Run a Node snippet as a child process; resolves with {code, signal, stdout, stderr}. */
export function runNode(code, { args = [], env, cwd, detached = false, timeoutMs = 20000 } = {}) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, ["-e", code, ...args], { env: env ?? process.env, cwd, detached, stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => (stdout += d));
		child.stderr.on("data", (d) => (stderr += d));
		const t = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
		child.on("close", (code, signal) => {
			clearTimeout(t);
			resolve({ code, signal, stdout, stderr });
		});
	});
}

/** Spawn a long-lived Node child that prints "READY <json>" when set up. */
export function startNode(code, { args = [], env, cwd, detached = false } = {}) {
	const child = spawn(process.execPath, ["-e", code, ...args], { env: env ?? process.env, cwd, detached, stdio: ["pipe", "pipe", "pipe"] });
	const ready = new Promise((resolve, reject) => {
		let buf = "";
		child.stdout.on("data", (d) => {
			buf += d;
			const m = buf.match(/READY ?(.*)\n/);
			if (m) resolve(m[1] ? JSON.parse(m[1]) : null);
		});
		child.on("exit", (c, s) => reject(new Error(`child exited before READY (${c ?? s}): ${buf}`)));
	});
	return { child, ready };
}

export function waitExit(child) {
	return new Promise((r) => (child.exitCode !== null || child.signalCode !== null ? r() : child.once("exit", () => r())));
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function summary(name) {
	const fail = results.filter((r) => r.status === "FAIL").length;
	const pass = results.filter((r) => r.status === "PASS").length;
	console.log(`\n${name}: ${pass} PASS, ${fail} FAIL, ${results.length - pass - fail} INFO (${process.platform} ${process.arch}, node ${process.version})`);
	if (process.env.FEASIBILITY_JSON) {
		console.log(`JSON ${JSON.stringify({ name, platform: process.platform, node: process.version, results })}`);
	}
	process.exitCode = fail ? 1 : 0;
}
