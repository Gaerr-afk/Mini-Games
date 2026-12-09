// 무너지는 성, 움직이는 성 — 서비스 워커(GitHub Pages /Mini-Games/castle/)
// 페이지(index.html, 약 7MB 한 파일)는 '네트워크 먼저' — 새 버전을 올리면 바로 받고, 오프라인이면 마지막으로 받은 것.
// 아이콘·manifest는 '캐시 먼저'. 중계 서버(workers.dev)·글꼴 등 다른 주소 요청은 건드리지 않음(온라인 대전은 늘 네트워크).
const VER = 'cc-v1';
const CORE = ['./index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(VER).then(c => c.addAll(CORE)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => (k.startsWith('cc-') || k.startsWith('castle-')) && k !== VER).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const r = e.request; if (r.method !== 'GET') return; const u = new URL(r.url); if (u.origin !== location.origin) return;
  if (r.mode === 'navigate' || u.pathname.endsWith('/index.html') || u.pathname.endsWith('/')) {
    e.respondWith(fetch(r).then(res => { if (res.ok) { const cp = res.clone(); caches.open(VER).then(c => c.put('./index.html', cp)); } return res; }).catch(() => caches.match('./index.html')));
    return;
  }
  e.respondWith(caches.match(r).then(hit => hit || fetch(r).then(res => { if (res.ok) { const cp = res.clone(); caches.open(VER).then(c => c.put(r, cp)); } return res; })));
});
