// Takes files shared to the installed print app (WhatsApp → Share → Print) and hands them to the page,
// so photos are straightened/shrunk on the phone before upload, like normal uploads.
// Nothing else is cached: every other request goes to the network as usual.
const SHARE = 'qrprint-share';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  const m = url.pathname.match(/^\/p\/([^/]+)\/share$/);
  if (event.request.method !== 'POST' || !m || url.origin !== self.location.origin) return;
  event.respondWith((async () => {
    const back = `/p/${m[1]}`;
    try {
      const form = await event.request.formData();
      const cache = await caches.open(SHARE);
      for (const k of await cache.keys()) await cache.delete(k);
      const files = form.getAll('files').filter((f) => f && typeof f === 'object' && f.size).slice(0, 10);
      await Promise.all(files.map((f, i) => cache.put(`/__share/${i}`, new Response(f, {
        headers: { 'Content-Type': f.type || 'application/octet-stream', 'X-Name': encodeURIComponent(f.name || `file-${i + 1}`) },
      }))));
      const text = [form.get('url'), form.get('text'), form.get('title')].filter(Boolean).join(' ');
      await cache.put('/__share/meta', new Response(JSON.stringify({ count: files.length, text, at: Date.now() })));
      return Response.redirect(`${back}?shared=1`, 303);
    } catch {
      return Response.redirect(`${back}?share=failed`, 303);
    }
  })());
});
