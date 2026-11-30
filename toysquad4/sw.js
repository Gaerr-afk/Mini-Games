// 장난감 특공대 4 서비스 워커 (v5.0)
// - 모든 같은 출처 파일은 "네트워크 우선": 온라인이면 항상 최신 파일(index.html · assets/*.js), 오프라인일 때만 저장본 사용
// - 게임 파일을 바꿔도 VERSION 을 안 올려도 최신이 반영됨 (sw.js 자체를 바꿀 때만 VERSION 변경)
// - 중계 서버(다른 출처) 요청은 건드리지 않음
const VERSION = 'toysquad4-v5.0';
const FILES = ['./', 'index.html', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => Promise.all(FILES.map(f => c.add(new Request(f, { cache: 'reload' })).catch(() => {})))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('toysquad4-') && k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  const isPage = req.mode === 'navigate' || /\/(index\.html)?$/.test(url.pathname);
  const key = isPage ? 'index.html' : req;
  e.respondWith(fetch(req, { cache: 'no-cache' }).then(res => {
    if (res.ok) { const cp = res.clone(); caches.open(VERSION).then(c => c.put(key, cp)).catch(() => {}); }
    return res;
  }).catch(() => caches.match(key, { ignoreSearch: true }).then(h => h || (isPage ? caches.match('./') : undefined)).then(h => h || Response.error())));
});
