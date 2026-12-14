// macOS Seatbelt (sandbox-exec) profile for the probe suites. Test infrastructure only; never used by the packages.
//
// Base policy: deny every network operation except loopback TCP to the mock ports, and binds/accepts on loopback.
// Hardening (closes "gap 1", see docs/CROSS_PLATFORM_FEASIBILITY.md): `(allow default)` would otherwise let a
// sandboxed process have an UNSANDBOXED process started on its behalf, which then has full network access:
//   - job-creation      launchd jobs (`launchctl submit|bootstrap|load`)
//   - lsopen            LaunchServices (`open`, NSWorkspace) starting applications or documents
//   - appleevent-send   Apple Events to other applications (`osascript -e 'tell application …'`)
// These operations are denied. Probes do not need any of them.
// Mach allowlist (closes the residual part of gap 1): every mach-lookup is denied except the global names below, so
// no other system service (XPC/Mach) can be asked to perform network I/O for the sandboxed process. Verified with the
// full M0 and M1 suites (docs/CROSS_PLATFORM_FEASIBILITY.md §5). Denied lookups observed during the suites without
// any effect on results: com.apple.SystemConfiguration.DNSConfiguration, com.apple.coreservices.launchservicesd.
// Adding a name requires review (ADR-0011 §2.8); a missing name makes the suite fail, never silently pass.
export const MACH_ALLOWLIST = [
	"com.apple.system.opendirectoryd.libinfo", // getpwuid / os.userInfo / homedir lookups
	"com.apple.system.opendirectoryd.membership",
	"com.apple.system.notification_center",
	"com.apple.system.logger",
	"com.apple.logd",
	"com.apple.diagnosticd",
	"com.apple.SystemConfiguration.configd", // os.networkInterfaces, proxy settings (read-only)
	"com.apple.sysmond", // process argument matching (pgrep -f) used by the macOS ProcessInspector
];
export function seatbeltProfile(ports, { hardened = true, machAllowlist = hardened ? MACH_ALLOWLIST : null } = {}) {
	return [
		"(version 1)",
		"(allow default)",
		"(deny network*)",
		'(allow network-bind (local ip "localhost:*"))',
		'(allow network-inbound (local ip "localhost:*"))',
		...ports.map((p) => `(allow network-outbound (remote ip "localhost:${p}"))`),
		...(hardened ? ["(deny job-creation)", "(deny lsopen)", "(deny appleevent-send)"] : []),
		...(machAllowlist ? ["(deny mach-lookup)", `(allow mach-lookup ${machAllowlist.map((n) => `(global-name "${n}")`).join(" ")})`] : []),
		"",
	].join("\n");
}
