// sw.js — Service Worker do App Shell.
// Importante: NÃO cacheia a si mesmo (o browser já trata sw.js com rede sempre
// revalidada), e nunca intercepta chamadas cross-origin (CDNs de libs),
// deixando a rede/HTTP cache nativo cuidar delas.
//
// Estratégia: Network First para HTML/CSS/JS do app shell (sempre tenta
// buscar a versão mais nova; só usa o cache se a rede falhar), e Cache First
// para os ícones estáticos. Isso evita o bug de "corrigi o código mas o app
// continua rodando a versão antiga": com Cache First puro em todos os
// arquivos, um usuário que já instalou o PWA nunca recebe atualizações de
// JS, pois o SW considera que já tem tudo e nunca vai à rede.
//
// SEMPRE que este arquivo ou qualquer arquivo do APP_SHELL for alterado,
// incremente CACHE_VERSION — isso dispara o 'activate' que limpa o cache
// antigo e evita assets obsoletos presos no dispositivo do usuário.

const CACHE_VERSION = 'hq-reader-shell-v9';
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
  './js/libraryRepository.js',
  './js/metadataService.js',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

// Extensões sempre atualizadas via rede primeiro (código do app shell).
const NETWORK_FIRST_RE = /\.(html|css|js|json)$/;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then((cache) =>
      Promise.all(
        APP_SHELL.map((url) =>
          fetch(url, { cache: 'no-cache' })
            .then((resp) => (resp.ok ? cache.put(url, resp) : null))
            .catch((err) => {
              // Não deixa uma falha pontual de precache impedir a instalação do SW.
              console.warn('Precache parcial:', url, err);
            })
        )
      )
    )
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
  // deixando a rede/HTTP cache nativo cuidar delas.
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Nunca interceptar o próprio sw.js.
  if (url.pathname.endsWith('/sw.js')) return;

  const isAppCode = NETWORK_FIRST_RE.test(url.pathname) || url.pathname.endsWith('/');

  if (isAppCode) {
    // Network First ignorando cache HTTP antigo: sempre busca a versão mais
    // nova do servidor e cai para o cache apenas se estiver offline.
    const networkFetch = request.mode === 'navigate'
      ? fetch(request)
      : fetch(request.url, { cache: 'no-cache', credentials: 'same-origin' });

    event.respondWith(
      networkFetch
        .then((response) => {
          if (response && response.status === 200) {
            const clone = response.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put(request, clone));
          }
          return response;
        })
        .catch(() => caches.match(request, { ignoreSearch: true }))
    );
  } else {
    // Cache First para assets estáticos (ícones): raramente mudam, prioriza
    // velocidade e uso offline.
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          if (response && response.status === 200) {
            const clone = response.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put(request, clone));
          }
          return response;
        });
      })
    );
  }
});
