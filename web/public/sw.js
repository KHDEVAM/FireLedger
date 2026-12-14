// FireLedger field mode: keeps the app shell and the last loaded data available offline.
const CACHE = 'fireledger-v2';
// country files can be tens of MB: only the most recently opened ones stay available offline
const KEEP_COUNTRIES = 3;
const COUNTRY_FILE = /\/data\/[A-Z]{3}\/monthly\.json$/;

async function trimCountries(cache) {
  const files = (await cache.keys()).filter((r) => COUNTRY_FILE.test(new URL(r.url).pathname));
  // keys come back in insertion order; a re-fetched file was re-inserted at the end
  await Promise.all(files.slice(0, Math.max(files.length - KEEP_COUNTRIES, 0)).map((r) => cache.delete(r)));
}

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(['/', '/manifest.webmanifest'])).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return; // live data is never served from this cache
  // network first, cache as fallback: fresh when online, usable when offline
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then(async (cache) => {
            // delete first so a re-opened country moves to the end of the order
            if (COUNTRY_FILE.test(url.pathname)) await cache.delete(event.request);
            await cache.put(event.request, copy);
            if (COUNTRY_FILE.test(url.pathname)) await trimCountries(cache);
          });
        }
        return response;
      })
      .catch(() => caches.match(event.request).then((hit) => hit || caches.match('/'))),
  );
});
