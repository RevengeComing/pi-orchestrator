/**
 * Fake PiPort reproducing the Pi 1.9.1 behaviours the mode manager depends on (ADR-0002 §1):
 * - setModel resets the thinking level to a default (V1), appends nothing visible here;
 * - setThinkingLevel clamps silently to supported levels (V2);
 * - setActiveTools ignores unknown names silently (V3);
 * - appendEntry pushes to the branch; on persist failure Pi removes the entry and rethrows (V14).
 * Fault injection switches let tests break each step.
 */
import type { BranchEntry, ModelHandle, ModelRef, PiPort, ProviderInfo } from "../src/pi-port.ts";

export interface FakeModel extends ModelRef {
	levels: string[];
	auth?: boolean;
}

export class FakePi implements PiPort {
	models = new Map<string, FakeModel>();
	current: ModelRef | undefined;
	thinking = "off";
	defaultThinkingOnSwitch = "off";
	registered = new Set<string>(["read", "grep", "find", "ls", "bash", "edit", "write"]);
	active: string[] = ["read", "bash", "edit", "write"];
	entries: BranchEntry[] = [];
	idle = true;
	pending = false;
	aborts = 0;
	notifications: Array<{ message: string; level: string }> = [];
	statuses: Array<string | undefined> = [];
	events: Array<{ event: string; payload: unknown }> = [];
	providers = new Map<string, ProviderInfo>();
	transportSetting = "auto";
	version = "1.9.1";
	session = "11111111-2222-3333-4444-555555555555";
	workdir = "/work/repo";
	private seq = 0;

	// fault injection
	fail: {
		setModel?: "false" | "throw";
		setModelOnlyFor?: string; // provider/id that fails
		thinkingIgnored?: boolean; // setThinkingLevel has no effect
		toolsIgnored?: boolean; // setActiveTools has no effect
		appendThrowBeforeMemory?: boolean; // Pi removed the entry and rethrew
		appendThrowAfterMemory?: boolean; // entry is in memory but the call threw
		appendSilentlyLost?: boolean; // no throw, entry not visible
		branchThrows?: boolean;
		statusThrows?: boolean;
		rollbackSetModelFalse?: boolean; // setModel fails when switching back
		onlyEntryType?: string; // restrict append faults to this customType
	} = {};

	addModel(m: FakeModel): void {
		this.models.set(`${m.provider}/${m.id}`, m);
	}

	piVersion(): string {
		return this.version;
	}
	sessionId(): string {
		return this.session;
	}
	cwd(): string {
		return this.workdir;
	}
	currentModel(): ModelRef | undefined {
		return this.current ? { ...this.current } : undefined;
	}
	findModel(provider: string, id: string): ModelHandle | undefined {
		const m = this.models.get(`${provider}/${id}`);
		return m ? { ref: { provider: m.provider, id: m.id, api: m.api, baseUrl: m.baseUrl }, raw: m } : undefined;
	}
	hasConfiguredAuth(h: ModelHandle): boolean {
		return (h.raw as FakeModel).auth !== false;
	}
	supportedThinkingLevels(h: ModelHandle): string[] {
		return [...(h.raw as FakeModel).levels];
	}
	async setModel(h: ModelHandle): Promise<boolean> {
		const key = `${h.ref.provider}/${h.ref.id}`;
		const targeted = !this.fail.setModelOnlyFor || this.fail.setModelOnlyFor === key;
		if (this.fail.rollbackSetModelFalse && this.current && key !== `${this.current.provider}/${this.current.id}`) {
			// allow forward switch, fail backward switch (handled by tests toggling)
		}
		if (this.fail.setModel && targeted) {
			if (this.fail.setModel === "throw") throw new Error("No API key for provider");
			return false;
		}
		const m = h.raw as FakeModel;
		if (m.auth === false) return false;
		this.current = { provider: m.provider, id: m.id, api: m.api, baseUrl: m.baseUrl };
		this.thinking = clamp(this.defaultThinkingOnSwitch, m.levels);
		return true;
	}
	getThinkingLevel(): string {
		return this.thinking;
	}
	setThinkingLevel(level: string): void {
		if (this.fail.thinkingIgnored) return;
		const m = this.current ? this.models.get(`${this.current.provider}/${this.current.id}`) : undefined;
		this.thinking = m ? clamp(level, m.levels) : level;
	}
	getActiveTools(): string[] {
		return [...this.active];
	}
	setActiveTools(names: string[]): void {
		if (this.fail.toolsIgnored) return;
		this.active = names.filter((n) => this.registered.has(n));
	}
	allToolNames(): string[] {
		return [...this.registered];
	}
	appendEntry(customType: string, data: unknown): void {
		const applies = !this.fail.onlyEntryType || this.fail.onlyEntryType === customType;
		const entry: BranchEntry = { id: `e${++this.seq}`, type: "custom", customType, data: structuredClone(data) };
		if (applies && this.fail.appendThrowBeforeMemory) throw new Error("persist failed (removed from memory)");
		if (applies && this.fail.appendSilentlyLost) return;
		this.entries.push(entry);
		if (applies && this.fail.appendThrowAfterMemory) throw new Error("persist reported failure after append");
	}
	branch(): BranchEntry[] {
		if (this.fail.branchThrows) throw new Error("branch unreadable");
		return this.entries.map((e) => ({ ...e }));
	}
	isIdle(): boolean {
		return this.idle;
	}
	hasPendingMessages(): boolean {
		return this.pending;
	}
	abort(): void {
		this.aborts++;
	}
	providerInfo(provider: string): ProviderInfo {
		return this.providers.get(provider) ?? { providerBaseUrl: undefined, extensionOverride: false };
	}
	transport(): string {
		return this.transportSetting;
	}
	notify(message: string, level: "info" | "warning" | "error"): void {
		this.notifications.push({ message, level });
	}
	setStatus(text: string | undefined): void {
		if (this.fail.statusThrows) throw new Error("status failed");
		this.statuses.push(text);
	}
	emit(event: string, payload: unknown): void {
		this.events.push({ event, payload });
	}
	hasUI(): boolean {
		return true;
	}

	transitionEntries(): Array<Record<string, unknown>> {
		return this.entries.filter((e) => e.customType === "mode-manager.transition").map((e) => e.data as Record<string, unknown>);
	}
}

const ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/** Clamp like Pi: nearest supported level (prefers lower, then higher). */
export function clamp(level: string, levels: string[]): string {
	if (levels.includes(level)) return level;
	const idx = ORDER.indexOf(level);
	for (let d = 1; d < ORDER.length; d++) {
		const up = ORDER[idx + d];
		if (up && levels.includes(up)) return up;
		const down = ORDER[idx - d];
		if (down && levels.includes(down)) return down;
	}
	return levels[0] ?? "off";
}

export function standardFake(): FakePi {
	const pi = new FakePi();
	pi.addModel({ provider: "anthropic", id: "opus", api: "anthropic-messages", baseUrl: "https://api.anthropic.com", levels: ["low", "medium", "high", "xhigh", "max"] });
	pi.addModel({ provider: "deepseek", id: "pro", api: "openai-completions", baseUrl: "https://api.deepseek.com", levels: ["off", "high", "max"] });
	pi.addModel({ provider: "deepseek", id: "flash", api: "openai-completions", baseUrl: "https://api.deepseek.com", levels: ["off", "low", "high", "max"] });
	pi.addModel({ provider: "openai-codex", id: "sol", api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api", levels: ["minimal", "low", "medium", "high", "xhigh", "max"] });
	pi.addModel({ provider: "radius", id: "kimi", api: "pi-messages", baseUrl: "https://radius.pi.dev/v1", levels: ["off", "low", "high", "max"], auth: false });
	pi.addModel({ provider: "router", id: "auto", api: "pi-virtual", baseUrl: "", levels: ["off"] });
	pi.current = { provider: "radius", id: "kimi", api: "pi-messages", baseUrl: "https://radius.pi.dev/v1" };
	return pi;
}
