// Service worker: app shell offline, live data always from the network.
const VERSION = "mira-__SHELL_HASH__";   // filled in by the server: a hash of the dashboard's files (mira/web.py)
const SHELL = ["./", "index.html", "app.css", "common.js", "app.js", "sheet.js", "live.js", "layout.js", "live3d.js", "planedit.js", "settings.js", "glb.js", "vendor/three.module.min.js", "nav3d.js", "walk3d.js", "vendor/CSS2DRenderer.js", "manifest.webmanifest", "favicon.svg", "scene/light.jpg", "scene/dark.jpg",
  "favicon.ico", "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.includes("/api/")) return; // live data: network only
  // network first: an updated MIRA shows at once; the saved copy is only for when it is unreachable
  e.respondWith(caches.open(VERSION).then((cache) =>
    fetch(e.request, { cache: "no-cache" }).then((r) => { if (r.ok) cache.put(e.request, r.clone()); return r; })
      .catch(async () => (await cache.match(e.request, { ignoreSearch: true })) || Response.error())));
});
