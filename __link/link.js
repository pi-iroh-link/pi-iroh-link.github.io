// The browser's side of the link: `../../connector/connector.mjs` for a page. Speaks `../../wire.mjs`'s protocol: one
// stream per request, a frame (4-byte length, JSON) for its head, then raw bytes; the answer the same way back.

import init, { Device, unbrotli } from "./iroh/iroh.js";

const LINK_ALPN = "pi-iroh-link/1";
const PAIR_ALPN = "pi-iroh-link/pair/1";
const NOT_PAIRED = "pi-iroh-link: not paired";
const FRAME_MAX = 64 * 1024;
const READ_BYTES = 256 * 1024;
const CONNECT_MS = 15_000;
const PROBE_MS = 2_000;
const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 15_000;
/** What the host takes for "the page is the link page" (`host/marks.mjs`). */
const LINK_PAGE_PORT = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function within(ms, work) {
	let timer;
	const late = new Promise((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error("Pi did not answer in time")), ms);
	});
	try {
		return await Promise.race([work, late]);
	} finally {
		clearTimeout(timer);
	}
}

async function writeFrame(stream, value) {
	const body = new TextEncoder().encode(JSON.stringify(value));
	if (body.length > FRAME_MAX) throw new Error("frame too large");
	const frame = new Uint8Array(4 + body.length);
	new DataView(frame.buffer).setUint32(0, body.length);
	frame.set(body, 4);
	await stream.write(frame);
}

async function readFrame(stream) {
	const exact = async (size) => {
		const out = new Uint8Array(size);
		for (let at = 0; at < size; ) {
			const chunk = await stream.read(size - at);
			if (chunk === undefined) throw new Error("the connection ended");
			out.set(chunk, at);
			at += chunk.length;
		}
		return out;
	};
	const size = new DataView((await exact(4)).buffer).getUint32(0);
	if (size > FRAME_MAX) throw new Error("frame too large");
	return JSON.parse(new TextDecoder().decode(await exact(size)));
}

/** Pairs this browser, whose key is `key`, with the Pi that made `code`; answers how to reach it and its name. */
export async function pair(code, key, name, relays) {
	await init();
	const dot = code.lastIndexOf(".");
	const host = code.slice(0, dot);
	const device = await Device.bind(key, relays);
	try {
		const link = await within(CONNECT_MS, device.connect(host, PAIR_ALPN));
		const stream = await link.open();
		await writeFrame(stream, { secret: code.slice(dot + 1), name });
		await stream.finish();
		const answer = await within(CONNECT_MS, readFrame(stream));
		link.close();
		if (answer.paired !== true) throw new Error("Pi refused the code: it was used, or has expired. Make a new one.");
		return { host, name: String(answer.name ?? "Pi") };
	} finally {
		await device.close();
	}
}

/** The connection to the Pi, kept while the page is open. */
export class PiLink {
	#key;
	#host;
	#relays;
	#tell;
	#device;
	#link;
	#stopped = false;
	#wake = () => {};

	/** `tell` hears `{ state: "connecting" | "connected" | "unpaired", detail? }` at each change. */
	constructor({ key, host, relays, tell }) {
		this.#key = key;
		this.#host = host;
		this.#relays = relays;
		this.#tell = tell;
		void this.#keep();
	}

	async #keep() {
		await init();
		let wait = RETRY_MIN_MS;
		while (!this.#stopped) {
			const woken = new Promise((resolve) => {
				this.#wake = () => resolve("woken");
			});
			// An attempt begun while the phone was offline or asleep is dropped, not waited for.
			const attempt = this.#attempt(() => {
				wait = RETRY_MIN_MS;
			}).catch((error) => (error instanceof Error ? error.message : String(error)));
			const detail = await Promise.race([attempt, woken]);
			this.#link = undefined;
			void this.#device?.close();
			this.#device = undefined;
			if (this.#stopped) return;
			this.#tell({ state: "connecting", detail });
			if (detail === "woken") {
				wait = RETRY_MIN_MS;
				continue;
			}
			await Promise.race([sleep(wait), woken]);
			wait = Math.min(wait * 2, RETRY_MAX_MS);
		}
	}

	/** One connection from start to end: `connected` hears that it stands; answers why it ended. */
	async #attempt(connected) {
		// A new endpoint each time: one that slept with the phone may hold a dead relay connection.
		const device = await Device.bind(this.#key, this.#relays);
		this.#device = device;
		const link = await within(CONNECT_MS, device.connect(this.#host, LINK_ALPN));
		const ended = link.closed();
		// The host takes a stranger's handshake and closes it at once: connected means it answers.
		const answered = this.#probe(link, CONNECT_MS).then(() => undefined);
		const early = await Promise.race([answered, ended]).catch(() => {
			link.close();
			return ended;
		});
		if (early === undefined && this.#device === device) {
			this.#link = link;
			connected();
			this.#tell({ state: "connected" });
		}
		const why = await ended;
		if (why.includes(NOT_PAIRED)) {
			this.#stopped = true;
			this.#tell({ state: "unpaired" });
		}
		return why;
	}

	async #probe(link, ms) {
		const { stream } = await within(
			ms,
			this.#ask(link, { method: "HEAD", path: "/manifest.webmanifest", headers: [] }),
		);
		await stream.stop();
	}

	/** Looks whether the connection still answers (the phone woke, the network changed) and makes a new one if not. */
	async check() {
		const link = this.#link;
		if (link === undefined) return this.#wake();
		await this.#probe(link, PROBE_MS).catch(() => link.close());
	}

	async #ask(link, { method, path, headers, upgrade = false }, body) {
		const stream = await link.open();
		try {
			const sent = body === undefined ? headers : [...headers, ["content-length", String(body.byteLength)]];
			await writeFrame(stream, { method, path, port: LINK_PAGE_PORT, headers: sent, upgrade });
			const sending = async () => {
				if (upgrade) return;
				if (body !== undefined && body.byteLength > 0) await stream.write(new Uint8Array(body));
				await stream.finish();
			};
			// Pi may answer before it read the whole body; what matters is its answer.
			void sending().catch(() => {});
			return { head: await readFrame(stream), stream };
		} catch (error) {
			void stream.reset();
			void stream.stop();
			throw error;
		}
	}

	/** Sends a request; answers the answer's head and its stream. */
	async request(head, body) {
		if (this.#link === undefined) throw new Error("not connected");
		return this.#ask(this.#link, head, body);
	}

	stop() {
		this.#stopped = true;
		this.#link?.close();
		void this.#device?.close();
	}
}

/** The whole of `stream`, out of Brotli. */
export async function unpacked(stream) {
	const parts = [];
	for (let chunk = await next(stream); chunk !== undefined; chunk = await next(stream)) parts.push(chunk);
	return unbrotli(new Uint8Array(await new Blob(parts).arrayBuffer()));
}

/** The next bytes of `stream`; `undefined` at its end. */
export const next = (stream) => stream.read(READ_BYTES);
