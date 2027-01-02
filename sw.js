/* Surf Shack Manager — service worker.
   Solo guarda en caché los archivos propios de la app para que abra rápido
   e instalable. Nunca cachea respuestas de Supabase ni datos de notas:
   todo lo que no sea de este mismo sitio va directo a la red. */
const CACHE = 'surf-shack-v15';
const ARCHIVOS = [
  './',
  './index.html',
  './forecast.html',
  './app.js',
  './styles.css',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-180.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(ARCHIVOS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // Supabase y cualquier otro sitio: siempre red, sin caché.
  if (url.origin !== self.location.origin || event.request.method !== 'GET') return;
  // Archivos propios: red primero (para recibir correcciones), caché si no hay internet.
  event.respondWith(
    fetch(event.request)
      .then((respuesta) => {
        const copia = respuesta.clone();
        caches.open(CACHE).then((cache) => cache.put(event.request, copia));
        return respuesta;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true }))
  );
});
