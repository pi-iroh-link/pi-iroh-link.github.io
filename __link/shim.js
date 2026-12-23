// Runs first in Pi's page, for the two things a service worker never sees: `WebSocket`s to the page's own origin, which
// go over the link from here, and sandboxed frames (below).
// The WebSocket protocol (RFC 6455, the client's side) is spoken here, on a stream of raw bytes the top document opens.
// Written here and not there, so what the page gets is made of its own window's `ArrayBuffer` and `Event`.

(() => {
	const Native = window.WebSocket;
	const link = window.top?.piIrohLink;
	if (link === undefined) return;
	const MAX = 256 * 1024 * 1024;
	const encoder = new TextEncoder();
	const CONTINUE = 0;
	const TEXT = 1;
	const BINARY = 2;
	const CLOSE = 8;
	const PING = 9;
	const PONG = 10;

	class LinkSocket extends EventTarget {
		static CONNECTING = 0;
		static OPEN = 1;
		static CLOSING = 2;
		static CLOSED = 3;
		CONNECTING = 0;
		OPEN = 1;
		CLOSING = 2;
		CLOSED = 3;
		readyState = 0;
		bufferedAmount = 0;
		binaryType = "blob";
		extensions = "";
		protocol = "";
		onopen = null;
		onmessage = null;
		onerror = null;
		onclose = null;
		#stream;
		#writing = Promise.resolve();
		#closing;

		constructor(url, protocols = []) {
			super();
			const to = new URL(url, location.href);
			to.protocol = to.protocol.replace(/^http/, "ws");
			this.url = to.href;
			for (const type of ["open", "message", "error", "close"])
				this.addEventListener(type, (event) => this[`on${type}`]?.call(this, event));
			this.#run(to, [protocols].flat()).then(
				() => this.#ended(this.#closing ?? { code: 1006, reason: "" }),
				() => this.#ended({ code: 1006, reason: "" }),
			);
		}

		async #run(to, protocols) {
			const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
			const headers = [
				["origin", location.origin],
				["user-agent", navigator.userAgent],
				["sec-websocket-version", "13"],
				["sec-websocket-key", key],
			];
			if (protocols.length > 0) headers.push(["sec-websocket-protocol", protocols.join(", ")]);
			const { head, stream } = await link.upgrade(to.pathname + to.search, headers);
			this.#stream = stream;
			open.add(this);
			if (head.status !== 101 || this.readyState !== 0) return;
			this.protocol = head.headers.find(([name]) => name.toLowerCase() === "sec-websocket-protocol")?.[1] ?? "";
			this.readyState = 1;
			this.dispatchEvent(new Event("open"));
			await this.#receive(reader(stream));
		}

		async #receive(take) {
			let kind;
			let parts = [];
			let size = 0;
			for (;;) {
				const start = await take(2, true);
				if (start === undefined) return;
				const opcode = start[0] & 15;
				let length = start[1] & 127;
				if (length === 126) length = view(await take(2)).getUint16(0);
				else if (length === 127) length = Number(view(await take(8)).getBigUint64(0));
				if (size + length > MAX) throw new Error("message too large");
				const body = await take(length);
				if (opcode === CLOSE) {
					const code = body.length >= 2 ? view(body).getUint16(0) : 1005;
					this.#closing ??= { code, reason: new TextDecoder().decode(body.subarray(2)) };
					if (this.readyState < 2) this.#send(CLOSE, body);
					this.readyState = 2;
					await this.#writing;
					return;
				}
				if (opcode === PING) this.#send(PONG, body);
				if (opcode >= CLOSE) continue;
				if (opcode !== CONTINUE) kind = opcode;
				parts.push(body);
				size += length;
				if ((start[0] & 128) === 0) continue;
				const whole = parts.length === 1 ? parts[0] : joined(parts, size);
				parts = [];
				size = 0;
				if (this.readyState !== 1) continue;
				const data =
					kind === TEXT
						? new TextDecoder().decode(whole)
						: this.binaryType === "blob"
							? new Blob([whole])
							: whole.buffer;
				this.dispatchEvent(new MessageEvent("message", { data, origin: new URL(this.url).origin }));
			}
		}

		send(data) {
			if (this.readyState === 0) throw new DOMException("Still connecting.", "InvalidStateError");
			if (this.readyState !== 1) return;
			if (data instanceof Blob) {
				// Kept in its place among the messages.
				const bytes = data.arrayBuffer();
				this.#send(BINARY, undefined, bytes);
			} else if (typeof data === "string") this.#send(TEXT, encoder.encode(data));
			else if (ArrayBuffer.isView(data))
				this.#send(BINARY, new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice());
			else this.#send(BINARY, new Uint8Array(data).slice());
		}

		#send(opcode, bytes, later) {
			const size = bytes?.length ?? 0;
			this.bufferedAmount += size;
			this.#writing = this.#writing
				.then(async () => {
					await this.#stream.write(frame(opcode, bytes ?? new Uint8Array(await later)));
					this.bufferedAmount -= size;
				})
				.catch(() => this.#stream.end());
		}

		close(code = 1000, reason = "") {
			if (this.readyState >= 2) return;
			const connecting = this.readyState === 0;
			this.readyState = 2;
			if (connecting) return void this.#stream?.end();
			const text = encoder.encode(reason);
			const body = new Uint8Array(2 + text.length);
			view(body).setUint16(0, code);
			body.set(text, 2);
			this.#send(CLOSE, body);
			// A Pi out of reach answers nothing.
			setTimeout(() => this.#stream.end(), 3000);
		}

		/** Ends it without a word: its page is going. */
		drop() {
			this.#stream?.end();
		}

		#ended({ code, reason }) {
			if (this.readyState === 3) return;
			this.readyState = 3;
			open.delete(this);
			this.#stream?.end();
			if (code === 1006) this.dispatchEvent(new Event("error"));
			this.dispatchEvent(new CloseEvent("close", { code, reason, wasClean: code !== 1006 }));
		}
	}

	const open = new Set();
	addEventListener("pagehide", () => {
		for (const socket of open) socket.drop();
	});

	const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

	function joined(parts, size) {
		const whole = new Uint8Array(size);
		let at = 0;
		for (const part of parts) {
			whole.set(part, at);
			at += part.length;
		}
		return whole;
	}

	/** Takes exactly `size` bytes of `stream` at a time, as a copy of this window's; `undefined` at its end if `may`. */
	function reader(stream) {
		let have = new Uint8Array(0);
		return async (size, may = false) => {
			const parts = [];
			let missing = size;
			for (;;) {
				const part = have.subarray(0, missing);
				if (part.length > 0) parts.push(part);
				have = have.subarray(part.length);
				missing -= part.length;
				if (missing === 0) return joined(parts, size);
				const next = await stream.read();
				if (next === undefined) {
					if (may && missing === size) return undefined;
					throw new Error("the connection ended");
				}
				have = next;
			}
		};
	}

	/** One whole message as a masked frame. */
	function frame(opcode, bytes) {
		const long = bytes.length > 65_535 ? 8 : bytes.length > 125 ? 2 : 0;
		const out = new Uint8Array(6 + long + bytes.length);
		out[0] = 128 | opcode;
		out[1] = 128 | (long === 8 ? 127 : long === 2 ? 126 : bytes.length);
		if (long === 2) view(out).setUint16(2, bytes.length);
		if (long === 8) view(out).setBigUint64(2, BigInt(bytes.length));
		const mask = crypto.getRandomValues(new Uint8Array(4));
		out.set(mask, 2 + long);
		for (let at = 0; at < bytes.length; at++) out[6 + long + at] = bytes[at] ^ mask[at & 3];
		return out;
	}

	/** Pi's sandboxed frames, by the address each was given, until `frame.html` stood in and got its page. */
	const framed = new Map();
	const setAttribute = Element.prototype.setAttribute;

	/** `frame.html` in place of a sandboxed frame's address here: a browser asks no service worker for such a frame. */
	HTMLIFrameElement.prototype.setAttribute = function (name, value) {
		const sandbox = this.getAttribute("sandbox");
		const to = name.toLowerCase() === "src" ? new URL(value, location.href) : undefined;
		if (to?.origin !== location.origin || sandbox === null || /\ballow-same-origin\b/i.test(sandbox))
			return setAttribute.call(this, name, value);
		framed.set(this, to.href);
		// `frame.html` runs a script; the page then written there runs only what its own policy allows.
		if (!/\ballow-scripts\b/i.test(sandbox)) setAttribute.call(this, "sandbox", `${sandbox} allow-scripts`.trim());
		setAttribute.call(this, name, "/__link/frame.html");
	};

	// Heard before the frame's own listeners: Pi counts a frame's loads, and `frame.html`'s is none of them.
	document.addEventListener(
		"load",
		(event) => {
			// Kept: an event forgets its target once it is over.
			const frame = event.target;
			const url = framed.get(frame);
			if (url === undefined) return;
			framed.delete(frame);
			event.stopImmediatePropagation();
			void pageOf(url).then((page) => frame.contentWindow?.postMessage({ piIrohLinkPage: page }, "*"));
		},
		true,
	);

	/** The page at `url` with its policy, which comes as a header, written into it ahead of everything it holds. */
	async function pageOf(url) {
		const answer = await fetch(url).catch(() => undefined);
		const policy = answer?.headers.get("content-security-policy");
		if (!answer?.ok || !policy) return "<!doctype html><p>This can't be shown now.</p>";
		const html = await answer.text();
		// These two mean nothing in a page: the frame's own sandbox stands, and Pi's page is the one framing it.
		const kept = policy.split(";").filter((each) => !/^\s*(sandbox|frame-ancestors)\b/i.test(each));
		const text = kept.join(";").replaceAll("&", "&amp;").replaceAll('"', "&quot;");
		const at = /^(?:\s|<!--[\s\S]*?-->)*<!doctype\s+html\b[^>]*>/i.exec(html)?.[0].length ?? 0;
		return `${html.slice(0, at)}<meta http-equiv="content-security-policy" content="${text}">${html.slice(at)}`;
	}

	window.WebSocket = new Proxy(Native, {
		construct: (_target, [url, protocols]) => {
			const to = new URL(url, location.href);
			return to.host === location.host ? new LinkSocket(url, protocols) : new Native(url, protocols);
		},
	});
})();
