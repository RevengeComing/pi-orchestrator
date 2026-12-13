/**
 * Second review round: reload, authorization, recovery and publication share one transaction boundary.
 * The observer checks the invariants at the moment of every READY publication and every transition entry, not only
 * the final state (spec §5.6; ADR-0002 §3.2–§3.4, §4.5; ADR-0010 §5.2 amendment).
 */
import { describe, expect, it } from "vitest";
import type { ConfigState, ModeManager } from "../src/manager.ts";
import { EVENT_CHANGED } from "../src/protocol.ts";
import type { Binding, ManagerState } from "../src/state.ts";
import type { FakePi } from "./fake-pi.ts";
import { baseConfig, makeManager, okState, readyManager } from "./helpers.ts";

type Cfg = { modes: Record<string, Record<string, unknown>>; [k: string]: unknown };
const cfgWith = (f: (c: Cfg) => void, base: Record<string, unknown> = baseConfig()): Record<string, unknown> => {
	const c = structuredClone(base) as Cfg;
	f(c);
	return c;
};
const project = (cs: ConfigState): ConfigState => ({ ...cs, source: "project" });
const agent = (cs: ConfigState): ConfigState => ({ ...cs, source: "agent" });
const blockCode = (s: ManagerState) => (s.s === "BLOCKED" ? s.code : undefined);
const INSTANCE = "AAAAAAAAAAAAAAAAAAAAAA";

/**
 * Records violations of the transaction invariants as they happen:
 * - READY/RUNNING is published only when the committed configuration is the one the mode binding was verified under
 *   (instructions, policies and hash agree) and that configuration is authorized at that moment;
 * - an UNMANAGED publication never exposes a tool denied by the committed configuration, and the runtime is within it;
 * - an ok:false entry that reports stateAfter READY is written only in such a consistent state;
 * - an ok:true entry describes the committed target (its configHash and applied model equal the runtime target); it is
 *   journal evidence, not a READY publication, so it is checked separately.
 */
function watchConsistency(mgr: ModeManager, pi: FakePi, authorizedNow: () => boolean = () => true) {
	const violations: string[] = [];
	const readyPublications: Array<{ at: number; binding: Binding }> = [];
	let seq = 0;
	const consistent = (where: string) => {
		const st = mgr.state;
		if (st.s !== "READY" && st.s !== "RUNNING") return;
		const cs = mgr.configStatus;
		if (cs.status !== "ok") return void violations.push(`${where}: serving without a committed configuration`);
		if (cs.source === "project" && !authorizedNow()) violations.push(`${where}: serving an unauthorized project configuration`);
		const b = st.binding;
		if (b.kind === "mode") {
			if (b.expected.configHash !== cs.config.hash) violations.push(`${where}: binding hash ${b.expected.configHash.slice(0, 8)} ≠ committed ${cs.config.hash.slice(0, 8)}`);
			if (mgr.modeInstructions() !== (cs.config.modes.get(b.modeId)?.instructionText || undefined)) violations.push(`${where}: instructions do not belong to the committed config`);
		} else {
			const denied = b.toolCeiling.filter((t) => cs.config.deniedTools.includes(t));
			if (denied.length) violations.push(`${where}: UNMANAGED ceiling exposes denied ${denied.join(",")}`);
			const outside = pi.active.filter((t) => !b.toolCeiling.includes(t));
			if (outside.length) violations.push(`${where}: runtime tools ${outside.join(",")} outside the UNMANAGED ceiling`);
		}
	};
	const emit = pi.emit.bind(pi);
	pi.emit = (event: string, payload: unknown) => {
		const p = payload as { state?: string; binding?: Binding };
		if (event === EVENT_CHANGED && (p.state === "READY" || p.state === "RUNNING") && p.binding) {
			readyPublications.push({ at: ++seq, binding: p.binding });
			consistent(`publication(${p.state})`);
		}
		emit(event, payload);
	};
	const append = pi.appendEntry.bind(pi);
	pi.appendEntry = (customType: string, data: unknown) => {
		const d = data as { ok?: boolean; stateAfter?: { state: string }; configHash?: string; applied?: { provider: string; modelId: string; thinkingLevel: string } };
		if (customType === "mode-manager.transition") {
			seq++;
			if (d.ok === false && d.stateAfter?.state === "READY") consistent("failure entry(stateAfter READY)");
			if (d.ok === true && d.applied) {
				if (pi.current?.provider !== d.applied.provider || pi.current?.id !== d.applied.modelId || pi.thinking !== d.applied.thinkingLevel) {
					violations.push("committed entry does not describe the runtime");
				}
			}
		}
		append(customType, data);
	};
	return { violations, readyPublications, mark: () => seq };
}

const okEntries = (pi: FakePi) => pi.transitionEntries().filter((e) => e.ok === true).length;

function holdAt(step: string, target?: string) {
	let release!: () => void;
	let armed = false;
	const reached = { value: false };
	const held = new Promise<void>((r) => (release = r));
	return {
		arm: () => (armed = true),
		release: () => release(),
		reached,
		hooks: {
			beforeStep: async (s: string, t: string) => {
				if (armed && s === step && (!target || t === target)) {
					armed = false;
					reached.value = true;
					await held;
				}
			},
		},
	};
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("restart-required failures stay restart-required (finding 1)", () => {
	it("unsupported protocol: an invalid and then a valid /mode reload never clear BLOCKED(PROTOCOL_UNSUPPORTED)", async () => {
		const { mgr, pi } = makeManager({ requestedProtocol: 99, instanceIdRaw: INSTANCE, configState: { status: "invalid", path: "/x", message: "CONFIG_PARSE: x" } });
		await mgr.initialize("startup");
		expect(blockCode(mgr.state)).toBe("PROTOCOL_UNSUPPORTED");
		const n = pi.notifications.length;
		const model = { ...pi.current };
		const r1 = await mgr.reload({ status: "invalid", path: "/x", message: "CONFIG_PARSE: still" });
		expect(r1.ok).toBe(false);
		expect(blockCode(mgr.state)).toBe("PROTOCOL_UNSUPPORTED");
		const r2 = await mgr.reload(okState());
		expect(r2.ok).toBe(false);
		expect(r2.message).toContain("restart Pi");
		expect(blockCode(mgr.state)).toBe("PROTOCOL_UNSUPPORTED");
		expect((await mgr.transition("plan", "user")).ok).toBe(false);
		expect(blockCode(mgr.state)).toBe("PROTOCOL_UNSUPPORTED");
		expect(okEntries(pi)).toBe(0);
		expect(pi.current).toEqual(model);
		expect(pi.notifications.slice(n).some((x) => x.message.includes("CONFIG_INVALID"))).toBe(false);
	});

	it("unsupported Pi version: the same holds for PI_UNSUPPORTED (invalid config at startup)", async () => {
		const { mgr, pi } = makeManager({
			compat: { ok: false, code: "PI_UNSUPPORTED", message: "Pi 9.9.9 is not supported" },
			configState: { status: "invalid", path: "/x", message: "CONFIG_PARSE: x" },
		});
		await mgr.initialize("startup");
		expect(blockCode(mgr.state)).toBe("PI_UNSUPPORTED");
		await mgr.reload({ status: "invalid", path: "/x", message: "bad" });
		expect(blockCode(mgr.state)).toBe("PI_UNSUPPORTED");
		await mgr.reload(okState());
		expect(blockCode(mgr.state)).toBe("PI_UNSUPPORTED");
		expect(okEntries(pi)).toBe(0);
	});
});

describe("deferred reload, drift, trust revocation and recovery (finding 2)", () => {
	const changed = () => project(okState(cfgWith((c) => (c.modes.plan.instructions = "NEW"))));

	it("BLOCKED before settle discards the pending reload; /mode recovery cannot reactivate the revoked project config", async () => {
		let trusted = true;
		const { mgr, pi } = await readyManager({ configState: project(okState()), authorize: () => trusted, reloadConfig: changed });
		const w = watchConsistency(mgr, pi, () => trusted);
		const committed = mgr.config!.hash;
		mgr.onAgentStart();
		const r = await mgr.reload(changed());
		expect(r.message).toContain("deferred");
		expect(mgr.stale).toBe(true);
		trusted = false;
		pi.thinking = "low"; // drift during the run
		mgr.checkDrift("turn_start");
		expect(blockCode(mgr.state)).toBe("DRIFT");
		expect(mgr.stale).toBe(false);
		expect(pi.notifications.some((n) => n.message.includes("pending configuration reload was discarded"))).toBe(true);
		await mgr.onAgentSettled();
		pi.idle = true;
		const before = okEntries(pi);
		const rec = await mgr.transition("plan", "user");
		expect(rec.ok).toBe(false);
		expect(blockCode(mgr.state)).toBe("CONFIG_INVALID");
		expect(pi.thinking).toBe("low"); // no Pi mutation
		expect(okEntries(pi)).toBe(before);
		expect(mgr.config?.hash).toBe(committed);
		expect(w.violations).toEqual([]);
	});

	it("control: without revocation the recovery works, under the committed configuration (the pending reload was discarded)", async () => {
		const { mgr, pi } = await readyManager({ configState: project(okState()), authorize: () => true, reloadConfig: changed });
		const w = watchConsistency(mgr, pi);
		const committed = mgr.config!.hash;
		mgr.onAgentStart();
		await mgr.reload(changed());
		pi.thinking = "low";
		mgr.checkDrift("turn_start");
		await mgr.onAgentSettled();
		const rec = await mgr.transition("plan", "user");
		expect(rec.ok).toBe(true);
		expect(mgr.state.s).toBe("READY");
		expect(mgr.config?.hash).toBe(committed);
		expect(mgr.modeInstructions()).toBe("PLAN");
		expect(w.violations).toEqual([]);
	});

	it("a transition with an already revoked committed project config blocks (decision 1), without touching Pi", async () => {
		let trusted = true;
		const { mgr, pi } = await readyManager({ configState: project(okState()), authorize: () => trusted });
		trusted = false;
		const model = { ...pi.current };
		const r = await mgr.transition("build", "user");
		expect(r.ok).toBe(false);
		expect(blockCode(mgr.state)).toBe("CONFIG_INVALID");
		expect(pi.current).toEqual(model);
	});
});

describe("failed reload never publishes READY with an inconsistent configuration (finding 3)", () => {
	it("re-apply fails at T1: every READY publication and READY failure entry is consistent at that moment", async () => {
		const { mgr, pi } = await readyManager();
		const w = watchConsistency(mgr, pi);
		const r = await mgr.reload(okState(cfgWith((c) => ((c.modes.plan.modelId = "missing"), (c.modes.plan.instructions = "NEW")))));
		expect(r.ok).toBe(false);
		expect(mgr.state.s).toBe("READY");
		expect(w.violations).toEqual([]);
	});

	it("re-apply fails after mutation (setModel refused, verified rollback): consistent at publication", async () => {
		const { mgr, pi } = await readyManager();
		const w = watchConsistency(mgr, pi);
		pi.fail.setModel = "false";
		pi.fail.setModelOnlyFor = "deepseek/pro";
		const r = await mgr.reload(okState(cfgWith((c) => ((c.modes.plan.provider = "deepseek"), (c.modes.plan.modelId = "pro"), (c.modes.plan.instructions = "NEW")))));
		expect(r.ok).toBe(false);
		expect(mgr.state.s).toBe("READY");
		expect(w.violations).toEqual([]);
	});

	it("T7 describes the candidate while the old configuration stays committed until publication", async () => {
		const { mgr, pi } = await readyManager();
		const before = mgr.configStatus;
		const next = agent(okState(cfgWith(c => c.modes.plan.instructions = "next")));
		const append = pi.appendEntry.bind(pi);
		const observed: unknown[] = [];
		pi.appendEntry = (type, data) => {
			if (type === "mode-manager.transition") {
				observed.push([mgr.state.s, mgr.configStatus === before, (data as { configHash: string }).configHash]);
			}
			append(type, data);
		};
		const w = watchConsistency(mgr, pi);
		expect((await mgr.reload(next)).ok).toBe(true);
		expect(observed).toEqual([["TRANSITIONING", true, next.status === "ok" && next.config.hash]]);
		expect(mgr.configStatus).toBe(next);
		expect(w.readyPublications).toHaveLength(1);
		expect(w.violations).toEqual([]);
	});

	it("successful re-apply: READY is published only after the new configuration is committed", async () => {
		const { mgr, pi } = await readyManager();
		const w = watchConsistency(mgr, pi);
		const r = await mgr.reload(okState(cfgWith((c) => ((c.modes.plan.thinkingLevel = "max"), (c.modes.plan.instructions = "NEW")))));
		expect(r.ok).toBe(true);
		expect(mgr.modeInstructions()).toBe("NEW");
		expect(w.readyPublications.length).toBeGreaterThan(0);
		expect(w.violations).toEqual([]);
	});
});

describe("trust revocation during an asynchronous transition (finding 4)", () => {
	it("candidate project config, revoked while held at T3: nothing committed, no READY, BLOCKED(CONFIG_INVALID)", async () => {
		let trusted = true;
		const h = holdAt("T3");
		const { mgr, pi } = await readyManager({ configState: project(okState()), authorize: () => trusted, hooks: h.hooks });
		const w = watchConsistency(mgr, pi, () => trusted);
		const before = okEntries(pi);
		const start = w.mark();
		h.arm();
		const p = mgr.reload(project(okState(cfgWith((c) => (c.modes.plan.thinkingLevel = "max")))));
		await tick();
		expect(h.reached.value).toBe(true);
		trusted = false;
		h.release();
		const r = await p;
		expect(r.ok).toBe(false);
		expect(okEntries(pi)).toBe(before);
		expect(blockCode(mgr.state)).toBe("CONFIG_INVALID");
		expect(pi.thinking).toBe("high"); // runtime rolled back
		expect(w.readyPublications.filter((x) => x.at > start)).toEqual([]);
		expect(w.violations).toEqual([]);
	});

	it("positive control: global candidate, previous project config revoked meanwhile: the candidate commits", async () => {
		let trusted = true;
		const h = holdAt("T3");
		const { mgr, pi } = await readyManager({ configState: project(okState()), authorize: () => trusted, hooks: h.hooks });
		const w = watchConsistency(mgr, pi, () => trusted);
		h.arm();
		const next = agent(okState(cfgWith((c) => (c.modes.plan.thinkingLevel = "max"))));
		const p = mgr.reload(next);
		await tick();
		trusted = false;
		h.release();
		expect((await p).ok).toBe(true);
		expect(mgr.state.s).toBe("READY");
		expect(mgr.configStatus.source).toBe("agent");
		expect(pi.thinking).toBe("max");
		expect(w.violations).toEqual([]);
	});

	it("rollback path: global candidate fails, previous project config revoked meanwhile: not restored, no READY", async () => {
		let trusted = true;
		const h = holdAt("T3");
		const { mgr, pi } = await readyManager({ configState: project(okState()), authorize: () => trusted, hooks: h.hooks });
		const w = watchConsistency(mgr, pi, () => trusted);
		pi.fail.setModel = "false";
		pi.fail.setModelOnlyFor = "deepseek/pro";
		const start = w.mark();
		h.arm();
		const p = mgr.reload(agent(okState(cfgWith((c) => ((c.modes.plan.provider = "deepseek"), (c.modes.plan.modelId = "pro"))))));
		await tick();
		trusted = false;
		h.release();
		const r = await p;
		expect(r.ok).toBe(false);
		expect(blockCode(mgr.state)).toBe("CONFIG_INVALID");
		expect(mgr.configStatus.source).toBe("agent"); // the revoked project config is not kept
		expect(w.readyPublications.filter((x) => x.at > start)).toEqual([]);
		expect(w.violations).toEqual([]);
	});

	it("/mode <id> from READY, revoked while held at T3: rolled back and BLOCKED, never committed", async () => {
		let trusted = true;
		const h = holdAt("T3", "build");
		const { mgr, pi } = await readyManager({ configState: project(okState()), authorize: () => trusted, hooks: h.hooks });
		const w = watchConsistency(mgr, pi, () => trusted);
		const before = okEntries(pi);
		const start = w.mark();
		h.arm();
		const p = mgr.transition("build", "user");
		await tick();
		trusted = false;
		h.release();
		expect((await p).ok).toBe(false);
		expect(okEntries(pi)).toBe(before);
		expect(blockCode(mgr.state)).toBe("CONFIG_INVALID");
		expect(pi.current?.provider).toBe("anthropic");
		expect(w.readyPublications.filter((x) => x.at > start)).toEqual([]);
		expect(w.violations).toEqual([]);
	});

	it("authorization lost after the durable T7 entry: the entry is kept as evidence, READY is not published", async () => {
		let calls = 0;
		let failFrom = Number.POSITIVE_INFINITY;
		const { mgr, pi } = await readyManager({ configState: project(okState()), authorize: () => ++calls < failFrom });
		const w = watchConsistency(mgr, pi);
		const before = okEntries(pi);
		const start = w.mark();
		failFrom = calls + 3; // T0 and pre-T7 pass; the check after the read-back fails
		const r = await mgr.transition("build", "user");
		expect(r.ok).toBe(false);
		expect(okEntries(pi)).toBe(before + 1); // durable entry not retracted
		expect(blockCode(mgr.state)).toBe("CONFIG_INVALID");
		expect(w.readyPublications.filter((x) => x.at > start)).toEqual([]);
	});
});

describe("activation boundaries", () => {
	it("missing or throwing authorization fails closed at startup", async () => {
		for (const authorize of [undefined, () => { throw new Error("unavailable"); }]) {
			const { mgr, pi } = makeManager({ configState: project(okState()), authorize });
			await mgr.initialize("startup");
			expect(blockCode(mgr.state)).toBe("CONFIG_INVALID");
			expect(okEntries(pi)).toBe(0);
		}
	});

	it("a busy rejection cannot leave a revoked project serving", async () => {
		let trusted = true;
		const { mgr, pi } = await readyManager({ configState: project(okState()), authorize: () => trusted });
		trusted = false;
		pi.pending = true;
		const result = await mgr.reload(agent(okState(cfgWith(c => c.modes.plan.instructions = "new"))));
		expect(result.ok).toBe(false);
		expect(blockCode(mgr.state)).toBe("CONFIG_INVALID");
		expect(pi.transitionEntries().at(-1)?.stateAfter).toMatchObject({ state: "BLOCKED" });
	});

	it("unreadable runtime after journal commit cannot strand a transition or publish READY", async () => {
		const { mgr, pi } = await readyManager();
		const w = watchConsistency(mgr, pi);
		const append = pi.appendEntry.bind(pi);
		pi.appendEntry = (type, data) => {
			append(type, data);
			pi.getActiveTools = () => { throw new Error("unable to read tools"); };
		};
		const before = okEntries(pi);
		expect((await mgr.transition("build", "user")).ok).toBe(false);
		expect(okEntries(pi)).toBe(before + 1);
		expect(blockCode(mgr.state)).toBe("APPLY_FAILED");
		expect(w.readyPublications).toEqual([]);
	});

	it("settlement never publishes the revoked binding before processing a deferred reload", async () => {
		let trusted = true;
		const { mgr, pi } = await readyManager({ configState: project(okState()), authorize: () => trusted,
			reloadConfig: () => ({ status: "absent", source: "agent", path: "/agent" }) });
		mgr.onAgentStart();
		await mgr.reload(project(okState(cfgWith(c => c.modes.plan.instructions = "next"))));
		const w = watchConsistency(mgr, pi, () => trusted);
		trusted = false;
		await mgr.onAgentSettled();
		expect(blockCode(mgr.state)).toBe("CONFIG_INVALID");
		expect(w.readyPublications).toEqual([]);
	});

	it("T1 rejection does not restore READY after concurrent runtime drift", async () => {
		const h = holdAt("T1");
		const { mgr, pi } = await readyManager({ hooks: h.hooks });
		const w = watchConsistency(mgr, pi);
		h.arm();
		const p = mgr.reload(okState(cfgWith(c => c.modes.plan.modelId = "missing")));
		await tick();
		pi.thinking = "low";
		h.release();
		expect((await p).ok).toBe(false);
		expect(blockCode(mgr.state)).toBe("ROLLBACK_FAILED");
		expect(w.readyPublications).toEqual([]);
	});

	it("post-append runtime mismatch retains T7 evidence without T8 READY", async () => {
		const { mgr, pi } = await readyManager();
		const w = watchConsistency(mgr, pi);
		const append = pi.appendEntry.bind(pi);
		pi.appendEntry = (type, data) => { append(type, data); pi.thinking = "low"; };
		const before = okEntries(pi);
		expect((await mgr.transition("build", "user")).ok).toBe(false);
		expect(okEntries(pi)).toBe(before + 1);
		expect(blockCode(mgr.state)).toBe("APPLY_FAILED");
		expect(w.readyPublications).toEqual([]);
	});
});

describe("configuration-level tool denials apply to UNMANAGED, monotonically (finding 5)", () => {
	const withOverride = (f: (c: Cfg) => void = () => {}) => cfgWith((c) => ((c.allowManualOverride = true), f(c)));

	async function unmanagedWithGitDiff() {
		const r = await readyManager({ cfg: withOverride() });
		r.pi.registered.add("git_diff");
		expect((await r.mgr.transition("review", "user")).ok).toBe(true);
		expect(r.mgr.modeOff().ok).toBe(true);
		expect(r.mgr.allowlist()).toContain("git_diff");
		return r;
	}

	it("allow → deny → lift the denial: the tool stays unavailable until a managed transition", async () => {
		const { mgr, pi } = await unmanagedWithGitDiff();
		const w = watchConsistency(mgr, pi);
		const deny = await mgr.reload(okState(withOverride((c) => (c.deniedTools = ["git_diff"]))));
		expect(deny.ok).toBe(true);
		expect(mgr.allowlist()).not.toContain("git_diff");
		expect(mgr.toolAllowed("git_diff", {}).allow).toBe(false);
		expect(pi.active).not.toContain("git_diff");
		await mgr.reload(okState(withOverride()));
		expect(mgr.allowlist()).not.toContain("git_diff");
		expect(mgr.toolAllowed("git_diff", {}).allow).toBe(false);
		await mgr.reload(okState(withOverride((c) => (c.modes.review.optionalTools = ["git_diff", "orch_submit", "bash"]))));
		expect(mgr.allowlist()).not.toContain("bash"); // never widened by a reload
		expect(mgr.state.s === "READY" && mgr.state.binding.kind).toBe("unmanaged");
		expect(w.violations).toEqual([]);
		expect((await mgr.transition("review", "user")).ok).toBe(true); // explicit managed binding
		expect(mgr.allowlist()).toContain("git_diff");
	});

	it("failed narrowing never publishes a candidate ceiling or serving state", async () => {
		const { mgr, pi } = await unmanagedWithGitDiff();
		const before = mgr.configStatus;
		const w = watchConsistency(mgr, pi);
		const observed: boolean[] = [];
		pi.setActiveTools = () => { observed.push(mgr.configStatus === before); }; // silently ignored
		const r = await mgr.reload(okState(withOverride(c => c.deniedTools = ["git_diff"])));
		expect(r.ok).toBe(false);
		expect(observed).toEqual([true]);
		expect(blockCode(mgr.state)).toBe("TOOLS_DRIFT");
		expect(mgr.toolAllowed("git_diff", {}).allow).toBe(false);
		expect(w.readyPublications).toEqual([]);
	});

	it("allowedProviders no longer containing the UNMANAGED model blocks without publishing READY under it", async () => {
		const { mgr, pi } = await unmanagedWithGitDiff();
		const w = watchConsistency(mgr, pi);
		const start = w.mark();
		const only = cfgWith((c) => {
			c.allowManualOverride = true;
			c.allowedProviders = ["deepseek"];
			c.defaultMode = "build";
			c.modes = { build: c.modes.build, explore: c.modes.explore };
		});
		const r = await mgr.reload(okState(only));
		expect(r.ok).toBe(false);
		expect(blockCode(mgr.state)).toBe("DRIFT");
		expect(w.readyPublications.filter((x) => x.at > start)).toEqual([]);
	});
});
