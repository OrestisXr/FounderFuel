// Minimal service worker: lets the site be installed on a phone's home screen.
// It does not cache anything, so you always get the latest version of the site.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
