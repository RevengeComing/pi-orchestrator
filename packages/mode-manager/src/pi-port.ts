/**
 * The only seam between the mode manager logic and Pi (spec §5.1). Real adapter below; tests use a fake.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface ModelRef {
	provider: string;
	id: string;
	api: string;
	baseUrl: string;
}

export interface ModelHandle {
	ref: ModelRef;
	/** Opaque Pi model object. */
	raw: unknown;
}

export interface BranchEntry {
	id: string;
	type: string;
	customType?: string;
	data?: unknown;
}

export interface ProviderInfo {
	providerBaseUrl?: string;
	extensionOverride: boolean;
}

export interface PiPort {
	piVersion(): string;
	sessionId(): string;
	cwd(): string;
	currentModel(): ModelRef | undefined;
	findModel(provider: string, id: string): ModelHandle | undefined;
	hasConfiguredAuth(model: ModelHandle): boolean;
	supportedThinkingLevels(model: ModelHandle): string[];
	/** May throw (Pi's inner setModel throws when auth resolution fails). */
	setModel(model: ModelHandle): Promise<boolean>;
	getThinkingLevel(): string;
	setThinkingLevel(level: string): void;
	getActiveTools(): string[];
	setActiveTools(names: string[]): void;
	allToolNames(): string[];
	appendEntry(customType: string, data: unknown): void;
	branch(): BranchEntry[];
	isIdle(): boolean;
	hasPendingMessages(): boolean;
	abort(): void;
	providerInfo(provider: string): ProviderInfo;
	/** Effective transport setting ("auto" when unset). */
	transport(): string;
	notify(message: string, level: "info" | "warning" | "error"): void;
	setStatus(text: string | undefined): void;
	emit(event: string, payload: unknown): void;
	hasUI(): boolean;
}

export function toModelRef(m: unknown): ModelRef | undefined {
	if (!m || typeof m !== "object") return undefined;
	const o = m as { provider?: unknown; id?: unknown; api?: unknown; baseUrl?: unknown };
	if (typeof o.provider !== "string" || typeof o.id !== "string") return undefined;
	return { provider: o.provider, id: o.id, api: String(o.api ?? ""), baseUrl: String(o.baseUrl ?? "") };
}

export type SupportedLevelsFn = (model: unknown) => string[];

/**
 * Real adapter. `getCtx` returns the most recent ExtensionContext delivered by Pi; contexts are only read lazily so
 * the adapter never holds a stale session-bound object across session replacement (the extension instance itself is
 * recreated by Pi on replacement).
 */
export function createPiPort(
	pi: ExtensionAPI,
	getCtx: () => ExtensionContext | undefined,
	opts: { piVersion: string; supportedLevels: SupportedLevelsFn },
): PiPort {
	const ctx = (): ExtensionContext => {
		const c = getCtx();
		if (!c) throw new Error("pi-mode-manager: no extension context available yet");
		return c;
	};
	return {
		piVersion: () => opts.piVersion,
		sessionId: () => ctx().sessionManager.getSessionId(),
		cwd: () => ctx().cwd,
		currentModel: () => toModelRef(ctx().model),
		findModel: (provider, id) => {
			const m = ctx().modelRegistry.find(provider, id);
			const ref = toModelRef(m);
			return m && ref ? { ref, raw: m } : undefined;
		},
		hasConfiguredAuth: (h) => ctx().modelRegistry.hasConfiguredAuth(h.raw as never),
		supportedThinkingLevels: (h) => opts.supportedLevels(h.raw),
		setModel: (h) => pi.setModel(h.raw as never),
		getThinkingLevel: () => pi.getThinkingLevel(),
		setThinkingLevel: (level) => pi.setThinkingLevel(level as never),
		getActiveTools: () => [...pi.getActiveTools()],
		setActiveTools: (names) => pi.setActiveTools(names),
		allToolNames: () => pi.getAllTools().map((t) => t.name),
		appendEntry: (customType, data) => pi.appendEntry(customType, data),
		branch: () =>
			ctx()
				.sessionManager.getBranch()
				.map((e) => {
					const x = e as { id: string; type: string; customType?: string; data?: unknown };
					return { id: x.id, type: x.type, customType: x.customType, data: x.data };
				}),
		isIdle: () => ctx().isIdle(),
		hasPendingMessages: () => ctx().hasPendingMessages(),
		abort: () => ctx().abort(),
		providerInfo: (provider) => {
			const reg = ctx().modelRegistry;
			const p = reg.getProvider(provider) as { baseUrl?: string } | undefined;
			const override = !!(reg.getRegisteredProviderConfig(provider) || reg.getRegisteredNativeProvider(provider));
			return { providerBaseUrl: p?.baseUrl, extensionOverride: override };
		},
		transport: () => {
			const s = pi.getSettings() as { transport?: string };
			return s.transport ?? "auto";
		},
		notify: (message, level) => {
			const c = getCtx();
			if (c?.hasUI) c.ui.notify(message, level);
		},
		setStatus: (text) => {
			const c = getCtx();
			if (c?.hasUI) c.ui.setStatus("mode-manager", text);
		},
		emit: (event, payload) => pi.events.emit(event, payload),
		hasUI: () => !!getCtx()?.hasUI,
	};
}
