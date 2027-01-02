// AS ভয়েস কিবোর্ড service worker — cache-first for app shell + wasm.
// Model files are cached by app.js in the same cache after first download.
const CACHE = "as-voice-keyboard-v1";
const SHELL = ["./", "index.html", "app.js", "manifest.webmanifest",
               "icon.svg", "tinyasr.wasm.b64", "tinyasr-relaxed.wasm.b64"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(self.clients.claim());
});
self.addEventListener("fetch", e => {
  e.respondWith(
    caches.match(e.request).then(hit => hit || fetch(e.request).then(res => {
      if (res.ok && e.request.method === "GET") {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy));
      }
      return res;
    }))
  );
});
