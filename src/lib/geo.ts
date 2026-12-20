/**
 * src/lib/geo.ts — định vị chính xác, tìm địa danh, tìm đường & chấm điểm an toàn.
 *
 * - Google Maps (tùy chọn): đặt VITE_GOOGLE_MAPS_API_KEY (khóa trình duyệt, giới
 *   hạn theo tên miền trong Google Cloud Console). Dùng Geocoder + DirectionsService.
 * - Khi không có khóa hoặc Google lỗi: dùng Nominatim (OpenStreetMap) để tìm địa
 *   danh và OSRM để tính tuyến (ô tô: project-osrm.org; đi bộ: hồ sơ foot của FOSSGIS).
 */

export interface LatLng { lat: number; lng: number }
export interface PlaceResult extends LatLng { name: string; address?: string; source: string }
export interface Hazard extends LatLng {
  name: string; weight: number; level: 'danger' | 'watch'; source: string;
  /** Bán kính ảnh hưởng riêng (m); mặc định HAZARD_RADIUS_M. Đoạn đường ngập dùng bán kính nhỏ. */
  radiusM?: number;
  /** Các điểm cùng nhóm (ví dụ cùng một con đường ngập) chỉ tính một lần, lấy điểm gần nhất. */
  group?: string;
}
export interface RouteOption {
  id: string;
  provider: string;
  path: LatLng[];
  distanceM: number;
  durationS: number;
  summary: string;
  hazards: Array<{ name: string; distanceM: number; level: string; source: string }>;
  riskScore: number;
  /** Tuyến đi sát (dưới 80 m, hoặc nằm trên đoạn ngập) ít nhất một điểm mức nguy hiểm. */
  passesDanger?: boolean;
  /** Tuyến ước lượng (đường chim bay), không đánh giá được độ an toàn. */
  estimated?: boolean;
  recommended?: boolean;
  /** Đoạn nối ngoài bản đồ (m): khoảng cách lớn nhất từ điểm đi/đến tới đường mà dịch vụ bám vào. */
  offRoadM?: number;
  offRoadStartM?: number;
  offRoadEndM?: number;
  /** Tuyến tốt nhất hiện có nhưng đoạn nối > OFFROAD_OK_M nên không gắn "Khuyên dùng". */
  bestAvailable?: boolean;
}

/** Đoạn nối ngoài bản đồ tối đa (m) để còn được gắn "Khuyên dùng". */
export const OFFROAD_OK_M = 100;

const GMAPS_KEY = (import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '').trim();
/** Khung bao quanh Anh Sơn để ưu tiên kết quả tìm kiếm. */
const AREA_BOUNDS = { south: 18.78, west: 104.85, north: 19.12, east: 105.32 };

export function hasGoogleMapsKey() { return !!GMAPS_KEY && !/REPLACE/i.test(GMAPS_KEY) && !gmapsAuthFailed; }

export function distanceM(a: LatLng, b: LatLng): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Khoảng cách ngắn nhất (m) từ điểm p tới đoạn thẳng a–b (xấp xỉ phẳng, đủ chính xác ở quy mô huyện). */
function distanceToSegmentM(p: LatLng, a: LatLng, b: LatLng): number {
  const kx = 111320 * Math.cos((p.lat * Math.PI) / 180);
  const ky = 110540;
  const ax = (a.lng - p.lng) * kx, ay = (a.lat - p.lat) * ky;
  const bx = (b.lng - p.lng) * kx, by = (b.lat - p.lat) * ky;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
  const x = ax + t * dx, y = ay + t * dy;
  return Math.sqrt(x * x + y * y);
}

export function distanceToPathM(p: LatLng, path: LatLng[]): number {
  if (!path.length) return Infinity;
  if (path.length === 1) return distanceM(p, path[0]);
  let best = Infinity;
  for (let i = 1; i < path.length; i++) best = Math.min(best, distanceToSegmentM(p, path[i - 1], path[i]));
  return best;
}

export function isValidLatLng(lat: unknown, lng: unknown): boolean {
  return typeof lat === 'number' && typeof lng === 'number' && isFinite(lat) && isFinite(lng) &&
    lat >= 8 && lat <= 24 && lng >= 101 && lng <= 110.5;
}

/* ---------------- Định vị GPS chính xác ---------------- */

export interface PreciseFix extends LatLng {
  /** Sai số ước tính (m, bán kính 68%). */
  accuracy: number;
  samples: number;
  /** Số lần đo đã gộp để tính trung bình. */
  averaged?: number;
  /** Đã đạt mục tiêu độ chính xác (mặc định ≤ 3 m). */
  reachedTarget?: boolean;
}

/** Mục tiêu độ chính xác của dự án: sai lệch không quá 3 m. */
export const GPS_TARGET_M = 3;

/**
 * Gộp các lần đo GPS gần nhau bằng trung bình có trọng số 1/σ² (σ = sai số máy báo),
 * bỏ các lần đo lệch xa (> 2,5σ so với điểm tốt nhất). Sai số của trung bình giảm khoảng
 * σ/√n nhưng không thấp hơn một nửa sai số tốt nhất (sai số hệ thống của GPS không giảm khi lấy trung bình).
 */
export function averageFixes(fixes: Array<{ lat: number; lng: number; accuracy: number }>): { lat: number; lng: number; accuracy: number; used: number } | null {
  const valid = fixes.filter((f) => isFinite(f.lat) && isFinite(f.lng) && f.accuracy > 0 && f.accuracy < 5000);
  if (!valid.length) return null;
  const best = valid.reduce((a, b) => (b.accuracy < a.accuracy ? b : a));
  // Chỉ gộp những lần đo đủ tốt (≤ 2 lần sai số tốt nhất, tối thiểu 6 m) và không lệch xa điểm tốt nhất.
  const cap = Math.max(6, best.accuracy * 2);
  const pool = valid.filter((f) => f.accuracy <= cap && distanceM(f, best) <= 2.5 * Math.max(f.accuracy, best.accuracy));
  let sw = 0, la = 0, lo = 0;
  for (const f of pool) { const w = 1 / (f.accuracy * f.accuracy); sw += w; la += f.lat * w; lo += f.lng * w; }
  const sigma = Math.sqrt(1 / sw);
  return { lat: la / sw, lng: lo / sw, accuracy: Math.max(best.accuracy / 2, Math.round(sigma * 10) / 10), used: pool.length };
}

/**
 * Theo dõi GPS liên tục (tối đa timeoutMs), gộp nhiều lần đo để đạt sai số mục tiêu (≤ 3 m).
 * Dừng sớm khi một lần đo hoặc trung bình đã đạt mục tiêu và có ít nhất minSamples lần đo tốt.
 * Nếu hết giờ mà chưa đạt, vẫn trả về kết quả tốt nhất kèm reachedTarget = false để giao diện
 * đề nghị người dùng kéo ghim chỉnh tay.
 */
export function preciseLocate(opts: { timeoutMs?: number; goodEnoughM?: number; minSamples?: number; onProgress?: (fix: PreciseFix) => void } = {}): Promise<PreciseFix> {
  const timeoutMs = opts.timeoutMs ?? 30000;
  const target = opts.goodEnoughM ?? GPS_TARGET_M;
  const minSamples = opts.minSamples ?? 4;
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) { reject(new Error('Trình duyệt không hỗ trợ định vị.')); return; }
    if (typeof window !== 'undefined' && window.isSecureContext === false) {
      reject(new Error('Định vị chỉ hoạt động khi trang mở bằng https:// (hoặc localhost).'));
      return;
    }
    const raw: Array<{ lat: number; lng: number; accuracy: number }> = [];
    let best: PreciseFix | null = null;
    let samples = 0;
    let lastErr = 0;
    let done = false;
    let watchId = -1;
    const current = (): PreciseFix | null => {
      const avg = averageFixes(raw);
      if (!avg) return null;
      return { lat: avg.lat, lng: avg.lng, accuracy: Math.round(avg.accuracy * 10) / 10, samples, averaged: avg.used, reachedTarget: avg.accuracy <= target };
    };
    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      if (watchId >= 0) navigator.geolocation.clearWatch(watchId);
      clearTimeout(timer);
      best = current() || best;
      if (best) resolve(best);
      else reject(err || new Error(lastErr === 2
        ? 'Thiết bị chưa xác định được vị trí. Hãy bật GPS / "Vị trí chính xác" rồi thử lại.'
        : 'Hết thời gian chờ GPS. Hãy ra chỗ thoáng và thử lại.'));
    };
    const timer = setTimeout(() => finish(), timeoutMs);
    watchId = navigator.geolocation.watchPosition(
      (pos) => {
        samples++;
        const acc = pos.coords.accuracy || 99999;
        raw.push({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: acc });
        if (raw.length > 60) raw.shift();
        best = current();
        if (!best) return;
        opts.onProgress?.(best);
        const goodSamples = raw.filter((f) => f.accuracy <= Math.max(6, target * 2)).length;
        if (best.accuracy <= target && (goodSamples >= minSamples || acc <= target / 2)) finish();
      },
      (err) => {
        lastErr = err.code;
        if (err.code === 1) { best = null; raw.length = 0; finish(new Error('Bạn đã chặn quyền vị trí. Hãy cho phép vị trí cho trang này trong cài đặt trình duyệt.')); }
        // Mã 2/3: tiếp tục chờ — watchPosition sẽ tự thử lại cho tới hết thời gian.
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: timeoutMs }
    );
  });
}

/* ---------------- Google Maps loader ---------------- */

let gmapsPromise: Promise<any> | null = null;
let gmapsAuthFailed = false;
const authFailureListeners: Array<() => void> = [];

/** Google gọi gm_authFailure khi khóa sai / chưa bật API (có thể xảy ra SAU khi script đã tải). */
export function onGoogleMapsAuthFailure(cb: () => void) { authFailureListeners.push(cb); }

/** Tải Google Maps JavaScript API một lần (chỉ khi có VITE_GOOGLE_MAPS_API_KEY). */
export function loadGoogleMaps(): Promise<any> {
  if (!hasGoogleMapsKey()) return Promise.reject(new Error('Chưa cấu hình VITE_GOOGLE_MAPS_API_KEY.'));
  if (gmapsAuthFailed) return Promise.reject(new Error('Khóa Google Maps không hợp lệ hoặc chưa bật API.'));
  if (gmapsPromise) return gmapsPromise;
  gmapsPromise = new Promise((resolve, reject) => {
    const w = window as any;
    if (w.google?.maps?.importLibrary) { resolve(w.google); return; }
    const cb = '__safemapGmapsReady';
    w[cb] = () => resolve(w.google);
    w.gm_authFailure = () => {
      gmapsAuthFailed = true;
      reject(new Error('Khóa Google Maps không hợp lệ hoặc chưa bật API.'));
      authFailureListeners.forEach((cb) => cb());
    };
    const s = document.createElement('script');
    s.src = 'https://maps.googleapis.com/maps/api/js?key=' + encodeURIComponent(GMAPS_KEY) +
      '&v=weekly&language=vi&region=VN&loading=async&callback=' + cb;
    s.async = true;
    s.onerror = () => reject(new Error('Không tải được Google Maps.'));
    document.head.appendChild(s);
    setTimeout(() => reject(new Error('Google Maps tải quá lâu.')), 15000);
  }).catch((err) => { gmapsPromise = null; throw err; });
  return gmapsPromise;
}

/* ---------------- Tìm địa danh ---------------- */

async function geocodeGoogle(query: string): Promise<PlaceResult[]> {
  const g = await loadGoogleMaps();
  const { Geocoder } = await g.maps.importLibrary('geocoding');
  const res = await new Geocoder().geocode({
    address: query,
    region: 'vn',
    bounds: AREA_BOUNDS,
    componentRestrictions: { country: 'VN' },
  });
  return (res.results || []).filter((r: any) => !(r.partial_match && (r.types || []).some((t: string) => /administrative_area_level_[12]|country/.test(t)))).slice(0, 5).map((r: any) => ({
    name: r.address_components?.[0]?.long_name || r.formatted_address,
    address: r.formatted_address,
    lat: r.geometry.location.lat(),
    lng: r.geometry.location.lng(),
    source: 'Google Maps',
  }));
}

function foldText(v: string) {
  return String(v || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd').toLowerCase();
}

/** Nhận tọa độ gõ trực tiếp: "18.93, 105.07", "18,9325 105,0764" hoặc link Google Maps có "@lat,lng". */
export function parseCoordinateQuery(query: string): PlaceResult | null {
  const q = query.trim();
  const at = q.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/) || q.match(/[?&](?:q|query|ll|destination)=(-?\d+\.\d+),\s*(-?\d+\.\d+)/);
  let lat: number, lng: number;
  if (at) { lat = Number(at[1]); lng = Number(at[2]); }
  else {
    const m = q.match(/^(-?\d{1,2}(?:[.,]\d+)?)\s*[,;\s]\s*(-?\d{2,3}(?:[.,]\d+)?)$/);
    if (!m) return null;
    lat = Number(m[1].replace(',', '.')); lng = Number(m[2].replace(',', '.'));
  }
  if (!isValidLatLng(lat, lng)) return null;
  return { name: 'Tọa độ ' + lat.toFixed(5) + ', ' + lng.toFixed(5), lat, lng, source: 'Tọa độ nhập tay' };
}

async function fetchJson(url: string, ms = 8000): Promise<any> {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const t = setTimeout(() => ctrl?.abort(), ms);
  try {
    const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: ctrl?.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

const VIEWBOX = [AREA_BOUNDS.west, AREA_BOUNDS.north, AREA_BOUNDS.east, AREA_BOUNDS.south].join(',');

async function geocodeNominatim(query: string, bounded: boolean): Promise<PlaceResult[]> {
  const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=8&countrycodes=vn&accept-language=vi' +
    '&viewbox=' + VIEWBOX + (bounded ? '&bounded=1' : '') + '&q=' + encodeURIComponent(query);
  const rows = await fetchJson(url);
  return (rows || []).map((r: any) => ({
    name: r.name || String(r.display_name || '').split(',')[0],
    address: r.display_name,
    lat: Number(r.lat),
    lng: Number(r.lon),
    source: 'OpenStreetMap',
  })).filter((p: PlaceResult) => isValidLatLng(p.lat, p.lng));
}

/** Photon (komoot): tìm gần đúng, chịu được gõ thiếu dấu/thiếu chữ, ưu tiên quanh Anh Sơn. */
async function geocodePhoton(query: string): Promise<PlaceResult[]> {
  const url = 'https://photon.komoot.io/api/?limit=8&lat=18.93&lon=105.07&location_bias_scale=0.6&bbox=104.4,18.5,105.9,19.6&q=' + encodeURIComponent(query);
  const data = await fetchJson(url);
  return ((data && data.features) || []).map((f: any) => {
    const pr = f.properties || {};
    const parts = [pr.street, pr.district, pr.city, pr.county, pr.state].filter(Boolean);
    return {
      name: pr.name || parts[0] || query,
      address: parts.join(', '),
      lat: Number(f.geometry?.coordinates?.[1]),
      lng: Number(f.geometry?.coordinates?.[0]),
      source: 'OpenStreetMap',
    };
  }).filter((p: PlaceResult) => isValidLatLng(p.lat, p.lng));
}

/** Mức khớp giữa câu tìm và tên kết quả (0–1), không phân biệt dấu. */
function relevance(query: string, p: PlaceResult) {
  const words = foldText(query).split(/[\s,]+/).filter((w) => w.length > 1 && !['xa', 'thon', 'xom', 'huyen', 'tinh', 'anh', 'son', 'nghe', 'an'].includes(w));
  if (!words.length) return 0.5;
  const hay = foldText(p.name + ' ' + (p.address || ''));
  return words.filter((w) => hay.includes(w)).length / words.length;
}

/** Điểm xếp hạng: khớp từ khóa, cộng thêm khi tên trùng hẳn hoặc bắt đầu bằng từ khóa (ưu tiên "Tường Sơn" hơn "Trường THCS Tường Sơn"). */
function rankScore(query: string, p: PlaceResult) {
  const strip = (t: string) => foldText(t).replace(/^(xa|thon|xom|ban|phuong|thi tran|huyen)\s+/, '').trim();
  const q = strip(query), name = strip(p.name);
  let score = relevance(query, p);
  if (name === q) score += 0.5;
  else if (name.startsWith(q)) score += 0.25;
  return score - Math.min(0.1, name.length / 1000);
}

/**
 * Tìm địa danh. Thứ tự: tọa độ gõ tay → Google (nếu có khóa) → Photon → Nominatim
 * (trong khung Anh Sơn, rồi toàn Nghệ An). Ném lỗi nếu MỌI dịch vụ đều không kết nối được.
 */
export async function geocode(query: string): Promise<PlaceResult[]> {
  const q = query.trim().slice(0, 160);
  if (!q) return [];
  const coord = parseCoordinateQuery(q);
  if (coord) return [coord];

  const hasArea = /anh s[ơo]n|ngh[eệ] an/i.test(foldText(q)) || /anh s[ơo]n|nghệ an/i.test(q);
  const attempts: Array<() => Promise<PlaceResult[]>> = [];
  if (hasGoogleMapsKey()) attempts.push(() => geocodeGoogle(hasArea ? q : q + ', Nghệ An'));
  attempts.push(() => geocodePhoton(q));
  attempts.push(() => geocodeNominatim(q, true));
  if (!hasArea) attempts.push(() => geocodeNominatim(q + ', Nghệ An', false));

  const all: PlaceResult[] = [];
  let failures = 0;
  for (const run of attempts) {
    try {
      const rows = await run();
      all.push(...rows);
      if (all.filter((p) => relevance(q, p) >= 0.99).length >= 3) break;
    } catch {
      failures++;
    }
  }
  if (!all.length && failures === attempts.length) {
    throw new Error('Không kết nối được dịch vụ tìm địa điểm. Kiểm tra mạng, hoặc gõ tọa độ (ví dụ 18.93, 105.07).');
  }
  const center = { lat: (AREA_BOUNDS.north + AREA_BOUNDS.south) / 2, lng: (AREA_BOUNDS.east + AREA_BOUNDS.west) / 2 };
  const seen = new Set<string>();
  return all
    .filter((p) => relevance(q, p) > 0)
    .filter((p) => { const k = p.lat.toFixed(4) + ',' + p.lng.toFixed(4); if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => (rankScore(q, b) - rankScore(q, a)) || (distanceM(a, center) - distanceM(b, center)));
}

/* ---------------- Tìm đường ---------------- */

async function routesGoogle(from: LatLng, to: LatLng, mode: 'driving' | 'walking'): Promise<RouteOption[]> {
  const g = await loadGoogleMaps();
  const { DirectionsService } = await g.maps.importLibrary('routes');
  const res = await new DirectionsService().route({
    origin: from,
    destination: to,
    travelMode: mode === 'walking' ? 'WALKING' : 'DRIVING',
    provideRouteAlternatives: true,
    region: 'vn',
    language: 'vi',
  });
  return (res.routes || []).map((r: any, i: number) => {
    const legs = r.legs || [];
    return {
      id: 'g' + i,
      provider: 'Google Maps',
      path: (r.overview_path || []).map((p: any) => ({ lat: p.lat(), lng: p.lng() })),
      distanceM: legs.reduce((s: number, l: any) => s + (l.distance?.value || 0), 0),
      durationS: legs.reduce((s: number, l: any) => s + (l.duration?.value || 0), 0),
      summary: r.summary || '',
      hazards: [],
      riskScore: 0,
    };
  });
}

/**
 * Máy chủ OSRM theo phương tiện. project-osrm.org chỉ có hồ sơ ô tô, nên đi bộ dùng máy chủ
 * hồ sơ đi bộ thật của FOSSGIS (routing.openstreetmap.de — openstreetmap.org dùng cho chế độ đi bộ).
 * Không bao giờ lấy tuyến ô tô rồi "đổi thời gian" để giả làm tuyến đi bộ (BUG-033).
 */
export const OSRM_ENDPOINTS = {
  driving: { url: 'https://router.project-osrm.org/route/v1/driving/', provider: 'OpenStreetMap (OSRM, ô tô)' },
  walking: { url: 'https://routing.openstreetmap.de/routed-foot/route/v1/foot/', provider: 'OpenStreetMap (OSRM, đi bộ)' },
} as const;

async function routesOsrm(from: LatLng, to: LatLng, mode: 'driving' | 'walking'): Promise<RouteOption[]> {
  const ep = OSRM_ENDPOINTS[mode];
  const url = ep.url + from.lng + ',' + from.lat + ';' + to.lng + ',' + to.lat +
    '?alternatives=3&overview=full&geometries=geojson&steps=false';
  const res = await fetch(url);
  if (!res.ok) throw new Error('máy chủ trả lỗi ' + res.status);
  const data = await res.json();
  if (data.code !== 'Ok') throw new Error(data.message || data.code);
  return (data.routes || []).map((r: any, i: number) => ({
    id: 'o' + i,
    provider: ep.provider,
    path: (r.geometry?.coordinates || []).map((c: [number, number]) => ({ lat: c[1], lng: c[0] })),
    distanceM: r.distance,
    durationS: r.duration, // thời gian do chính hồ sơ phương tiện tính (đi bộ ~5 km/h)
    summary: '',
    hazards: [],
    riskScore: 0,
  }));
}

/** Bán kính (m) quanh điểm nguy hiểm được coi là tuyến "đi gần". */
export const HAZARD_RADIUS_M = 350;

/** Chấm điểm an toàn: tuyến càng đi gần (và qua nhiều) điểm nguy hiểm thì điểm rủi ro càng cao. */
export function scoreRoutes(routes: RouteOption[], hazards: Hazard[]): RouteOption[] {
  routes.forEach((r) => {
    r.hazards = [];
    r.riskScore = 0;
    r.passesDanger = false;
    if (r.estimated) return; // đường chim bay: không chấm điểm, không khuyên dùng
    // Khung bao của tuyến (nới 400 m) để bỏ nhanh các điểm ở xa.
    let n = -90, s = 90, e = -180, w = 180;
    r.path.forEach((p) => { n = Math.max(n, p.lat); s = Math.min(s, p.lat); e = Math.max(e, p.lng); w = Math.min(w, p.lng); });
    const pad = 0.004;
    const byGroup = new Map<string, { h: Hazard; d: number; score: number }>();
    let solo = 0;
    for (const h of hazards) {
      if (h.lat > n + pad || h.lat < s - pad || h.lng > e + pad || h.lng < w - pad) continue;
      const radius = h.radiusM || HAZARD_RADIUS_M;
      const d = distanceToPathM(h, r.path);
      if (d > radius) continue;
      const close = d < Math.min(80, radius);
      const score = h.weight * (1 - d / radius) + (close ? h.weight : 0);
      if (close && h.level === 'danger') r.passesDanger = true;
      const key = h.group || 'solo:' + (solo++);
      const prev = byGroup.get(key);
      if (!prev || d < prev.d) byGroup.set(key, { h, d, score: Math.max(score, prev ? prev.score : 0) });
    }
    byGroup.forEach(({ h, d, score }) => {
      r.hazards.push({ name: h.name, distanceM: Math.round(d), level: h.level, source: h.source });
      r.riskScore += score;
    });
    r.hazards.sort((a, b) => (a.level === b.level ? 0 : a.level === 'danger' ? -1 : 1) || a.distanceM - b.distanceM);
    r.riskScore = Math.round(r.riskScore * 10) / 10;
  });
  // Chọn tuyến ít rủi ro nhất (ưu tiên tuyến không đi sát điểm nguy hiểm); ngang nhau thì tuyến nhanh hơn.
  const far = (r: RouteOption) => Number((r.offRoadM || 0) > OFFROAD_OK_M);
  const sorted = [...routes].sort((a, b) =>
    (Number(!!a.estimated) - Number(!!b.estimated)) || (Number(!!a.passesDanger) - Number(!!b.passesDanger)) ||
    (far(a) - far(b)) || (a.riskScore - b.riskScore) || (a.durationS - b.durationS));
  sorted.forEach((r) => { r.recommended = false; r.bestAvailable = false; });
  if (sorted[0] && !sorted[0].estimated) {
    if (far(sorted[0])) sorted[0].bestAvailable = true; // lệch xa: chỉ là "tốt nhất hiện có"
    else sorted[0].recommended = true;
  }
  return sorted;
}

/**
 * Máy chủ chỉ đường "bám" điểm đi/đến vào đoạn đường gần nhất mà nó biết. Ở Anh Sơn dữ liệu đường còn
 * thưa nên có lúc bám lệch hàng trăm mét (kể cả bám cả hai đầu vào cùng một chỗ → tuyến "0 m").
 * Hàm này đo độ lệch ở hai đầu (tương đương waypoints[].distance của OSRM), nối thêm đoạn đó vào
 * đường vẽ, quãng đường và thời gian, và ghi lại để không gắn "Khuyên dùng" khi lệch quá OFFROAD_OK_M.
 */
function addConnectors(r: RouteOption, from: LatLng, to: LatLng, mode: 'driving' | 'walking'): RouteOption {
  if (r.estimated || !r.path.length || r.offRoadM !== undefined) return r;
  const a = distanceM(from, r.path[0]), b = distanceM(r.path[r.path.length - 1], to);
  const extra = (a > 5 ? a : 0) + (b > 5 ? b : 0);
  return {
    ...r,
    path: [...(a > 5 ? [from] : []), ...r.path, ...(b > 5 ? [to] : [])],
    distanceM: r.distanceM + extra,
    durationS: r.durationS + extra / 1.25, // đoạn nối coi như đi bộ
    offRoadM: Math.round(Math.max(a, b)), offRoadStartM: Math.round(a), offRoadEndM: Math.round(b),
  };
}

/** Tính các tuyến (Google → OSRM → mạng đường lưu sẵn trên máy → đường chim bay) và chấm điểm. */
export async function planRoutes(from: LatLng, to: LatLng, mode: 'driving' | 'walking', hazards: Hazard[]): Promise<{ routes: RouteOption[]; note: string }> {
  let routes: RouteOption[] = [];
  let note = '';
  if (hasGoogleMapsKey()) {
    try { routes = await routesGoogle(from, to, mode); } catch (err) { note = 'Google Maps lỗi (' + (err as Error).message + '), dùng OpenStreetMap. '; }
  }
  if (!routes.length) {
    try { routes = await routesOsrm(from, to, mode); } catch (err) {
      note += mode === 'walking'
        ? 'Dịch vụ tìm đường đi bộ đang không phản hồi (' + (err as Error).message + '); SafeMap không dùng tuyến ô tô thay cho người đi bộ. '
        : 'Không tính được tuyến đường bộ (' + (err as Error).message + '). ';
    }
  }
  routes = routes.map((r) => addConnectors(r, from, to, mode));
  // Dịch vụ trực tuyến lỗi, hoặc mọi tuyến đều bám lệch xa: thêm tuyến tính trên máy từ mạng đường lưu sẵn.
  if (!routes.length || routes.every((r) => (r.offRoadM || 0) > OFFROAD_OK_M)) {
    try {
      const { localRoutes } = await import('./localroute');
      const local = await localRoutes(from, to, mode, hazards);
      if (local.length) {
        if (routes.length) note += 'Dịch vụ chỉ đường bám điểm lệch xa nên SafeMap tính thêm tuyến từ bản đồ đường lưu sẵn. ';
        else note += 'Tuyến được tính ngay trên máy từ bản đồ đường lưu sẵn (dữ liệu OpenStreetMap). ';
        routes = routes.concat(local);
      }
    } catch { /* không có dữ liệu đường lưu sẵn cho vùng này */ }
  }
  if (!routes.length) {
    const d = distanceM(from, to);
    routes = [{ id: 'line', provider: 'Đường chim bay', path: [from, to], distanceM: d, durationS: d / (mode === 'walking' ? 1.25 : 8), summary: 'đường thẳng', hazards: [], riskScore: 0, estimated: true }];
    note += 'Chỉ hiển thị hướng đường chim bay, không phải đường đi thực tế, nên không đánh giá được độ an toàn.';
  }
  const scored = scoreRoutes(routes, hazards);
  const best = scored[0];
  if (best && !best.estimated && (best.offRoadM || 0) > OFFROAD_OK_M) {
    note += 'Điểm đi hoặc điểm đến cách đoạn đường gần nhất trên bản đồ ' + Math.round(best.offRoadM || 0) +
      ' m (đường vào chưa có trên bản đồ), nên quãng đường chỉ là ước tính; hãy đi theo lối vào thực tế.';
  }
  return { routes: scored, note: note.trim() };
}

export function googleDirectionsUrl(from: LatLng, to: LatLng, mode: 'driving' | 'walking') {
  return 'https://www.google.com/maps/dir/?api=1&origin=' + from.lat.toFixed(6) + ',' + from.lng.toFixed(6) +
    '&destination=' + to.lat.toFixed(6) + ',' + to.lng.toFixed(6) + '&travelmode=' + mode;
}
