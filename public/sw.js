/* Anh Sơn SafeMap — Service Worker
 * Giữ "vỏ" ứng dụng (HTML, JS, CSS, biểu tượng) trong bộ nhớ đệm để trang vẫn mở được khi mất sóng.
 * Từ v4.9.0 tải sẵn TOÀN BỘ tệp của ứng dụng (danh sách trong /precache.json) để mọi trang
 * dùng được khi mất mạng / mất điện. Không lưu dữ liệu Firebase hay API trợ lý AI.
 */
const CACHE = 'safemap-shell-v4.13.1';
const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png', '/icon-maskable-512.png'];

/** Tải các tệp trong precache.json còn thiếu; lỗi từng tệp không làm hỏng cả lượt. */
async function precacheAll() {
  const c = await caches.open(CACHE);
  let files = [];
  try {
    const res = await fetch('/precache.json', { cache: 'no-cache' });
    if (res.ok) files = (await res.json()).files || [];
  } catch (e) { /* mất mạng: bỏ qua */ }
  const list = [...new Set([...SHELL, ...files])];
  let ok = 0;
  await Promise.all(list.map(async (u) => {
    try {
      if (await c.match(u, { ignoreVary: true })) { ok++; return; }
      const res = await fetch(u, { cache: 'no-cache' });
      if (res.ok) { await c.put(u, res); ok++; }
    } catch (e) { /* bỏ qua tệp lỗi */ }
  }));
  return { ok, total: list.length };
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL))
      .then(() => precacheAll().catch(() => null))
      .then(() => self.skipWaiting())
  );
});

// Trang "Khi mất điện" yêu cầu kiểm tra/tải lại toàn bộ tệp ứng dụng.
self.addEventListener('message', (event) => {
  if (!event.data || event.data.type !== 'precache') return;
  const port = event.ports && event.ports[0];
  event.waitUntil(precacheAll().then(
    (r) => port && port.postMessage(r),
    () => port && port.postMessage({ ok: 0, total: 0 })
  ));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('safemap-shell-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  // Trang HTML: ưu tiên mạng (luôn có bản mới), mất mạng thì dùng bản đã lưu.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req, { cache: 'no-cache' })
        .then((res) => { const copy = res.clone(); caches.open(CACHE).then((c) => c.put('/index.html', copy)); return res; })
        .catch(() => caches.match('/index.html', { ignoreVary: true }))
    );
    return;
  }
  // Tệp đã băm tên (/assets/*), biểu tượng và dữ liệu khu vực đóng gói sẵn (/data/*): dùng bộ đệm trước.
  // Dữ liệu /data/ đổi theo phiên bản ứng dụng (tên bộ đệm mới → tải lại cả gói).
  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/data/') || SHELL.includes(url.pathname)) {
    event.respondWith(
      caches.match(req, { ignoreSearch: true, ignoreVary: true }).then((hit) => hit || fetch(req).then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
        return res;
      }))
    );
  }
});
