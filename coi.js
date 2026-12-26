/* coi.js — cross-origin isolation no GitHub Pages.
   O Pages não permite configurar COOP/COEP; este service worker adiciona
   os cabeçalhos às respostas da própria origem e a página recarrega uma
   vez, liberando SharedArrayBuffer (worker de emulação). Sem ele (TV
   webOS pode recusar service worker, storage ou o isolamento), a casca
   roda no fallback single-thread declarado no overlay/diagnóstico —
   nunca tela morta nem "emu 0,00 ms" calado.

   Só GET da própria origem passa por aqui: Range de disco e catálogo
   são cross-origin (CORS do servidor) e não podem ser reescritos;
   POST/PUT idem. Falha de rede devolve a resposta do fetch como veio
   (o erro aparece na casca, com etapa nomeada). */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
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
    }).catch(() => fetch(event.request))
  );
});
