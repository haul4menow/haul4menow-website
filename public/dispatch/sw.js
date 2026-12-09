// Haul4MeNow Dispatch — minimal service worker.
// Caches the app shell so the installed app opens fast and standalone;
// everything else (API, photos) always goes to the network so job data
// is never stale.
const CACHE = "h4m-dispatch-v1";
const SHELL = [
  "/dispatch",
  "/dispatch/manifest.webmanifest",
  "/dispatch/icons/icon-192.png",
  "/dispatch/icons/icon-512.png",
  "/dispatch/icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET") return;
  if (url.pathname.startsWith("/dispatch/api") || url.pathname.startsWith("/dispatch/photos")) return;
  if (SHELL.includes(url.pathname)) {
    event.respondWith(
      caches.match(event.request).then((hit) => hit || fetch(event.request))
    );
  }
});
