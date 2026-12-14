// Local mock LLM server for Milestone 0 probes.
// - Counts every HTTP request (not connections), including requests on reused keep-alive connections.
// - Counts WebSocket upgrades and client->server frames on open WebSocket connections.
// - Accepts deny markers (POST /__mark) so requests can be classified as pre-deny or post-deny.
// - Speaks just enough OpenAI chat-completions SSE to complete a turn; other APIs get scripted errors.
import { createHash } from "node:crypto";
import { createServer } from "node:http";

export async function startMock() {
	const requests = []; // {seq, t, method, url, prefix, connId, body}
	const marks = []; // {t, state}
	const wsFrames = []; // {t, connId, opcode, len}
	const wsUpgrades = []; // {t, url}
	const scripts = new Map(); // prefix -> array of steps
	let seq = 0;
	let connSeq = 0;

	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const raw = Buffer.concat(chunks).toString("utf8");
		const url = req.url ?? "/";
		if (url.startsWith("/__")) return control(url, raw, res);

		const prefix = `/${url.split("/")[1] ?? ""}`;
		let body;
		try {
			body = raw ? JSON.parse(raw) : undefined;
		} catch {
			body = { unparsed: raw.slice(0, 200) };
		}
		requests.push({ seq: ++seq, t: Date.now(), method: req.method, url, prefix, connId: req.socket.__connId, body });
		const queue = scripts.get(prefix) ?? [];
		const step = queue.length > 0 ? queue.shift() : { kind: "text", text: "ok" };
		await respond(step, res, body);
	});

	server.on("connection", (socket) => {
		socket.__connId = ++connSeq;
	});

	server.on("upgrade", (req, socket) => {
		socket.__connId = socket.__connId ?? ++connSeq;
		wsUpgrades.push({ t: Date.now(), url: req.url });
		const key = req.headers["sec-websocket-key"];
		const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
		socket.write(
			"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
				`Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
		);
		let buf = Buffer.alloc(0);
		socket.on("data", (d) => {
			buf = Buffer.concat([buf, d]);
			// Minimal frame parser: count complete client frames.
			for (;;) {
				if (buf.length < 2) return;
				const opcode = buf[0] & 0x0f;
				const masked = (buf[1] & 0x80) !== 0;
				let len = buf[1] & 0x7f;
				let off = 2;
				if (len === 126) {
					if (buf.length < 4) return;
					len = buf.readUInt16BE(2);
					off = 4;
				} else if (len === 127) {
					if (buf.length < 10) return;
					len = Number(buf.readBigUInt64BE(2));
					off = 10;
				}
				const total = off + (masked ? 4 : 0) + len;
				if (buf.length < total) return;
				wsFrames.push({ t: Date.now(), connId: socket.__connId, opcode, len });
				buf = buf.subarray(total);
			}
		});
		socket.on("error", () => {});
	});

	function control(url, raw, res) {
		const json = raw ? JSON.parse(raw) : {};
		if (url === "/__mark") {
			marks.push({ t: json.t ?? Date.now(), state: json.state });
		} else if (url === "/__script") {
			scripts.set(json.prefix, [...(scripts.get(json.prefix) ?? []), ...json.steps]);
		} else if (url === "/__reset") {
			requests.length = 0;
			marks.length = 0;
			wsFrames.length = 0;
			wsUpgrades.length = 0;
			scripts.clear();
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end("{}");
	}

	// PROBE_MOCK_FDS (macOS Seatbelt backend): listening sockets bound by lib/seatbelt-launch.mjs and inherited as
	// fds 3…; the first one is adopted and the rest stay available for sub-probes (lib/env.mjs#subprobeSpawnOptions).
	// Unset (Linux network namespace): ephemeral loopback port, as before.
	const fds = (process.env.PROBE_MOCK_FDS ?? "").split(",").filter(Boolean).map(Number);
	if (fds.length) {
		process.env.PROBE_MOCK_FDS = fds.slice(1).join(",");
		await new Promise((r, j) => {
			server.once("error", j);
			server.listen({ fd: fds[0] }, r);
		});
	} else {
		await new Promise((r) => server.listen(0, "127.0.0.1", r));
	}
	const port = server.address().port;

	return {
		port,
		url: `http://127.0.0.1:${port}`,
		requests,
		marks,
		wsFrames,
		wsUpgrades,
		script(prefix, steps) {
			scripts.set(prefix, [...(scripts.get(prefix) ?? []), ...steps]);
		},
		reset() {
			requests.length = 0;
			marks.length = 0;
			wsFrames.length = 0;
			wsUpgrades.length = 0;
			scripts.clear();
		},
		/** First deny marker time at or after `since` (ms epoch). */
		denyTime(since = 0) {
			return marks.find((m) => m.t >= since && String(m.state).startsWith("deny"))?.t;
		},
		count(prefix, { after, before } = {}) {
			return requests.filter(
				(r) => (!prefix || r.prefix === prefix) && (after === undefined || r.t > after) && (before === undefined || r.t <= before),
			).length;
		},
		close() {
			server.closeAllConnections?.();
			return new Promise((r) => server.close(r));
		},
	};
}

async function respond(step, res, body) {
	if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs));
	if (step.kind === "error") {
		res.writeHead(step.status ?? 503, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: { message: step.message ?? "overloaded", type: "server_error" } }));
		return;
	}
	const model = body?.model ?? "mock";
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
	const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
	const base = { id: "chatcmpl-mock", object: "chat.completion.chunk", created: 0, model };
	if (step.kind === "tool") {
		send({
			...base,
			choices: [
				{
					index: 0,
					delta: {
						role: "assistant",
						tool_calls: [
							{ index: 0, id: step.id ?? `call_${Date.now()}`, type: "function", function: { name: step.name, arguments: JSON.stringify(step.args ?? {}) } },
						],
					},
					finish_reason: null,
				},
			],
		});
		send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
	} else {
		send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: step.text ?? "ok" }, finish_reason: null }] });
		send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
	}
	send({ ...base, choices: [], usage: { prompt_tokens: step.promptTokens ?? 10, completion_tokens: 1, total_tokens: (step.promptTokens ?? 10) + 1 } });
	res.write("data: [DONE]\n\n");
	res.end();
}
