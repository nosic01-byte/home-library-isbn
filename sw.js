/* Service worker: приложение открывается и без интернета.
 *
 * Стратегия — «сначала сеть»: при наличии связи телефон всегда получает свежую
 * версию приложения (обновления доходят сразу), без связи — последнюю сохранённую.
 * Запросы к API книг и CDN не трогаем: их кэширует сам app.js.
 */
const CACHE = 'lib-shell-v11';
const SHELL = ['./', 'index.html', 'app.js', 'ocr.js', 'styles.css', 'manifest.webmanifest', 'icon.svg'];
const NET_TIMEOUT = 4000;

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

function fromNetwork(req){
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), NET_TIMEOUT);
    fetch(req, {cache: 'no-cache'}).then(res => {
      clearTimeout(t);
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {});
      }
      resolve(res);
    }, err => { clearTimeout(t); reject(err); });
  });
}

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(
    fromNetwork(e.request).catch(() =>
      caches.match(e.request, {ignoreSearch: true}).then(hit => hit || caches.match('index.html')))
  );
});
