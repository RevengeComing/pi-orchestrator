/**
 * Explicit project trust for project-local mode configuration (spec §5.2, ADR-0010 §5.2 amendment).
 *
 * Pi reports `ctx.isProjectTrusted() === true` by default for any directory without Pi trust-requiring resources
 * (`.pi/settings.json`, `.pi/extensions`, …); `.pi/mode-manager/` is not one of them. That implicit trust is never
 * accepted here. A project config is used only when Pi reports trust AND the user approved it explicitly: a saved
 * affirmative decision in Pi's trust store (for the directory or a parent), or `--approve`/`-a` on the command line.
 * Session-only trust is not accepted: its provenance is not observable through Pi's extension API.
 */
import type { ProjectDecision } from "./config.ts";

/** True if argv contains Pi's `--approve` / `-a` before a `--` terminator. */
export function argvApproves(argv: readonly string[]): boolean {
	for (const a of argv.slice(2)) {
		if (a === "--") return false;
		if (a === "--approve" || a === "-a") return true;
	}
	return false;
}

export interface ProjectTrustInput {
	/** `ctx.isProjectTrusted()`; false when the capability is missing. */
	ctxTrusted: boolean;
	/** Saved decision from Pi's trust store (nearest entry); may throw. Not called when argv approves. */
	savedDecision: () => boolean | null;
	argv: readonly string[];
}

export function explicitProjectTrust(input: ProjectTrustInput): ProjectDecision {
	if (!input.ctxTrusted) return { allowed: false, code: "PROJECT_UNTRUSTED", detail: "Pi does not trust this project" };
	if (argvApproves(input.argv)) return { allowed: true };
	let saved: boolean | null;
	try {
		saved = input.savedDecision();
	} catch (e) {
		return { allowed: false, code: "PROJECT_UNTRUSTED", detail: `cannot read Pi's trust store: ${(e as Error).message}` };
	}
	if (saved === true) return { allowed: true };
	return {
		allowed: false,
		code: "PROJECT_UNTRUSTED",
		detail: "no saved trust decision and no --approve (implicit trust is not accepted)",
	};
}

export interface ProjectConfigInput extends ProjectTrustInput {
	/** `--mode-strict` is in effect. */
	strict: boolean;
	/** Any `--mode-protocol` value is in effect (also invalid ones: fail closed). */
	protocolRequested: boolean;
}

/** Decision for the project config lookup (spec §5.2): never in strict or orchestrated sessions, else explicit trust. */
export function projectConfigDecision(input: ProjectConfigInput): ProjectDecision {
	if (input.strict || input.protocolRequested) {
		return { allowed: false, code: "PROJECT_NOT_IN_STRICT", detail: "strict and orchestrated sessions require --mode-config" };
	}
	return explicitProjectTrust(input);
}
