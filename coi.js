/* coi.js — cross-origin isolation no GitHub Pages.
   O Pages não permite configurar COOP/COEP; este service worker adiciona
   os cabeçalhos às respostas da própria origem e a página recarrega uma
   vez, liberando SharedArrayBuffer (worker de emulação). Sem ele, a
   casca roda no fallback single-thread declarado no overlay. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return; // catálogo/ROMs: CORS do servidor
  event.respondWith(
    fetch(event.request).then((response) => {
      if (response.status === 0) return response;
      const headers = new Headers(response.headers);
      headers.set('Cross-Origin-Opener-Policy', 'same-origin');
      headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
      headers.set('Cross-Origin-Resource-Policy', 'same-origin');
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    })
  );
});
