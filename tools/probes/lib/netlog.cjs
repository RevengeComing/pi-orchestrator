// Egress logger. Loaded into every Node process of a probe run via NODE_OPTIONS=--require.
// Records every outbound TCP connect attempt and DNS lookup to $PROBE_NETLOG (JSONL).
// It never blocks anything: blocking is done by the network namespace.
"use strict";
const fs = require("node:fs");
const net = require("node:net");
const dns = require("node:dns");

const file = process.env.PROBE_NETLOG;
if (file) {
	const log = (rec) => {
		try {
			fs.appendFileSync(file, `${JSON.stringify({ t: Date.now(), pid: process.pid, ...rec })}\n`);
		} catch {
			/* logging must never break the host process */
		}
	};

	const origConnect = net.Socket.prototype.connect;
	net.Socket.prototype.connect = function patchedConnect(...args) {
		try {
			let opts = args[0];
			if (Array.isArray(opts)) opts = opts[0];
			if (typeof opts === "object" && opts !== null) {
				if (opts.path) log({ kind: "unix", path: String(opts.path) });
				else log({ kind: "tcp", host: opts.host ?? "localhost", port: Number(opts.port) });
			} else if (typeof opts === "number" || typeof opts === "string") {
				if (typeof opts === "string" && Number.isNaN(Number(opts))) log({ kind: "unix", path: opts });
				else log({ kind: "tcp", host: typeof args[1] === "string" ? args[1] : "localhost", port: Number(opts) });
			}
		} catch {
			/* ignore */
		}
		return origConnect.apply(this, args);
	};

	const origLookup = dns.lookup;
	dns.lookup = function patchedLookup(hostname, ...rest) {
		log({ kind: "dns", host: String(hostname) });
		return origLookup.call(this, hostname, ...rest);
	};
	if (dns.promises?.lookup) {
		const origPLookup = dns.promises.lookup;
		dns.promises.lookup = function patchedPLookup(hostname, ...rest) {
			log({ kind: "dns", host: String(hostname) });
			return origPLookup.call(this, hostname, ...rest);
		};
	}
}
