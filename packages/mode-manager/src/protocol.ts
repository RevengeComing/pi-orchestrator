/**
 * Wire protocol v1 between pi-mode-manager and its consumers (ADR-0001 C3, ADR-0003).
 * Strict schemas (additionalProperties: false). Any change requires a protocol bump.
 */
import { type Static, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";

export const PROTOCOL_VERSION = 1 as const;
export const SUPPORTED_PROTOCOLS: readonly number[] = [1];
export const READABLE_PROTOCOLS: readonly number[] = [1];

export const ENTRY_HELLO = "mode-manager.hello";
export const ENTRY_TRANSITION = "mode-manager.transition";
export const ENTRY_UNMANAGED = "mode-manager.unmanaged";
export const ENTRY_TOOL_DRIFT = "mode-manager.tool-drift";
export const EVENT_CHANGED = "mode-manager:changed";

export const MODE_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
export const REQUEST_TOKEN_RE = /^[A-Za-z0-9._-]{1,80}$/;
export const INSTANCE_ID_RE = /^[A-Za-z0-9_-]{22}$/;
export const RESERVED_MODE_IDS = new Set(["list", "status", "reload", "off"]);

const Str = Type.String();
const OptStr = Type.Optional(Type.String());
const strict = { additionalProperties: false } as const;

export const EndpointSchema = Type.Object(
	{ modelBaseUrl: Str, providerBaseUrl: OptStr, extensionOverride: Type.Boolean() },
	strict,
);

export const AppliedSchema = Type.Object(
	{
		provider: Str,
		modelId: Str,
		api: Str,
		thinkingLevel: Str,
		tools: Type.Array(Str),
		transport: Str,
		endpoint: EndpointSchema,
	},
	strict,
);

export const StateAfterSchema = Type.Object(
	{
		state: Type.Union([Type.Literal("READY"), Type.Literal("BLOCKED")]),
		modeId: OptStr,
		blockCode: OptStr,
	},
	strict,
);

export const ErrorSchema = Type.Object(
	{
		code: Str,
		message: Str,
		field: OptStr,
		expected: OptStr,
		actual: OptStr,
		originalEntryId: OptStr,
	},
	strict,
);

export const TransitionEntrySchema = Type.Object(
	{
		protocol: Type.Literal(1),
		instanceId: Type.Union([Str, Type.Null()]),
		ok: Type.Boolean(),
		modeId: Str,
		previousModeId: OptStr,
		reason: Type.Union([
			Type.Literal("startup"),
			Type.Literal("restore"),
			Type.Literal("user"),
			Type.Literal("cycle"),
			Type.Literal("rpc"),
		]),
		requestToken: OptStr,
		commitToken: Str,
		configHash: Str,
		applied: Type.Optional(AppliedSchema),
		stateAfter: StateAfterSchema,
		error: Type.Optional(ErrorSchema),
		rolledBack: Type.Optional(Type.Boolean()),
		at: Str,
	},
	strict,
);
export type TransitionEntry = Static<typeof TransitionEntrySchema>;

export const HelloEntrySchema = Type.Object(
	{
		protocol: Type.Literal(1),
		instanceId: Str,
		sessionId: Str,
		startReason: Type.Union([
			Type.Literal("startup"),
			Type.Literal("reload"),
			Type.Literal("new"),
			Type.Literal("resume"),
			Type.Literal("fork"),
		]),
		requestedProtocol: Type.Number(),
		supportedProtocols: Type.Array(Type.Number()),
		readableProtocols: Type.Array(Type.Number()),
		piVersion: Str,
		extensionVersion: Str,
		configPath: Str,
		configHash: Type.Union([Str, Type.Null()]),
		init: Type.Object(
			{
				state: Type.Union([Type.Literal("READY"), Type.Literal("BLOCKED")]),
				modeId: OptStr,
				transitionEntryId: OptStr,
				transport: OptStr,
				blockCode: OptStr,
				message: OptStr,
			},
			strict,
		),
		at: Str,
	},
	strict,
);
export type HelloEntry = Static<typeof HelloEntrySchema>;

export const UnmanagedEntrySchema = Type.Object(
	{
		protocol: Type.Literal(1),
		cause: Type.Union([
			Type.Literal("external_model_change"),
			Type.Literal("external_thinking_change"),
			Type.Literal("mode_off"),
		]),
		lastModeId: OptStr,
		actual: Type.Object({ provider: Str, modelId: Str, thinkingLevel: Str }, strict),
		toolCeiling: Type.Array(Str),
		at: Str,
	},
	strict,
);
export type UnmanagedEntry = Static<typeof UnmanagedEntrySchema>;

export const ToolDriftEntrySchema = Type.Object(
	{
		protocol: Type.Literal(1),
		modeId: Str,
		extra: Type.Array(Str),
		missing: Type.Array(Str),
		at: Str,
	},
	strict,
);
export type ToolDriftEntry = Static<typeof ToolDriftEntrySchema>;

export function schemaErrors(schema: TSchema, value: unknown): string[] {
	if (Value.Check(schema, value)) return [];
	return [...Value.Errors(schema, value)].map((e) => `${e.instancePath || "/"} ${e.message}`);
}

export function assertValid(name: string, schema: TSchema, value: unknown): void {
	const errors = schemaErrors(schema, value);
	if (errors.length > 0) throw new Error(`${name} violates protocol v1 schema: ${errors.join("; ")}`);
}

/** Parsed `/mode` command arguments. */
export type ModeCommand =
	| { kind: "select" }
	| { kind: "list" }
	| { kind: "status" }
	| { kind: "reload" }
	| { kind: "off" }
	| { kind: "switch"; modeId: string; requestToken?: string }
	| { kind: "invalid"; message: string };

export function parseModeArgs(args: string): ModeCommand {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return { kind: "select" };
	const [first, ...rest] = tokens;
	if (rest.length === 0) {
		if (first === "list") return { kind: "list" };
		if (first === "status") return { kind: "status" };
		if (first === "reload") return { kind: "reload" };
		if (first === "off") return { kind: "off" };
	}
	if (!MODE_ID_RE.test(first) || RESERVED_MODE_IDS.has(first)) {
		return { kind: "invalid", message: `invalid mode id "${first}"` };
	}
	if (rest.length === 0) return { kind: "switch", modeId: first };
	if (rest.length === 2 && rest[0] === "--request") {
		if (!REQUEST_TOKEN_RE.test(rest[1])) return { kind: "invalid", message: `invalid request token "${rest[1]}"` };
		return { kind: "switch", modeId: first, requestToken: rest[1] };
	}
	return { kind: "invalid", message: `unexpected arguments: ${rest.join(" ")}` };
}
