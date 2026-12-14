/**
 * Runtime compatibility checks (ADR-0001 C2, spec §5.7). Never "try anyway".
 */
/**
 * Pi versions with native compatibility evidence, per platform (ADR-0011 §2.1, docs/COMPATIBILITY.md §8). A version is
 * supported on a platform only with native evidence there: Pi 1.9.1 was validated on Linux only. Other platforms have
 * no tested versions (Windows is out of scope); untested combinations need PI_HARNESS_ALLOW_UNTESTED_PI=1.
 * This table is the mode manager's only platform-dependent code (it has no platform module).
 */
export const SUPPORTED_PI_VERSIONS_BY_PLATFORM: Readonly<Record<string, readonly string[]>> = {
	linux: ["1.9.1", "1.10.0"],
	darwin: ["1.10.0"],
};
export function supportedPiVersions(platform: string = process.platform): readonly string[] {
	return SUPPORTED_PI_VERSIONS_BY_PLATFORM[platform] ?? [];
}
/** Supported versions on the current platform. */
export const SUPPORTED_PI_VERSIONS: readonly string[] = supportedPiVersions();
export const ALLOW_UNTESTED_ENV = "PI_HARNESS_ALLOW_UNTESTED_PI";

export type CompatResult =
	| { ok: true; untested: boolean }
	| { ok: false; code: "PI_UNSUPPORTED" | "PI_CAPABILITY_MISSING"; message: string };

const PI_CAPABILITIES = [
	"setModel",
	"getThinkingLevel",
	"setThinkingLevel",
	"getActiveTools",
	"setActiveTools",
	"getAllTools",
	"appendEntry",
	"registerFlag",
	"getFlag",
	"getSettings",
	"registerCommand",
	"registerShortcut",
	"on",
] as const;

const CTX_CAPABILITIES = ["isIdle", "hasPendingMessages", "abort"] as const;
const REGISTRY_CAPABILITIES = [
	"find",
	"hasConfiguredAuth",
	"getProvider",
	"getRegisteredProviderConfig",
	"getRegisteredNativeProvider",
] as const;

export function remedy(version: string, platform: string = process.platform): string {
	const tested = supportedPiVersions(platform);
	return (
		`Install a pi-mode-manager release that supports Pi ${version} on ${platform}, or keep Pi at a version tested on ` +
		`${platform} (${tested.length ? tested.join(", ") : "none"}; do not run "pi update" until a compatible release exists), or set ` +
		`${ALLOW_UNTESTED_ENV}=1 to run with capability checks only (guarantees are then reported as unverified).`
	);
}

export function checkVersion(version: string, env: NodeJS.ProcessEnv, platform: string = process.platform): CompatResult {
	const tested = supportedPiVersions(platform);
	if (tested.includes(version)) return { ok: true, untested: false };
	if (env[ALLOW_UNTESTED_ENV] === "1") return { ok: true, untested: true };
	return {
		ok: false,
		code: "PI_UNSUPPORTED",
		message:
			`pi-mode-manager: Pi ${version} is not a tested version on ${platform} ` +
			`(tested on ${platform}: ${tested.length ? tested.join(", ") : "none"}). ${remedy(version, platform)}`,
	};
}

export function checkPiCapabilities(pi: object, version: string): CompatResult {
	const missing = PI_CAPABILITIES.filter((k) => typeof (pi as Record<string, unknown>)[k] !== "function");
	const events = (pi as { events?: { emit?: unknown } }).events;
	if (!events || typeof events.emit !== "function") missing.push("events.emit" as never);
	if (missing.length) {
		return {
			ok: false,
			code: "PI_CAPABILITY_MISSING",
			message: `pi-mode-manager: Pi ${version} lacks required extension API: ${missing.join(", ")}. ${remedy(version)}`,
		};
	}
	return { ok: true, untested: false };
}

export function checkCtxCapabilities(ctx: object, version: string, supportedLevels: unknown): CompatResult {
	const c = ctx as Record<string, unknown>;
	const missing: string[] = CTX_CAPABILITIES.filter((k) => typeof c[k] !== "function");
	const reg = c.modelRegistry as Record<string, unknown> | undefined;
	if (!reg) missing.push("modelRegistry");
	else for (const k of REGISTRY_CAPABILITIES) if (typeof reg[k] !== "function") missing.push(`modelRegistry.${k}`);
	const sm = c.sessionManager as Record<string, unknown> | undefined;
	if (!sm || typeof sm.getBranch !== "function" || typeof sm.getSessionId !== "function") missing.push("sessionManager.getBranch/getSessionId");
	if (typeof supportedLevels !== "function") missing.push("@earendil-works/pi-ai/models.getSupportedThinkingLevels");
	if (missing.length) {
		return {
			ok: false,
			code: "PI_CAPABILITY_MISSING",
			message: `pi-mode-manager: Pi ${version} lacks required runtime capability: ${missing.join(", ")}. ${remedy(version)}`,
		};
	}
	return { ok: true, untested: false };
}
