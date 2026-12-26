// The link page's top document: pairs with the code in the address, holds the connection and shows Pi in a frame. The
// frame's requests come from the service worker (`/sw.js`), its WebSockets from `shim.js`.

import { next, PiLink, pair, unpacked } from "./link.js";

const LOCK = "pi-iroh-link";
const SIGN_IN = "/_pi-roam/sign-in/leandro.iroh-link/";
const STORE = "pi-iroh-link";
/** How long the page may be hidden before the connection is looked at again. */
const HIDDEN_MS = 5_000;

const byId = (id) => document.getElementById(id);
const frame = byId("pi");
let link;
let hiddenAt = 0;
/** Where in Pi the frame starts: what a tapped notification is about. */
let opens = "/";

function say(text, act, does) {
	byId("status").textContent = text;
	byId("notice").hidden = false;
	const button = byId("act");
	button.hidden = act === undefined;
	button.textContent = act ?? "";
	button.onclick = does ?? null;
}

/** The kept state, `{ key, host, name, relays }`, in the browser's database. */
function store(mode, work) {
	return new Promise((resolve, reject) => {
		const opening = indexedDB.open(STORE, 1);
		opening.onupgradeneeded = () => opening.result.createObjectStore("state");
		opening.onerror = () => reject(opening.error);
		opening.onsuccess = () => {
			const change = opening.result.transaction("state", mode);
			const asked = work(change.objectStore("state"));
			change.oncomplete = () => resolve(asked.result);
			change.onerror = () => reject(change.error);
		};
	});
}

/** What the host calls this browser: "Chrome · Android". */
function deviceName() {
	const agent = navigator.userAgent;
	const find = (names) => names.find(([, pattern]) => pattern.test(agent))?.[0];
	const browser = find([
		["Firefox", /Firefox|FxiOS/],
		["Edge", /Edg/],
		["Samsung Internet", /SamsungBrowser/],
		["Chrome", /Chrome|CriOS/],
		["Safari", /Safari/],
	]);
	const system = find([
		["Android", /Android/],
		["iPhone", /iPhone/],
		["iPad", /iPad/],
		["Mac", /Mac/],
		["Windows", /Windows/],
	]);
	return [browser ?? "Browser", system].filter(Boolean).join(" · ");
}

/** An arrival address of Pi's and nothing else: anyone can write a link to this page (`arrival.ts` has the same). */
const ARRIVAL = /^\/at\/w\/[\w~-][\w.~-]*(\/[\w~-][\w.~-]*)*(\?view=[\w.-]+)?$/;

/** Pi's address of `session`, an id alone, or else `path` where it is an arrival address; `undefined`: neither. */
function pathOf(session, path) {
	if (session) return `/at/w/${encodeURIComponent(session)}`;
	return typeof path === "string" && ARRIVAL.test(path) ? path : undefined;
}

/** What the code's address says: the one-time code, and the relays when not n0's. It is taken out of the address. */
function asked() {
	const params = new URLSearchParams(location.hash.slice(1));
	const code = params.get("pair");
	const session = params.get("open");
	const at = params.get("at");
	opens = pathOf(session, at) ?? opens;
	if (code !== null || session !== null || at !== null) history.replaceState(null, "", "/");
	return code === null ? undefined : { code, relays: params.get("relays") ?? "" };
}

async function start() {
	const wanted = asked();
	if (!("serviceWorker" in navigator) || !("locks" in navigator))
		return say("This browser can't open Pi: it has no service workers here (a private window?).");
	await navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" });
	await navigator.serviceWorker.ready;
	// One tab at a time: the newest takes the connection over.
	await new Promise((resolve) => {
		navigator.locks
			.request(LOCK, { steal: true }, () => {
				resolve();
				return new Promise(() => {});
			})
			.catch(() => {
				link?.stop();
				link = undefined;
				frame.remove();
				say("Pi is open in another tab.", "Use it here", () => location.reload());
			});
	});
	let state = await store("readonly", (kept) => kept.get("state"));
	if (wanted !== undefined) {
		say("Pairing with your Pi…");
		const key = state?.key ?? crypto.getRandomValues(new Uint8Array(32));
		try {
			const paired = await pair(wanted.code, key, deviceName(), wanted.relays);
			state = { key, relays: wanted.relays, ...paired };
		} catch (error) {
			return say(error instanceof Error ? error.message : String(error));
		}
		const now = state;
		await store("readwrite", (kept) => kept.put(now, "state"));
		void navigator.storage?.persist?.();
		// Another Pi's sign-in, or an ended one, is no use here.
		localStorage.clear();
	}
	if (state === undefined)
		return say("Not paired yet. In Pi: Settings → Iroh link → Pair a phone, then scan the code.");
	open(state);
}

function open(state) {
	let shown = false;
	say(`Connecting to ${state.name}…`);
	link = new PiLink({
		...state,
		tell: ({ state: now, detail }) => {
			console.info("pi-iroh-link:", now, detail ?? "");
			if (now === "unpaired") {
				frame.remove();
				return say(`${state.name} no longer knows this device. Pair it again from Pi's settings.`);
			}
			if (now === "connected" && !shown) {
				shown = true;
				frame.src = localStorage.length === 0 ? SIGN_IN : opens;
				frame.hidden = false;
				byId("notice").hidden = true;
			}
			// Once Pi shows, its own page says when it is offline.
			if (now === "connecting" && !shown) say(`Can't reach ${state.name} yet, trying again. Is it awake?`);
		},
	});
}

/** One request of the frame's, from the service worker: the head, then a chunk each time it asks. */
async function serve({ head, body }, port) {
	let stream;
	/** What is left of an answer unpacked whole. */
	let whole;
	let over = false;
	const cancel = () => {
		over = true;
		void stream?.reset();
		void stream?.stop();
		port.close();
	};
	port.onmessage = async ({ data }) => {
		if (data === "cancel") return cancel();
		try {
			const chunk = whole === undefined ? await next(stream) : whole.shift();
			port.postMessage({ chunk: chunk?.buffer }, chunk === undefined ? [] : [chunk.buffer]);
		} catch (error) {
			if (!over) port.postMessage({ error: String(error) });
		}
	};
	try {
		if (link === undefined) throw new Error("not connected");
		const answer = await link.request(head, body);
		stream = answer.stream;
		if (over) return cancel();
		const packed = ([name, value]) => name.toLowerCase() === "content-encoding" && value === "br";
		if (answer.head.headers.some(packed)) {
			whole = [await unpacked(stream)];
			answer.head.headers = answer.head.headers.filter(
				(each) => !packed(each) && each[0].toLowerCase() !== "content-length",
			);
		}
		port.postMessage(answer.head);
	} catch (error) {
		port.postMessage({ error: error instanceof Error ? error.message : String(error) });
	}
}

// Messages wait for this with `addEventListener`, unlike `onmessage`.
navigator.serviceWorker?.startMessages();
navigator.serviceWorker?.addEventListener("message", ({ data, ports }) => {
	if (data?.link === "holds") ports[0].postMessage(link !== undefined);
	if (data?.link === "open") {
		const path = pathOf(data.session, data.path);
		if (path === undefined) return;
		opens = path;
		if (!frame.hidden) frame.src = opens;
	}
	if (data?.link === "request") void serve(data, ports[0]);
});

/** `push`: this page's worker shows notifications (`this-device.ts`). For `shim.js`, `upgrade`: opens an upgraded request; its raw bytes then go both ways. */
window.piIrohLink = {
	push: true,
	upgrade: async (path, headers) => {
		if (link === undefined) throw new Error("not connected");
		const { head, stream } = await link.request({ method: "GET", path, headers, upgrade: true });
		const end = () => {
			void stream.reset();
			void stream.stop();
		};
		return { head, stream: { read: () => next(stream), write: (bytes) => stream.write(bytes), end } };
	},
};

document.addEventListener("visibilitychange", () => {
	if (document.hidden) hiddenAt = Date.now();
	else if (Date.now() - hiddenAt > HIDDEN_MS) void link?.check();
});
addEventListener("online", () => void link?.check());

start().catch((error) => say(`Something went wrong: ${error instanceof Error ? error.message : error}`));
