/* The Investing Game — service worker.
 *
 * Push only. There is deliberately NO offline caching here: the board
 * must always show fresh game state, never a stale copy, so the fetch
 * handler is a plain pass-through (it exists so the app counts as
 * installable and can receive pushes).
 */
const SW_VERSION = '2026-12-01-makeover-2';
self.addEventListener('install', () => { self.skipWaiting(); });
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    await self.clients.claim();
    // A new service worker means a new deploy: reload any open window so
    // an installed home-screen app never sits on a stale shell.
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).origin === self.location.origin && 'navigate' in w) {
        try { await w.navigate(w.url); } catch (e) { /* already fresh is fine */ }
      }
    }
  })());
});
self.addEventListener('fetch', () => { /* pass-through — the network answers */ });

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; }
  catch (e) { data = { body: event.data ? event.data.text() : '' }; }
  const options = {
    body: data.body || '',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: { book: data.book || 'paper' },
  };
  event.waitUntil(self.registration.showNotification(data.title || 'Our Investing', options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const book = (event.notification.data && event.notification.data.book) || 'paper';
  const url = '/?book=' + encodeURIComponent(book);
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).origin === self.location.origin) {
        await w.focus();
        if ('navigate' in w) { try { await w.navigate(url); } catch (e) { /* already there is fine */ } }
        return;
      }
    }
    await self.clients.openWindow(url);
  })());
});
