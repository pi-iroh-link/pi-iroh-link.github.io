// The link page's service worker. Pi's page, in the frame, asks its own origin for everything: those requests go to the
// link page's top document (`__link/shell.js`), which holds the iroh connection. The link page's own files come from its
// host, or the last copy kept. Pi's page registers `/sw.js` too: here that is this file, so the two never compete.

const KEPT = "pi-iroh-link-1";
/** How long a tab may take to say whether it holds the connection. */
const HOLDS_MS = 2_000;
const OWN = ["/", "/__link/shell.css", "/__link/shell.js", "/__link/link.js", "/__link/shim.js"];
/** Pi's own files, kept so they cross the relay once: those Pi says never change, and public ones for their time. */
const FILES = "pi-iroh-link-files-1";
const FILES_MAX = 400;
const KEPT_AT = "x-pi-iroh-link-kept-at";
/** Pi's content-named files, which it also offers in Brotli. */
const BUNDLE = "/_chord/web/";
const SIGNED_OUT = "/__pi-iroh/signed-out";
const SIGN_IN = "/_pi-roam/sign-in/leandro.iroh-link/";
/** Statuses whose answers have no body. */
const EMPTY = new Set([101, 204, 205, 304]);

self.addEventListener("install", (event) => {
	self.skipWaiting();
	event.waitUntil(caches.open(KEPT).then((cache) => cache.addAll(OWN)));
});

self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
	const { request } = event;
	const url = new URL(request.url);
	if (url.origin !== self.location.origin) return;
	// The top document is always the link page, whatever address it was opened at; Pi lives in its frame.
	if (request.mode === "navigate" && request.destination === "document") event.respondWith(own("/"));
	else if (url.pathname.startsWith("/__link/")) event.respondWith(own(url.pathname));
	else if (url.pathname === SIGNED_OUT) event.respondWith(signedOut());
	else event.respondWith(file(event, url).catch((error) => unreachable(error)));
});

self.addEventListener("push", (event) => event.waitUntil(notify(event.data?.json() ?? {})));

/** Shows that a session's turn ended, unless Pi is on screen, or another plugin's notification (`connector/push-sw.js` does the same on a computer). */
async function notify(said) {
	const { session, name, how, body, tag, path } = said;
	// Another plugin's notification says what no page of Pi's shows: it comes also while Pi is on screen.
	if (body === undefined) {
		const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
		if (pages.some(({ visibilityState }) => visibilityState === "visible")) return;
	}
	const text = body ?? (how === "failed" ? "Failed" : "Finished, or waiting for you");
	const about = tag === undefined ? session : `announcement ${tag}`;
	await self.registration.showNotification(name || "Pi", {
		body: text,
		tag: about,
		renotify: true,
		data: { session, path },
	});
}

self.addEventListener("notificationclick", (event) => {
	event.notification.close();
	event.waitUntil(openTapped(event.notification.data ?? {}));
});

/**
 * Shows `session`, or what another plugin's notification leads to (`path`; without one, Pi as it is), in the tab that
 * holds the connection, else in a new one.
 */
async function openTapped({ session, path }) {
	const open = await shell().catch(() => undefined);
	if (open === undefined) {
		const to = session ? `#open=${encodeURIComponent(session)}` : path ? `#at=${encodeURIComponent(path)}` : "";
		return self.clients.openWindow(`/${to}`);
	}
	if (session || path) open.postMessage({ link: "open", session, path });
	await open.focus();
}

/** One of the link page's own files: its host's, or the last copy when the host can't be reached. */
async function own(path) {
	const cache = await caches.open(KEPT);
	try {
		const answer = await fetch(path, { cache: "no-cache" });
		if (answer.ok) await cache.put(path, answer.clone());
		return answer;
	} catch {
		return (await cache.match(path)) ?? Response.error();
	}
}

function signedOut() {
	const body = `<!doctype html><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="light dark"><body style="font:1rem system-ui;text-align:center;padding:3rem 1rem"><p>Signed out.</p><p><a href="${SIGN_IN}">Sign in again</a></p>`;
	return new Response(body, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

function unreachable(error) {
	return new Response(`Pi can't be reached now: ${error instanceof Error ? error.message : error}\n`, {
		status: 502,
		headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
	});
}

/** How long, in ms, `answer` may be used again without asking. */
function lasts(answer) {
	const says = answer.headers.get("cache-control") ?? "";
	if (answer.status !== 200 || !/\b(immutable|public)\b/.test(says)) return 0;
	return Number(/\bmax-age=(\d+)/.exec(says)?.[1] ?? 0) * 1000;
}

/** Pi's answer: one kept, while it may be used, else Pi's now, kept when it may be. */
async function file(event, url) {
	const { request } = event;
	if (request.method !== "GET" || request.mode === "navigate" || request.headers.has("range"))
		return ask(request, url);
	const cache = await caches.open(FILES);
	const kept = await cache.match(request);
	if (kept && Date.now() - Number(kept.headers.get(KEPT_AT)) < lasts(kept)) return kept;
	const answer = await ask(request, url);
	if (lasts(answer) === 0) return answer;
	const headers = new Headers(answer.headers);
	headers.set(KEPT_AT, String(Date.now()));
	const copy = new Response(answer.clone().body, { status: 200, headers });
	event.waitUntil(
		cache
			.put(request, copy)
			.then(() => cache.keys())
			// Oldest first: files of versions long gone.
			.then((all) => Promise.all(all.slice(0, -FILES_MAX).map((old) => cache.delete(old))))
			.catch(() => {}),
	);
	return answer;
}

/** The id of the document last known to hold the connection. */
let holder;

/** The document holding the connection: of several tabs, the one that says so (`shell.js`: it has the lock). */
async function shell() {
	const known = holder && (await self.clients.get(holder));
	if (known && (await holds(known))) return known;
	const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
	const asked = all
		.filter(({ frameType }) => frameType === "top-level")
		.map(async (client) => ((await holds(client)) ? client : Promise.reject(new Error("another tab"))));
	const found = await Promise.any(asked).catch(() => {
		throw new Error("the link page is closed");
	});
	holder = found.id;
	return found;
}

/** Whether `client` says it holds the connection, within a moment. */
function holds(client) {
	return new Promise((resolve) => {
		const { port1, port2 } = new MessageChannel();
		const timer = setTimeout(resolve, HOLDS_MS, false);
		port1.onmessage = ({ data }) => {
			clearTimeout(timer);
			port1.close();
			resolve(data === true);
		};
		client.postMessage({ link: "holds" }, [port2]);
	});
}

/** Pi's answer to `request`, through the shell. */
async function ask(request, url) {
	const navigates = request.mode === "navigate";
	const headers = [...request.headers];
	if (!["GET", "HEAD"].includes(request.method)) headers.push(["origin", self.location.origin]);
	if (request.method === "GET" && url.pathname.startsWith(BUNDLE)) headers.push(["accept-encoding", "br"]);
	if (navigates)
		headers.push(["sec-fetch-mode", "navigate"], ["sec-fetch-dest", "document"], ["sec-fetch-site", "same-origin"]);
	const body = ["GET", "HEAD"].includes(request.method) ? undefined : await request.arrayBuffer();
	const { port1: port, port2 } = new MessageChannel();
	const head = new Promise((resolve, reject) => {
		port.onmessage = ({ data }) => (data.error === undefined ? resolve(data) : reject(new Error(data.error)));
	});
	request.signal.addEventListener("abort", () => port.postMessage("cancel"));
	(await shell()).postMessage(
		{ link: "request", head: { method: request.method, path: url.pathname + url.search, headers }, body },
		body === undefined ? [port2] : [port2, body],
	);
	const answer = await head;
	const type = answer.headers.find(([name]) => name.toLowerCase() === "content-type")?.[1] ?? "";
	const init = { status: answer.status, headers: answer.headers };
	if (EMPTY.has(answer.status) || request.method === "HEAD") {
		port.postMessage("cancel");
		return new Response(null, init);
	}
	const stream = bodyOf(port);
	if (!navigates || !type.startsWith("text/html")) return new Response(stream, init);
	return withShim(await new Response(stream).text(), init);
}

/** The answer's body, asked of the shell chunk by chunk as the page takes it. */
function bodyOf(port) {
	return new ReadableStream(
		{
			pull: (controller) =>
				new Promise((resolve, reject) => {
					port.onmessage = ({ data }) => {
						if (data.error !== undefined) return reject(new Error(data.error));
						if (data.chunk === undefined) {
							controller.close();
							port.close();
						} else controller.enqueue(new Uint8Array(data.chunk));
						resolve();
					};
					port.postMessage("pull");
				}),
			cancel: () => port.postMessage("cancel"),
		},
		{ highWaterMark: 0 },
	);
}

/** Pi's page `html` with the script giving it WebSockets over the link, allowed by the page's own nonce. */
function withShim(html, init) {
	const headers = new Headers(init.headers);
	// Only Pi's own pages have one: a page shown in a frame of theirs is left alone.
	const nonce = /'nonce-([^']+)'/.exec(headers.get("content-security-policy") ?? "")?.[1];
	if (nonce === undefined) return new Response(html, init);
	headers.delete("content-length");
	const script = `<script nonce="${nonce}" src="/__link/shim.js"></script>`;
	const at = /<!doctype[^>]*>(\s*<html[^>]*>)?(\s*<head[^>]*>)?/i.exec(html)?.[0].length ?? 0;
	return new Response(html.slice(0, at) + script + html.slice(at), { status: init.status, headers });
}
