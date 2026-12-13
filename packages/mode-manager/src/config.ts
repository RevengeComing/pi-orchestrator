/**
 * Mode configuration: schema, loading, static validation, hashing (spec §5.2–§5.3, ADR-0002 §8).
 * The configuration file is never written by this extension.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { type Static, Type } from "typebox";
import { canonicalJson, sha256Hex } from "./hash.ts";
import { MODE_ID_RE, RESERVED_MODE_IDS, schemaErrors } from "./protocol.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export const COLORS = ["accent", "success", "warning", "error", "muted", "dim"] as const;
export const MAX_PROMPT_BYTES = 64 * 1024;

const strict = { additionalProperties: false } as const;

const ModeSchema = Type.Object(
	{
		label: Type.String({ minLength: 1, maxLength: 40 }),
		description: Type.Optional(Type.String()),
		provider: Type.String({ minLength: 1 }),
		modelId: Type.String({ minLength: 1 }),
		thinkingLevel: Type.Union(THINKING_LEVELS.map((l) => Type.Literal(l))),
		instructions: Type.Optional(Type.String()),
		promptFile: Type.Optional(Type.String({ minLength: 1 })),
		tools: Type.Array(Type.String({ minLength: 1 })),
		optionalTools: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
		pathPolicy: Type.Optional(
			Type.Object(
				{
					writeScope: Type.Optional(Type.Union([Type.Literal("cwd"), Type.Literal("any")])),
					denyPaths: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
				},
				strict,
			),
		),
		shortcut: Type.Optional(Type.String({ minLength: 1 })),
		color: Type.Optional(Type.Union(COLORS.map((c) => Type.Literal(c)))),
	},
	strict,
);

const ConfigSchema = Type.Object(
	{
		schema: Type.Literal(1),
		defaultMode: Type.String(),
		restoreSessionMode: Type.Optional(Type.Boolean()),
		allowManualOverride: Type.Optional(Type.Boolean()),
		allowedProviders: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
		deniedTools: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
		providers: Type.Optional(
			Type.Record(
				Type.String(),
				Type.Object(
					{ baseUrl: Type.Optional(Type.String()), allowExtensionOverride: Type.Optional(Type.Boolean()) },
					strict,
				),
			),
		),
		shortcuts: Type.Optional(
			Type.Object(
				{
					openSelector: Type.Optional(Type.Union([Type.String(), Type.Null()])),
					nextMode: Type.Optional(Type.Union([Type.String(), Type.Null()])),
				},
				strict,
			),
		),
		cycleOrder: Type.Optional(Type.Array(Type.String())),
		modes: Type.Record(Type.String(), ModeSchema),
	},
	strict,
);

export type RawConfig = Static<typeof ConfigSchema>;
export type RawMode = Static<typeof ModeSchema>;

export interface ModeDef {
	id: string;
	label: string;
	description?: string;
	provider: string;
	modelId: string;
	thinkingLevel: ThinkingLevel;
	tools: string[];
	optionalTools: string[];
	pathPolicy: { writeScope: "cwd" | "any"; denyPaths: string[] };
	shortcut?: string;
	color: (typeof COLORS)[number];
	/** promptFile content (first) + inline instructions, joined; empty when neither is set. */
	instructionText: string;
	/** Stable hash of this mode's effective definition (used for reload change detection). */
	defHash: string;
}

export interface LoadedConfig {
	path: string;
	defaultMode: string;
	restoreSessionMode: boolean;
	allowManualOverride: boolean;
	allowedProviders?: string[];
	deniedTools: string[];
	providers: Record<string, { baseUrl?: string; allowExtensionOverride: boolean }>;
	shortcuts: { openSelector: string | null; nextMode: string | null };
	cycleOrder: string[];
	modes: Map<string, ModeDef>;
	hash: string;
	warnings: ConfigIssue[];
}

export interface ConfigIssue {
	level: "error" | "warning";
	code: string;
	message: string;
	modeId?: string;
}

export type ConfigLoadResult =
	| { status: "absent"; path: string }
	| { status: "invalid"; path: string; explicit: boolean; errors: ConfigIssue[] }
	| { status: "ok"; config: LoadedConfig };

/** Default key bindings of Pi 1.9.1 (docs/keybindings.md); mode shortcuts must not shadow them. */
export const PI_DEFAULT_KEYS = new Set(
	(
		"alt+b alt+backspace alt+d alt+delete alt+down alt+enter alt+f alt+left alt+p alt+q alt+right alt+up alt+v " +
		"alt+y alt+z backspace ctrl+- ctrl+] ctrl+a ctrl+alt+] ctrl+b ctrl+backspace ctrl+c ctrl+d ctrl+down ctrl+e " +
		"ctrl+end ctrl+f ctrl+g ctrl+home ctrl+j ctrl+k ctrl+l ctrl+left ctrl+n ctrl+o ctrl+p ctrl+pagedown ctrl+pageup " +
		"ctrl+q ctrl+r ctrl+right ctrl+s ctrl+shift+down ctrl+shift+f ctrl+shift+g ctrl+shift+up ctrl+shift+t " +
		"alt+shift+t ctrl+t ctrl+u ctrl+up ctrl+v ctrl+w ctrl+x ctrl+y ctrl+z delete down end enter escape home left " +
		"pagedown pageup right shift+backspace shift+ctrl+o shift+ctrl+p shift+delete shift+enter shift+l shift+t " +
		"shift+tab tab up"
	).split(" "),
);

export function normalizeKey(key: string): string {
	return key.trim().toLowerCase();
}

export function expandHome(p: string): string {
	return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

export interface ConfigLocation {
	path: string;
	explicit: boolean;
}

/** Precedence: --mode-config flag, $PI_MODE_MANAGER_CONFIG, <agentDir>/mode-manager.json (spec §5.2). */
export function locateConfig(flagPath: string | undefined, envPath: string | undefined, agentDir: string): ConfigLocation {
	if (flagPath && flagPath.trim()) return { path: resolve(expandHome(flagPath.trim())), explicit: true };
	if (envPath && envPath.trim()) return { path: resolve(expandHome(envPath.trim())), explicit: true };
	return { path: join(agentDir, "mode-manager.json"), explicit: false };
}

export function loadConfig(loc: ConfigLocation): ConfigLoadResult {
	if (!existsSync(loc.path)) {
		if (!loc.explicit) return { status: "absent", path: loc.path };
		return {
			status: "invalid",
			path: loc.path,
			explicit: true,
			errors: [
				{
					level: "error",
					code: "CONFIG_MISSING",
					message: `explicitly configured mode config does not exist: ${loc.path} (check --mode-config / PI_MODE_MANAGER_CONFIG)`,
				},
			],
		};
	}
	let text: string;
	try {
		text = readFileSync(loc.path, "utf8");
	} catch (e) {
		return {
			status: "invalid",
			path: loc.path,
			explicit: loc.explicit,
			errors: [{ level: "error", code: "CONFIG_UNREADABLE", message: `cannot read ${loc.path}: ${(e as Error).message}` }],
		};
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (e) {
		return {
			status: "invalid",
			path: loc.path,
			explicit: loc.explicit,
			errors: [{ level: "error", code: "CONFIG_PARSE", message: `invalid JSON in ${loc.path}: ${(e as Error).message}` }],
		};
	}
	return validateConfig(raw, loc);
}

export function validateConfig(raw: unknown, loc: ConfigLocation): ConfigLoadResult {
	const errors: ConfigIssue[] = [];
	const warnings: ConfigIssue[] = [];
	const schemaProblems = schemaErrors(ConfigSchema, raw);
	if (schemaProblems.length > 0) {
		return {
			status: "invalid",
			path: loc.path,
			explicit: loc.explicit,
			errors: schemaProblems.map((m) => ({ level: "error" as const, code: "CONFIG_SCHEMA", message: m })),
		};
	}
	const cfg = raw as RawConfig;
	const dir = dirname(loc.path);
	const modeIds = Object.keys(cfg.modes);
	const modes = new Map<string, ModeDef>();
	const promptHashes: Array<{ path: string; sha256: string }> = [];
	const denied = new Set(cfg.deniedTools ?? []);

	if (modeIds.length === 0) errors.push({ level: "error", code: "NO_MODES", message: "at least one mode is required" });
	for (const id of modeIds) {
		const m = cfg.modes[id];
		if (!MODE_ID_RE.test(id) || RESERVED_MODE_IDS.has(id)) {
			errors.push({ level: "error", code: "MODE_ID_INVALID", modeId: id, message: `invalid or reserved mode id "${id}"` });
			continue;
		}
		if (cfg.allowedProviders && !cfg.allowedProviders.includes(m.provider)) {
			errors.push({
				level: "error",
				code: "PROVIDER_NOT_ALLOWED",
				modeId: id,
				message: `provider "${m.provider}" is not in allowedProviders`,
			});
		}
		for (const t of m.tools) {
			if (denied.has(t)) {
				errors.push({ level: "error", code: "TOOL_DENIED", modeId: id, message: `required tool "${t}" is in deniedTools` });
			}
		}
		const dupTools = m.tools.filter((t, i) => m.tools.indexOf(t) !== i);
		if (dupTools.length) errors.push({ level: "error", code: "TOOL_DUPLICATE", modeId: id, message: `duplicate tools: ${dupTools.join(", ")}` });
		let promptText = "";
		if (m.promptFile) {
			const p = isAbsolute(m.promptFile) ? m.promptFile : resolve(dir, m.promptFile);
			try {
				const st = statSync(p);
				if (!st.isFile()) throw new Error("not a regular file");
				if (st.size > MAX_PROMPT_BYTES) throw new Error(`larger than ${MAX_PROMPT_BYTES} bytes`);
				const buf = readFileSync(p);
				promptText = new TextDecoder("utf-8", { fatal: true }).decode(buf);
				promptHashes.push({ path: relative(dir, p), sha256: sha256Hex(buf) });
			} catch (e) {
				errors.push({
					level: "error",
					code: "PROMPT_FILE_INVALID",
					modeId: id,
					message: `promptFile ${m.promptFile}: ${(e as Error).message}`,
				});
			}
		}
		const instructionText = [promptText.trim(), (m.instructions ?? "").trim()].filter(Boolean).join("\n\n");
		const pathPolicy = { writeScope: m.pathPolicy?.writeScope ?? "any", denyPaths: m.pathPolicy?.denyPaths ?? [] };
		if ((m.pathPolicy?.writeScope === "cwd" || pathPolicy.denyPaths.length > 0) && m.tools.includes("bash")) {
			warnings.push({
				level: "warning",
				code: "PATH_POLICY_ADVISORY",
				modeId: id,
				message: "path policy is advisory: bash is enabled",
			});
		}
		const def: Omit<ModeDef, "defHash"> = {
			id,
			label: m.label,
			description: m.description,
			provider: m.provider,
			modelId: m.modelId,
			thinkingLevel: m.thinkingLevel,
			tools: [...m.tools],
			optionalTools: [...(m.optionalTools ?? [])],
			pathPolicy,
			shortcut: m.shortcut,
			color: m.color ?? "accent",
			instructionText,
		};
		modes.set(id, { ...def, defHash: sha256Hex(canonicalJson(def)) });
	}

	if (!cfg.modes[cfg.defaultMode]) {
		errors.push({ level: "error", code: "DEFAULT_MODE_UNKNOWN", message: `defaultMode "${cfg.defaultMode}" is not defined` });
	}
	const cycleOrder = cfg.cycleOrder ?? modeIds;
	for (const id of cycleOrder) {
		if (!cfg.modes[id]) errors.push({ level: "error", code: "CYCLE_ORDER_UNKNOWN", message: `cycleOrder references unknown mode "${id}"` });
	}
	if (new Set(cycleOrder).size !== cycleOrder.length) {
		errors.push({ level: "error", code: "CYCLE_ORDER_DUPLICATE", message: "cycleOrder contains duplicates" });
	}

	const shortcuts = {
		openSelector: cfg.shortcuts?.openSelector === undefined ? "alt+m" : cfg.shortcuts.openSelector,
		nextMode: cfg.shortcuts?.nextMode === undefined ? "alt+n" : cfg.shortcuts.nextMode,
	};
	const keys: Array<[string, string]> = [];
	if (shortcuts.openSelector) keys.push([normalizeKey(shortcuts.openSelector), "shortcuts.openSelector"]);
	if (shortcuts.nextMode) keys.push([normalizeKey(shortcuts.nextMode), "shortcuts.nextMode"]);
	for (const [id, m] of modes) if (m.shortcut) keys.push([normalizeKey(m.shortcut), `modes.${id}.shortcut`]);
	const seen = new Map<string, string>();
	for (const [k, where] of keys) {
		if (PI_DEFAULT_KEYS.has(k)) {
			errors.push({ level: "error", code: "SHORTCUT_CONFLICT", message: `${where} "${k}" shadows a Pi default key binding` });
		}
		if (seen.has(k)) errors.push({ level: "error", code: "SHORTCUT_DUPLICATE", message: `${where} "${k}" duplicates ${seen.get(k)}` });
		seen.set(k, where);
	}

	if (errors.length > 0) return { status: "invalid", path: loc.path, explicit: loc.explicit, errors: [...errors, ...warnings] };

	const providers: LoadedConfig["providers"] = {};
	for (const [p, v] of Object.entries(cfg.providers ?? {})) {
		providers[p] = { baseUrl: v.baseUrl, allowExtensionOverride: v.allowExtensionOverride ?? false };
	}
	const withDefaults = {
		schema: 1,
		defaultMode: cfg.defaultMode,
		restoreSessionMode: cfg.restoreSessionMode ?? false,
		allowManualOverride: cfg.allowManualOverride ?? false,
		allowedProviders: cfg.allowedProviders ?? null,
		deniedTools: cfg.deniedTools ?? [],
		providers,
		shortcuts,
		cycleOrder,
		modes: cfg.modes,
	};
	promptHashes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const hash = configHash(withDefaults, promptHashes);
	return {
		status: "ok",
		config: {
			path: loc.path,
			defaultMode: cfg.defaultMode,
			restoreSessionMode: withDefaults.restoreSessionMode,
			allowManualOverride: withDefaults.allowManualOverride,
			allowedProviders: cfg.allowedProviders,
			deniedTools: withDefaults.deniedTools,
			providers,
			shortcuts,
			cycleOrder,
			modes,
			hash,
			warnings,
		},
	};
}

/** ADR-0002 §8: sha256("pi-mode-manager/config-hash/v1\n" + canonicalJson({config, prompts})). */
export function configHash(configWithDefaults: unknown, prompts: Array<{ path: string; sha256: string }>): string {
	return sha256Hex(`pi-mode-manager/config-hash/v1\n${canonicalJson({ config: configWithDefaults, prompts })}`);
}
