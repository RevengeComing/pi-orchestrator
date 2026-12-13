/**
 * Contract fixtures, mode-manager side (ADR-0001 C5).
 * - Producer: entries emitted by the implementation equal the worker-to-orchestrator fixtures (canonical JSON,
 *   normalised `at` and `commitToken`).
 * - Consumer: orchestrator-to-worker fixtures (argv, commands) are accepted by the mode manager's parsers.
 * - Invalid fixtures are rejected.
 * Regenerate (protocol v1 is unreleased until M2 ships): UPDATE_CONTRACT_FIXTURES=1 npx vitest run contract
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "../src/hash.ts";
import {
	HelloEntrySchema,
	INSTANCE_ID_RE,
	parseModeArgs,
	schemaErrors,
	ToolDriftEntrySchema,
	TransitionEntrySchema,
	UnmanagedEntrySchema,
} from "../src/protocol.ts";
import { baseConfig, makeManager, readyManager } from "./helpers.ts";

const ROOT = join(dirname(new URL(import.meta.url).pathname), "../../../contracts/mode-manager/v1");
const W2O = join(ROOT, "worker-to-orchestrator");
const O2W = join(ROOT, "orchestrator-to-worker");
const INVALID = join(ROOT, "invalid");
const INSTANCE = "AAAAAAAAAAAAAAAAAAAAAA";
const update = process.env.UPDATE_CONTRACT_FIXTURES === "1";

function normalize(v: unknown): unknown {
	const o = JSON.parse(JSON.stringify(v)) as Record<string, unknown>;
	if ("at" in o) o.at = "<at>";
	if ("commitToken" in o) o.commitToken = "<commitToken>";
	if ("sessionId" in o) o.sessionId = "<sessionId>";
	if ("configPath" in o) o.configPath = "<configPath>";
	return o;
}

function check(name: string, value: unknown): void {
	const file = join(W2O, `${name}.json`);
	const normalized = normalize(value);
	if (update || !existsSync(file)) {
		mkdirSync(W2O, { recursive: true });
		writeFileSync(file, `${JSON.stringify(normalized, null, 2)}\n`);
	}
	const fixture = JSON.parse(readFileSync(file, "utf8"));
	expect(canonicalJson(normalized)).toBe(canonicalJson(fixture));
}

function entryData(pi: { entries: Array<{ customType?: string; data?: unknown }> }, type: string, idx = -1): unknown {
	const list = pi.entries.filter((e) => e.customType === type);
	return list.at(idx)?.data;
}

describe("producer: worker-to-orchestrator fixtures", () => {
	it("hello.ok + transition.ok", async () => {
		const { mgr, pi } = makeManager({ requestedProtocol: 1, instanceIdRaw: INSTANCE, agentMode: "plan" });
		await mgr.initialize("startup");
		check("transition.ok", entryData(pi, "mode-manager.transition", 0));
		const hello = entryData(pi, "mode-manager.hello") as { init: { transitionEntryId?: string } };
		hello.init.transitionEntryId = "<entryId>";
		check("hello.ok", hello);
	});

	it("hello.blocked (configured model missing) and hello.protocol-unsupported", async () => {
		const cfg = baseConfig() as { modes: Record<string, Record<string, unknown>> };
		cfg.modes.plan.modelId = "missing";
		const a = makeManager({ cfg, requestedProtocol: 1, instanceIdRaw: INSTANCE });
		await a.mgr.initialize("startup");
		check("hello.blocked", entryData(a.pi, "mode-manager.hello"));
		const b = makeManager({ requestedProtocol: 2, instanceIdRaw: INSTANCE });
		await b.mgr.initialize("startup");
		check("hello.protocol-unsupported", entryData(b.pi, "mode-manager.hello"));
	});

	it("transition failures: agent-busy, model-not-found, verify, duplicate-request", async () => {
		const { mgr, pi } = await readyManager({ requestedProtocol: 1, instanceIdRaw: INSTANCE });
		pi.idle = false;
		await mgr.transition("build", "rpc", "t1.0");
		check("transition.fail.agent-busy", entryData(pi, "mode-manager.transition"));
		pi.idle = true;
		const cfg2 = baseConfig() as { modes: Record<string, Record<string, unknown>> };
		cfg2.modes.build.modelId = "nope";
		const b = await readyManager({ cfg: cfg2, requestedProtocol: 1, instanceIdRaw: INSTANCE });
		await b.mgr.transition("build", "rpc", "t2.0");
		check("transition.fail.model-not-found", entryData(b.pi, "mode-manager.transition"));
		const c = await readyManager({ requestedProtocol: 1, instanceIdRaw: INSTANCE });
		c.pi.fail.toolsIgnored = true;
		await c.mgr.transition("build", "rpc", "t3.0");
		check("transition.fail.verify", entryData(c.pi, "mode-manager.transition"));
		const d = await readyManager({ requestedProtocol: 1, instanceIdRaw: INSTANCE });
		await d.mgr.transition("build", "rpc", "t4.0");
		await d.mgr.transition("build", "rpc", "t4.0");
		const dup = entryData(d.pi, "mode-manager.transition") as { error: { originalEntryId?: string } };
		dup.error.originalEntryId = "<entryId>";
		check("transition.fail.duplicate-request", dup);
	});

	it("unmanaged.external-model-change and tool-drift.extra-and-missing", async () => {
		const a = await readyManager({ cfg: { ...baseConfig(), allowManualOverride: true }, requestedProtocol: 1, instanceIdRaw: INSTANCE });
		a.pi.current = { provider: "deepseek", id: "flash", api: "openai-completions", baseUrl: "https://api.deepseek.com" };
		a.mgr.onExternalModelOrThinkingChange("model_select");
		check("unmanaged.external-model-change", entryData(a.pi, "mode-manager.unmanaged"));
		const b = await readyManager({ requestedProtocol: 1, instanceIdRaw: INSTANCE });
		b.pi.registered.add("late_tool");
		b.pi.active.push("late_tool");
		b.pi.registered.delete("grep");
		b.pi.active = b.pi.active.filter((t) => t !== "grep");
		b.mgr.checkDrift("turn_start");
		check("tool-drift.extra-and-missing", entryData(b.pi, "mode-manager.tool-drift"));
	});

	it("every worker-to-orchestrator fixture validates against its strict schema", () => {
		for (const f of readdirSync(W2O)) {
			const data = JSON.parse(readFileSync(join(W2O, f), "utf8"));
			const schema = f.startsWith("hello")
				? HelloEntrySchema
				: f.startsWith("transition")
					? TransitionEntrySchema
					: f.startsWith("unmanaged")
						? UnmanagedEntrySchema
						: ToolDriftEntrySchema;
			expect([f, schemaErrors(schema, data)]).toEqual([f, []]);
		}
	});
});

describe("consumer: orchestrator-to-worker fixtures", () => {
	it("argv.start: flags carry valid values", () => {
		const argv = JSON.parse(readFileSync(join(O2W, "argv.start.json"), "utf8")) as { argv: string[] };
		const get = (f: string) => argv.argv[argv.argv.indexOf(f) + 1];
		expect(get("--mode-protocol")).toBe("1");
		expect(INSTANCE_ID_RE.test(get("--mode-instance"))).toBe(true);
		expect(argv.argv).toContain("--mode-strict");
		expect(get("--agent-mode")).toMatch(/^[a-z][a-z0-9-]*$/);
		expect(get("--mode-config")).toMatch(/^\//);
	});
	it("command.switch: parsed as a switch with request token", () => {
		const cmds = JSON.parse(readFileSync(join(O2W, "command.switch.json"), "utf8")) as { valid: string[]; invalid: string[] };
		for (const c of cmds.valid) expect(parseModeArgs(c.replace(/^\/mode\s*/, "")).kind).toBe("switch");
		for (const c of cmds.invalid) expect(parseModeArgs(c.replace(/^\/mode\s*/, "")).kind).toBe("invalid");
	});
});

describe("invalid fixtures are rejected", () => {
	for (const f of existsSync(INVALID) ? readdirSync(INVALID) : []) {
		it(f, () => {
			const data = JSON.parse(readFileSync(join(INVALID, f), "utf8"));
			const schema = f.startsWith("hello") ? HelloEntrySchema : TransitionEntrySchema;
			expect(schemaErrors(schema, data).length).toBeGreaterThan(0);
		});
	}
});
