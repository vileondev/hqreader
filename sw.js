// sw.js — Service Worker: Cache First para o App Shell.
// Importante: NÃO cacheia a si mesmo (o browser já trata sw.js com rede sempre
// revalidada), e nunca intercepta chamadas cross-origin (CDNs de libs),
// deixando a rede/HTTP cache nativo cuidar delas.

const CACHE_VERSION = 'hq-reader-shell-v1';
const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './manifest.json',
  './js/app.js',
  './js/fileParser.js',
  './js/pageFlip.js',
  './js/bubbleDetector.js',
  './js/storage.js',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then((cache) => cache.addAll(APP_SHELL))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_VERSION)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Só tratamos GET e apenas same-origin: CDNs externas (PDF.js, JSZip, etc.)
  // seguem direto para a rede/cache HTTP padrão do navegador.
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Nunca interceptar o próprio sw.js.
  if (url.pathname.endsWith('/sw.js')) return;

  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request)
        .then((response) => {
          if (response && response.status === 200) {
            const clone = response.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put(request, clone));
          }
          return response;
        })
        .catch(() => cached);
    })
  );
});
