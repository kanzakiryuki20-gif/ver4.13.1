/**
 * Tìm đường ngay trên máy bằng mạng đường đóng gói sẵn của 7 khu vực (public/data/areas/*.json,
 * dữ liệu OpenStreetMap qua Overture Maps). Không cần mạng, không phụ thuộc máy chủ chỉ đường.
 *
 * Dữ liệu đường ở Anh Sơn còn thưa (nhiều ngõ, lối vào trường/bệnh viện chưa có trên bản đồ), nên
 * mỗi kết quả luôn ghi rõ "đoạn nối ngoài bản đồ": khoảng cách từ điểm đi/đến tới đoạn đường gần nhất.
 */
import { AREAS, loadAreaBundle, type OsmWay } from './hydro';
import type { Hazard, LatLng, RouteOption } from './geo';

interface Graph { nodes: Array<[number, number]>; adj: Array<Array<[number, number]>> }
interface Snap { a: number; b: number; t: number; point: [number, number]; distM: number }

const graphs = new Map<string, Promise<Graph | null>>();

function hv(a: [number, number], b: [number, number]): number {
  const R = 6371000, r = Math.PI / 180;
  const dLa = (b[0] - a[0]) * r, dLn = (b[1] - a[1]) * r;
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLn / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function inArea(a: (typeof AREAS)[number], p: LatLng): boolean {
  const dLat = a.radiusKm / 111, dLng = a.radiusKm / (111 * Math.cos((a.lat * Math.PI) / 180));
  return Math.abs(p.lat - a.lat) <= dLat && Math.abs(p.lng - a.lng) <= dLng;
}

/** Các khu vực có dữ liệu đường phủ điểm này. */
export function areasCovering(p: LatLng) { return AREAS.filter((a) => inArea(a, p)); }

function buildGraph(ways: OsmWay[], mode: 'driving' | 'walking'): Graph {
  const idx = new Map<string, number>();
  const nodes: Array<[number, number]> = [];
  const adj: Array<Array<[number, number]>> = [];
  const id = (p: [number, number]) => {
    const k = p[0].toFixed(5) + ',' + p[1].toFixed(5);
    let i = idx.get(k);
    if (i === undefined) { i = nodes.length; idx.set(k, i); nodes.push(p); adj.push([]); }
    return i;
  };
  for (const w of ways) {
    if (w.kind !== 'road') continue;
    if (mode === 'driving' && w.highway === 'track') continue; // đường đất: chỉ tính cho đi bộ
    for (let i = 1; i < w.geom.length; i++) {
      const a = id(w.geom[i - 1]), b = id(w.geom[i]);
      if (a === b) continue;
      const d = hv(w.geom[i - 1], w.geom[i]);
      adj[a].push([b, d]); adj[b].push([a, d]);
    }
  }
  return { nodes, adj };
}

/** Mạng đường gộp từ mọi khu vực phủ các điểm; null nếu có điểm nằm ngoài vùng dữ liệu. */
async function graphFor(points: LatLng[], mode: 'driving' | 'walking'): Promise<Graph | null> {
  if (!points.every((p) => areasCovering(p).length)) return null;
  const ids = [...new Set(points.flatMap((p) => areasCovering(p).map((a) => a.id)))].sort();
  const key = mode + ':' + ids.join('+');
  let g = graphs.get(key);
  if (!g) {
    g = Promise.all(ids.map((i) => loadAreaBundle(i))).then((bs) => {
      const ways = bs.flatMap((b) => (b ? b.ways : []));
      return ways.some((w) => w.kind === 'road') ? buildGraph(ways, mode) : null;
    });
    g.then((x) => { if (!x) graphs.delete(key); });
    graphs.set(key, g);
  }
  return g;
}

/** Chiếu điểm lên đoạn đường gần nhất (xấp xỉ phẳng, đủ chính xác trong vài km). */
function snap(g: Graph, p: [number, number]): Snap | null {
  const kx = 111320 * Math.cos((p[0] * Math.PI) / 180), ky = 110540;
  let best: Snap | null = null;
  for (let a = 0; a < g.nodes.length; a++) {
    for (const [b] of g.adj[a]) {
      if (b < a) continue;
      const A = g.nodes[a], B = g.nodes[b];
      const vx = (B[1] - A[1]) * kx, vy = (B[0] - A[0]) * ky;
      const px = (p[1] - A[1]) * kx, py = (p[0] - A[0]) * ky;
      const L = vx * vx + vy * vy;
      const t = L ? Math.max(0, Math.min(1, (px * vx + py * vy) / L)) : 0;
      const d = Math.hypot(px - t * vx, py - t * vy);
      if (!best || d < best.distM) best = { a, b, t, distM: d, point: [A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t] };
    }
  }
  return best;
}

/** Hệ số phạt cạnh gần điểm nguy hiểm (dùng cho phương án "tránh điểm nguy hiểm"). */
function penaltyFn(hazards: Hazard[]) {
  return (A: [number, number], B: [number, number]) => {
    if (!hazards.length) return 1;
    const m: [number, number] = [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2];
    let f = 1;
    for (const h of hazards) {
      const r = h.radiusM || 350;
      const d = hv(m, [h.lat, h.lng]);
      if (d < r) f = Math.max(f, h.level === 'danger' ? 12 : 4);
    }
    return f;
  };
}

/** Dijkstra từ một điểm đã chiếu; trả về khoảng cách thật (m) và mảng truy vết. */
function dijkstra(g: Graph, s: Snap, pen?: (A: [number, number], B: [number, number]) => number) {
  const n = g.nodes.length;
  const cost = new Float64Array(n).fill(Infinity), dist = new Float64Array(n).fill(Infinity);
  const prev = new Int32Array(n).fill(-1);
  const heap: Array<[number, number]> = [];
  const push = (c: number, v: number) => {
    heap.push([c, v]);
    let i = heap.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; }
  };
  const pop = () => {
    const top = heap[0], last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1; let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]]; i = m;
      }
    }
    return top;
  };
  const seed = (v: number, d: number) => {
    const c = d * (pen ? pen(s.point, g.nodes[v]) : 1);
    if (c < cost[v]) { cost[v] = c; dist[v] = d; push(c, v); }
  };
  seed(s.a, hv(s.point, g.nodes[s.a]));
  seed(s.b, hv(s.point, g.nodes[s.b]));
  while (heap.length) {
    const [c, u] = pop();
    if (c > cost[u]) continue;
    for (const [v, w] of g.adj[u]) {
      const nc = c + w * (pen ? pen(g.nodes[u], g.nodes[v]) : 1);
      if (nc < cost[v]) { cost[v] = nc; dist[v] = dist[u] + w; prev[v] = u; push(nc, v); }
    }
  }
  return { cost, dist, prev };
}

function finish(g: Graph, d: ReturnType<typeof dijkstra>, t: Snap) {
  const ea = d.cost[t.a] + hv(g.nodes[t.a], t.point), eb = d.cost[t.b] + hv(g.nodes[t.b], t.point);
  const end = ea <= eb ? t.a : t.b;
  if (!Number.isFinite(d.cost[end])) return null;
  const roadM = d.dist[end] + hv(g.nodes[end], t.point);
  const nodes: Array<[number, number]> = [];
  for (let v = end; v !== -1; v = d.prev[v]) nodes.push(g.nodes[v]);
  nodes.reverse();
  return { roadM, nodes };
}

/** Tốc độ dùng để ước tính thời gian: đi bộ 4,5 km/h; xe máy trên đường nhỏ ~25 km/h. */
const SPEED = { walking: 1.25, driving: 7 };

/**
 * Tối đa 2 phương án trên mạng đường lưu sẵn: ngắn nhất, và tránh điểm nguy hiểm (nếu khác).
 * Đoạn nối từ điểm đi/đến tới đường gần nhất được cộng vào quãng đường và ghi trong offRoadM.
 */
export async function localRoutes(from: LatLng, to: LatLng, mode: 'driving' | 'walking', hazards: Hazard[]): Promise<RouteOption[]> {
  const g = await graphFor([from, to], mode);
  if (!g) return [];
  const s = snap(g, [from.lat, from.lng]), t = snap(g, [to.lat, to.lng]);
  if (!s || !t) return [];
  const out: RouteOption[] = [];
  const variants: Array<{ id: string; pen?: ReturnType<typeof penaltyFn>; label: string }> = [
    { id: 'l0', label: 'ngắn nhất' },
    { id: 'l1', pen: penaltyFn(hazards), label: 'tránh điểm nguy hiểm' },
  ];
  for (const v of variants) {
    const r = finish(g, dijkstra(g, s, v.pen), t);
    if (!r) continue;
    const path: LatLng[] = [from, { lat: s.point[0], lng: s.point[1] }, ...r.nodes.map(([lat, lng]) => ({ lat, lng })), { lat: t.point[0], lng: t.point[1] }, to];
    const distanceM = s.distM + r.roadM + t.distM;
    if (out.some((o) => Math.abs(o.distanceM - distanceM) < 15)) continue; // trùng phương án trước
    out.push({
      id: v.id, provider: 'Bản đồ đường lưu sẵn (OSM) · ' + v.label, path, distanceM, durationS: distanceM / SPEED[mode],
      summary: '', hazards: [], riskScore: 0, offRoadM: Math.round(Math.max(s.distM, t.distM)),
      offRoadStartM: Math.round(s.distM), offRoadEndM: Math.round(t.distM),
    });
  }
  return out;
}

/**
 * Quãng đường theo mạng đường (m) từ một điểm tới nhiều đích (cho "Nơi an toàn gần nhất").
 * Trả về null cho đích không tính được; kèm đoạn nối ngoài bản đồ ở hai đầu.
 */
export async function roadDistances(from: LatLng, targets: LatLng[], mode: 'driving' | 'walking' = 'walking'):
  Promise<Array<{ distanceM: number; offRoadM: number } | null>> {
  const g = await graphFor([from, ...targets], mode);
  if (!g) return targets.map(() => null);
  const s = snap(g, [from.lat, from.lng]);
  if (!s) return targets.map(() => null);
  const d = dijkstra(g, s);
  return targets.map((p) => {
    const t = snap(g, [p.lat, p.lng]);
    if (!t) return null;
    const r = finish(g, d, t);
    return r ? { distanceM: s.distM + r.roadM + t.distM, offRoadM: Math.round(Math.max(s.distM, t.distM)) } : null;
  });
}
