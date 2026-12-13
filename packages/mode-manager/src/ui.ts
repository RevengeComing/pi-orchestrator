/**
 * Text rendering for /mode list and /mode status (spec §5.6). Pure functions.
 */
import type { LoadedConfig } from "./config.ts";
import type { ModeManager } from "./manager.ts";
import { bindingOf } from "./state.ts";

export const VERIFIED_SCOPE_NOTE =
	"Fail-closed request blocking (Pi 1.9.1 and 1.10.0, docs/COMPATIBILITY.md): proven against this implementation for 23 request " +
	"paths over HTTP/SSE, and for openai-codex over SSE on the tested paths (prompt, extension message). Not claimed for " +
	"WebSocket transports, untested Pi versions, or model calls made directly by other extensions (best-effort when " +
	"other extensions are loaded).";

export function renderList(config: LoadedConfig | undefined, validation: Map<string, string>): string {
	if (!config) return "No valid mode configuration is loaded.";
	const lines = [`Modes (${config.path}):`];
	for (const id of config.cycleOrder) {
		const m = config.modes.get(id);
		if (!m) continue;
		const tools = m.tools.join(",") + (m.optionalTools.length ? ` [+${m.optionalTools.join(",")}]` : "");
		lines.push(
			`  ${id}${id === config.defaultMode ? " (default)" : ""} — ${m.label}: ${m.provider}/${m.modelId} · thinking ${m.thinkingLevel} · tools ${tools} · ${validation.get(id) ?? "?"}`,
		);
	}
	return lines.join("\n");
}

export function renderStatus(mgr: ModeManager): string {
	const st = mgr.state;
	const lines: string[] = [];
	lines.push(`State: ${st.s}${st.s === "BLOCKED" ? ` (${st.code}) — ${st.message}\nRemedy: ${st.remedy}` : ""}`);
	lines.push(`Guarantee class: ${mgr.guaranteeClass}`);
	const cs = mgr.configStatus;
	const src = cs.source ? ` [${cs.source}]` : "";
	lines.push(
		cs.status === "ok"
			? `Config: ${cs.config.path}${src} (hash ${cs.config.hash.slice(0, 12)})`
			: cs.status === "absent"
				? `Config: none at ${(cs.searched ?? [cs.path]).join(" or ")}`
				: `Config: INVALID ${cs.path}${src}: ${cs.message}`,
	);
	if (cs.ignoredProject) lines.push(`Ignored project config: ${cs.ignoredProject.path} (${cs.ignoredProject.code}: ${cs.ignoredProject.detail})`);
	if (mgr.stale) lines.push("Config reloaded: active mode will be re-applied when idle.");
	const b = bindingOf(st);
	const actual = (() => {
		try {
			return mgr.port.currentModel();
		} catch {
			return undefined;
		}
	})();
	const actualThinking = (() => {
		try {
			return mgr.port.getThinkingLevel();
		} catch {
			return "?";
		}
	})();
	const actualTools = (() => {
		try {
			return [...mgr.port.getActiveTools()].sort().join(",");
		} catch {
			return "?";
		}
	})();
	if (b?.kind === "mode") {
		const e = b.expected;
		lines.push(`Mode: ${b.modeId}`);
		lines.push(`  provider/model  expected ${e.provider}/${e.modelId} (${e.api})   actual ${actual ? `${actual.provider}/${actual.id} (${actual.api})` : "-"}`);
		lines.push(`  thinking        expected ${e.thinkingLevel}   actual ${actualThinking}`);
		lines.push(`  tools           expected ${e.tools.join(",")}   actual ${actualTools}`);
		lines.push(`  endpoint        ${e.endpoint.modelBaseUrl}${e.endpoint.extensionOverride ? " (extension override)" : ""}   actual ${actual?.baseUrl ?? "-"}`);
		lines.push(`  transport       ${e.transport}`);
		lines.push(`  config hash     ${e.configHash.slice(0, 12)}${cs.status === "ok" && cs.config.hash !== e.configHash ? " (config changed since commit)" : ""}`);
		const mode = cs.status === "ok" ? cs.config.modes.get(b.modeId) : undefined;
		if (mode && mode.tools.includes("bash") && (mode.pathPolicy.writeScope === "cwd" || mode.pathPolicy.denyPaths.length)) {
			lines.push("  path policy is advisory: bash is enabled");
		}
	} else if (b?.kind === "unmanaged") {
		lines.push(`UNMANAGED since ${b.since}${b.lastModeId ? ` (last mode ${b.lastModeId})` : ""}`);
		lines.push(`  actual ${actual ? `${actual.provider}/${actual.id}` : "-"} · thinking ${actualThinking} · tool ceiling ${b.toolCeiling.join(",")}`);
	}
	if (cs.status === "ok" && cs.config.warnings.length) {
		for (const w of cs.config.warnings) lines.push(`Warning: ${w.modeId ? `[${w.modeId}] ` : ""}${w.message}`);
	}
	lines.push(VERIFIED_SCOPE_NOTE);
	return lines.join("\n");
}
