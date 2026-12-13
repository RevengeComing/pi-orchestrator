/**
 * Runtime application primitives for transitions (ADR-0002 §4.1 T2–T6, §4.2 runtime rollback, §5.1 verification).
 * The orchestration of steps, entries and state lives in manager.ts.
 */
import type { ModelHandle, ModelRef, PiPort } from "./pi-port.ts";
import type { EffectiveConfig } from "./state.ts";
import type { ResolvedTarget } from "./resolve.ts";

export interface RuntimeSnapshot {
	model?: ModelHandle;
	modelRef?: ModelRef;
	thinkingLevel: string;
	tools: string[];
}

export interface Mismatch {
	field: "provider" | "modelId" | "api" | "thinkingLevel" | "tools" | "endpoint";
	expected: string;
	actual: string;
}

export function sameModel(a: ModelRef | undefined, b: ModelRef | undefined): boolean {
	return !!a && !!b && a.provider === b.provider && a.id === b.id;
}

export function snapshot(port: PiPort): RuntimeSnapshot {
	const ref = port.currentModel();
	const model = ref ? port.findModel(ref.provider, ref.id) : undefined;
	return { model, modelRef: ref, thinkingLevel: port.getThinkingLevel(), tools: [...port.getActiveTools()].sort() };
}

/** T3: setModel only when provider/id differ. Throws on failure. */
export async function applyModel(port: PiPort, target: ResolvedTarget): Promise<void> {
	if (sameModel(port.currentModel(), target.model.ref)) return;
	let ok: boolean;
	try {
		ok = await port.setModel(target.model);
	} catch (e) {
		throw new StepError("SET_MODEL_FAILED", `setModel threw: ${(e as Error).message}`);
	}
	if (!ok) throw new StepError("SET_MODEL_FAILED", `setModel refused ${target.model.ref.provider}/${target.model.ref.id} (no credentials configured)`);
}

export class StepError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly mismatch?: Mismatch,
	) {
		super(message);
	}
}

/** T6: compare the complete effective configuration with the expectation. */
export function verify(port: PiPort, expected: EffectiveConfig): Mismatch | undefined {
	const m = port.currentModel();
	if (!m) return { field: "provider", expected: expected.provider, actual: "(no model)" };
	if (m.provider !== expected.provider) return { field: "provider", expected: expected.provider, actual: m.provider };
	if (m.id !== expected.modelId) return { field: "modelId", expected: expected.modelId, actual: m.id };
	if (m.api !== expected.api) return { field: "api", expected: expected.api, actual: m.api };
	if (m.baseUrl !== expected.endpoint.modelBaseUrl) {
		return { field: "endpoint", expected: expected.endpoint.modelBaseUrl, actual: m.baseUrl };
	}
	const thinking = port.getThinkingLevel();
	if (thinking !== expected.thinkingLevel) return { field: "thinkingLevel", expected: expected.thinkingLevel, actual: thinking };
	const tools = [...port.getActiveTools()].sort();
	if (tools.join(",") !== expected.tools.join(",")) {
		return { field: "tools", expected: expected.tools.join(","), actual: tools.join(",") };
	}
	return undefined;
}

/** Runtime rollback to a snapshot (model → thinking → tools), then read-back. Returns true when verified. */
export async function rollback(port: PiPort, snap: RuntimeSnapshot): Promise<boolean> {
	try {
		if (snap.model && !sameModel(port.currentModel(), snap.model.ref)) {
			const ok = await port.setModel(snap.model);
			if (!ok) return false;
		}
		port.setThinkingLevel(snap.thinkingLevel);
		port.setActiveTools(snap.tools);
	} catch {
		return false;
	}
	const m = port.currentModel();
	if (snap.modelRef && !sameModel(m, snap.modelRef)) return false;
	if (port.getThinkingLevel() !== snap.thinkingLevel) return false;
	return [...port.getActiveTools()].sort().join(",") === snap.tools.join(",");
}
