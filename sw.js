const CACHE_NAME = "voice-memo-shell-v43";
const APP_SHELL = [
  "./",
  "./index.html",
  "./app.js",
  "./web/audio/audio-source.js",
  "./web/audio/file-pipeline.js",
  "./web/audio/audio-resampler.js",
  "./web/wasm/asr-worker.js",
  "./web/wasm/pcm-worklet.js",
  "./web/wasm/dist/sherpa_embed_asr_wasm.js",
  "./web/wasm/dist/sherpa_embed_asr_wasm.wasm",
  "./manifest.webmanifest",
  "./VERSION",
  "./icon.svg"
];
const NETWORK_FIRST_DESTINATIONS = new Set(["script", "worker", "style"]);

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key.startsWith("voice-memo-shell-") && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Keep navigation and executable shell assets current while online. The
  // previous cache-first strategy could combine a fresh index.html with stale
  // app.js/Worker code indefinitely because the cache revision was unchanged.
  // Offline launches still fall back to the last successfully cached response.
  if (request.mode === "navigate" || NETWORK_FIRST_DESTINATIONS.has(request.destination)) {
    event.respondWith(
      fetch(request, { cache: "no-cache" })
        .then(async (response) => {
          if (response.ok && response.type === "basic") {
            const copy = response.clone();
            const cacheKey = request.mode === "navigate" ? "./index.html" : request;
            try {
              const cache = await caches.open(CACHE_NAME);
              await cache.put(cacheKey, copy);
            } catch (error) {
              // A cache quota/write failure must not turn a successful network
              // response into an application load failure.
              console.warn("Shell asset cache update failed:", error);
            }
          }
          return response;
        })
        .catch(async () => {
          const cacheKey = request.mode === "navigate" ? "./index.html" : request;
          return (await caches.match(cacheKey)) || Response.error();
        })
    );
    return;
  }

  // Large immutable runtime/model assets remain cache-first for fast offline
  // startup. The shell cache revision above invalidates the old app bundle.
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then(async (response) => {
        if (response.ok && response.type === "basic") {
          const copy = response.clone();
          try {
            const cache = await caches.open(CACHE_NAME);
            await cache.put(request, copy);
          } catch (error) {
            console.warn("Static asset cache update failed:", error);
          }
        }
        return response;
      });
    })
  );
});
