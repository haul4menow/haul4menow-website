// Haul4MeNow customer order app — minimal service worker.
// Caches the app shell so the installed app opens fast and standalone;
// windows, orders and tracking always go to the network so availability
// and order status are never stale.
const CACHE = "h4m-order-v1";
const SHELL = [
  "/order",
  "/order/manifest.webmanifest",
  "/order/icons/icon-192.png",
  "/order/icons/icon-512.png",
  "/order/icons/apple-touch-icon.png",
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
  if (url.pathname === "/actions") return;
  if (SHELL.includes(url.pathname)) {
    event.respondWith(
      caches.match(event.request).then((hit) => hit || fetch(event.request))
    );
  }
});
