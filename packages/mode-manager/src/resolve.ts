/**
 * Resolution and registry validation of a target mode (ADR-0002 §4 step T1, §5; spec §5.3).
 * Pure checks: no Pi state is mutated here.
 */
import type { LoadedConfig, ModeDef } from "./config.ts";
import type { ModelHandle, PiPort } from "./pi-port.ts";
import type { EndpointFingerprint } from "./state.ts";

export const VIRTUAL_MODEL_API = "pi-virtual";
export const CODEX_WEBSOCKET_API = "openai-codex-responses";

export interface ResolveOptions {
	strict: boolean;
	flagDeniedTools: readonly string[];
	/** First endpoint fingerprint observed per provider/model in this process (ADR-0002 §5.2). */
	seenEndpoints: ReadonlyMap<string, EndpointFingerprint>;
}

export interface ResolvedTarget {
	mode: ModeDef;
	model: ModelHandle;
	thinkingLevel: string;
	tools: string[]; // sorted effective tool set
	transport: string;
	endpoint: EndpointFingerprint;
}

export interface ResolveError {
	code: string;
	message: string;
	field?: string;
	expected?: string;
	actual?: string;
}

export function endpointKey(provider: string, modelId: string): string {
	return `${provider}/${modelId}`;
}

export function deniedSet(config: LoadedConfig, flagDenied: readonly string[]): Set<string> {
	return new Set([...config.deniedTools, ...flagDenied]);
}

/** effectiveTools(mode) = (required ∪ present optional) \ denied (ADR-0002 §3.4). */
export function effectiveTools(
	mode: ModeDef,
	registered: ReadonlySet<string>,
	denied: ReadonlySet<string>,
): { tools: string[]; unknownRequired: string[]; deniedRequired: string[] } {
	const deniedRequired = mode.tools.filter((t) => denied.has(t));
	const unknownRequired = mode.tools.filter((t) => !registered.has(t) && !denied.has(t));
	const tools = new Set<string>();
	for (const t of mode.tools) if (!denied.has(t) && registered.has(t)) tools.add(t);
	for (const t of mode.optionalTools) if (!denied.has(t) && registered.has(t)) tools.add(t);
	return { tools: [...tools].sort(), unknownRequired, deniedRequired };
}

export function resolveTarget(
	config: LoadedConfig,
	modeId: string,
	port: PiPort,
	opts: ResolveOptions,
): { ok: true; target: ResolvedTarget } | { ok: false; error: ResolveError } {
	const mode = config.modes.get(modeId);
	if (!mode) return { ok: false, error: { code: "UNKNOWN_MODE", message: `mode "${modeId}" is not defined in ${config.path}` } };
	const model = port.findModel(mode.provider, mode.modelId);
	if (!model) {
		return {
			ok: false,
			error: {
				code: "MODEL_NOT_FOUND",
				message: `model ${mode.provider}/${mode.modelId} (mode "${modeId}") is not in Pi's model registry; no fallback is used`,
			},
		};
	}
	if (model.ref.api === VIRTUAL_MODEL_API) {
		return { ok: false, error: { code: "MODEL_VIRTUAL", message: `${mode.provider}/${mode.modelId} is a virtual model; modes require physical models` } };
	}
	if (!port.hasConfiguredAuth(model)) {
		return {
			ok: false,
			error: {
				code: "NO_CREDENTIALS_CONFIGURED",
				message: `no credentials configured for provider "${mode.provider}" (configure them with Pi; this check does not contact the provider)`,
			},
		};
	}
	const levels = port.supportedThinkingLevels(model);
	if (!levels.includes(mode.thinkingLevel)) {
		return {
			ok: false,
			error: {
				code: "THINKING_UNSUPPORTED",
				message: `thinking level "${mode.thinkingLevel}" is not supported by ${mode.provider}/${mode.modelId} (supported: ${levels.join(", ")}); levels are never clamped`,
				expected: mode.thinkingLevel,
				actual: levels.join(","),
			},
		};
	}
	const registered = new Set(port.allToolNames());
	const denied = deniedSet(config, opts.flagDeniedTools);
	const eff = effectiveTools(mode, registered, denied);
	if (eff.deniedRequired.length) {
		return { ok: false, error: { code: "TOOL_DENIED", message: `required tools are denied by policy: ${eff.deniedRequired.join(", ")}` } };
	}
	if (eff.unknownRequired.length) {
		return {
			ok: false,
			error: { code: "TOOL_UNKNOWN", message: `required tools are not registered in Pi: ${eff.unknownRequired.join(", ")}` },
		};
	}
	const info = port.providerInfo(mode.provider);
	const endpoint: EndpointFingerprint = {
		modelBaseUrl: model.ref.baseUrl,
		providerBaseUrl: info.providerBaseUrl,
		extensionOverride: info.extensionOverride,
	};
	const pin = config.providers[mode.provider];
	if (pin?.baseUrl !== undefined && pin.baseUrl !== model.ref.baseUrl) {
		return {
			ok: false,
			error: {
				code: "ENDPOINT_MISMATCH",
				message: `endpoint of ${mode.provider}/${mode.modelId} is ${model.ref.baseUrl}, pinned ${pin.baseUrl}`,
				expected: pin.baseUrl,
				actual: model.ref.baseUrl,
			},
		};
	}
	if (info.extensionOverride && !pin?.allowExtensionOverride) {
		return {
			ok: false,
			error: {
				code: "ENDPOINT_OVERRIDDEN",
				message: `provider "${mode.provider}" was re-registered by an extension; set providers.${mode.provider}.allowExtensionOverride to accept it`,
			},
		};
	}
	const seen = opts.seenEndpoints.get(endpointKey(mode.provider, mode.modelId));
	if (seen && (seen.modelBaseUrl !== endpoint.modelBaseUrl || seen.extensionOverride !== endpoint.extensionOverride)) {
		return {
			ok: false,
			error: {
				code: "ENDPOINT_CHANGED",
				message: `endpoint of ${mode.provider}/${mode.modelId} changed during this process`,
				expected: seen.modelBaseUrl,
				actual: endpoint.modelBaseUrl,
			},
		};
	}
	const transport = port.transport();
	if (opts.strict && model.ref.api === CODEX_WEBSOCKET_API && transport !== "sse") {
		return {
			ok: false,
			error: {
				code: "TRANSPORT_NOT_ALLOWED",
				message: `mode "${modeId}" uses ${CODEX_WEBSOCKET_API}; strict workers require Pi setting transport "sse" (current: "${transport}")`,
				expected: "sse",
				actual: transport,
			},
		};
	}
	return { ok: true, target: { mode, model, thinkingLevel: mode.thinkingLevel, tools: eff.tools, transport, endpoint } };
}
