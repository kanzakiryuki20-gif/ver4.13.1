/**
 * src/lib/offline.ts — "Gói dùng khi mất điện": tải sẵn (khi còn mạng) mọi dữ liệu cần để app
 * vẫn chạy được khi mất mạng / mất điện kéo dài:
 *  - toàn bộ tệp của ứng dụng (bản web: service worker tải theo /precache.json);
 *  - mưa theo giờ 7 khu vực (14 ngày quanh lúc tải) và lưu lượng sông Lam;
 *  - bản đồ đường đi + sông suối (OpenStreetMap) và độ cao địa hình của 7 khu vực
 *    → phân tích "Đường ngập" và bản đồ nền vector chạy được khi không có mạng.
 * Ảnh nền bản đồ KHÔNG được tải hàng loạt (chính sách của OpenStreetMap/Esri cấm),
 * chỉ những ô người dùng đã xem mới được lưu.
 */
import { AREAS, fetchAreaRain, fetchRiver, analyzeFloodRoads, flushStoredElevations, storedElevationCount, storedOsmAreas } from './hydro';

export interface OfflinePackStatus {
  at: number;
  okAreas: string[];
  failed: Array<{ id: string; name: string; msg: string }>;
  assets: { ok: number; total: number } | null;
  river: boolean;
}

const KEY = 'safemap.offline.v1';

export function getOfflinePack(): OfflinePackStatus | null {
  try {
    const raw = localStorage.getItem(KEY);
    const d = raw ? JSON.parse(raw) : null;
    return d && typeof d.at === 'number' ? d : null;
  } catch { return null; }
}

function savePack(s: OfflinePackStatus) {
  try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* bỏ qua */ }
}

/** Nhờ service worker tải đủ mọi tệp của ứng dụng (chỉ bản web; bản APK đã có sẵn trong máy). */
async function precacheAppFiles(timeoutMs = 60000): Promise<{ ok: number; total: number } | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  const reg = await Promise.race([
    navigator.serviceWorker.ready,
    new Promise<null>((r) => setTimeout(() => r(null), 4000)),
  ]);
  const sw = reg && (reg.active || reg.waiting || reg.installing);
  if (!sw) return null;
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    const t = setTimeout(() => resolve(null), timeoutMs);
    ch.port1.onmessage = (e) => { clearTimeout(t); resolve(e.data && typeof e.data.total === 'number' ? e.data : null); };
    sw.postMessage({ type: 'precache' }, [ch.port2]);
  });
}

export type PackProgress = (pct: number, msg: string) => void;

export async function downloadOfflinePack(onProgress: PackProgress, opts: { webAssets: boolean }): Promise<OfflinePackStatus> {
  const steps = AREAS.length + 2;
  let done = 0;
  const tick = (msg: string) => onProgress(Math.round((done / steps) * 100), msg);

  tick('Đang lưu các tệp của ứng dụng…');
  const assets = opts.webAssets ? await precacheAppFiles().catch(() => null) : null;
  done++;

  tick('Đang tải lưu lượng sông Lam…');
  const river = await fetchRiver().then(() => true, () => false);
  done++;

  const okAreas: string[] = [];
  const failed: OfflinePackStatus['failed'] = [];
  for (const a of AREAS) {
    const label = a.name.replace(/\s*\(.*\)$/, '');
    try {
      tick('Đang tải mưa — ' + label + '…');
      await fetchAreaRain(a.lat, a.lng);
      // Chạy một lần phân tích đường ngập: tải đường đi (OSM) và đo độ cao mọi điểm cần dùng.
      await analyzeFloodRoads(a, 2, (m) => tick(label + ': ' + m.replace(/^Đang /, 'đang ')));
      okAreas.push(a.id);
    } catch (e) {
      failed.push({ id: a.id, name: label, msg: (e as Error).message || 'Lỗi không rõ' });
    }
    done++;
  }
  await flushStoredElevations();
  const status: OfflinePackStatus = { at: Date.now(), okAreas, failed, assets, river };
  savePack(status);
  onProgress(100, failed.length ? 'Xong, nhưng ' + failed.length + ' khu vực chưa tải được.' : 'Đã tải xong toàn bộ.');
  return status;
}

/** Thống kê dữ liệu đang có trên máy (để trang "Khi mất điện" hiển thị). */
export async function offlineInventory(): Promise<{ osmAreas: number; roads: number; elevPoints: number }> {
  const [osm, elevPoints] = await Promise.all([storedOsmAreas().catch(() => []), storedElevationCount().catch(() => 0)]);
  return { osmAreas: osm.length, roads: osm.reduce((s, a) => s + a.ways.filter((w) => w.kind === 'road').length, 0), elevPoints };
}

/* ---------------- Tiết kiệm pin ---------------- */

const SAVER_KEY = 'safemap.saver';
export function isSaverOn(): boolean {
  try { return localStorage.getItem(SAVER_KEY) === '1'; } catch { return false; }
}
export function setSaver(on: boolean) {
  document.documentElement.classList.toggle('saver', on);
  try { localStorage.setItem(SAVER_KEY, on ? '1' : '0'); } catch { /* bỏ qua */ }
}

/** Mức pin (0–1) và trạng thái sạc, nếu trình duyệt cho biết (Chrome/Android WebView). */
export async function batteryInfo(): Promise<{ level: number; charging: boolean; on: (cb: () => void) => void } | null> {
  const nav = navigator as any;
  if (typeof nav.getBattery !== 'function') return null;
  try {
    const b = await nav.getBattery();
    return {
      get level() { return b.level; }, get charging() { return b.charging; },
      on: (cb: () => void) => { b.addEventListener('levelchange', cb); b.addEventListener('chargingchange', cb); },
    } as any;
  } catch { return null; }
}
