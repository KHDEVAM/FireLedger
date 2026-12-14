import type { Aoi, Meta, Monthly, MonthValue, Series } from './types';

export interface Region {
  meta: Meta;
  monthly: Monthly;
}

const base = `${import.meta.env.BASE_URL}data`;

/** One country of the worldwide record (data/index.json). */
export interface CountryInfo {
  code: string;
  /** ISO 3166-1 alpha-2, for names translated by the browser (Intl.DisplayNames) */
  iso2?: string;
  name: string;
  bbox: [number, number, number, number];
  cells?: number;
  /** 1 degree cells holding the country's fire records: id = (lat + 90) * 360 + (lon + 180), south-west corner */
  r1?: number[];
}

export interface WorldIndex {
  default: string;
  regions: CountryInfo[];
}

/** Harmonized 1 degree x year totals of the whole world, for the globe. */
export interface World {
  cell_size_deg: number;
  cells: [number, number][];
  c: number[];
  y: number[];
  h: number[];
}

const json = async <T>(url: string): Promise<T> => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return (await r.json()) as T;
};

export async function loadIndex(): Promise<WorldIndex> {
  const idx = await json<Partial<WorldIndex>>(`${base}/index.json`);
  const regions = idx.regions ?? [];
  return { default: idx.default ?? regions[0]?.code ?? 'MAR', regions };
}

export const loadWorld = (): Promise<World | null> => json<World>(`${base}/world.json`).catch(() => null);

/** monthly.json format 2 (pipeline/g06_export_global.py): run-length months, cell steps, sparse bands. */
interface MonthlyV2 {
  v: 2;
  cell_size_deg: number;
  cells: [number, number][];
  runs: [number, number][];
  c: number[];
  h: number[];
  m: number[];
  nb: number;
  lo: number[];
  hi: number[];
  ai: number[];
  av: number[];
}

/** Both file formats as the flat row table the analytics use. */
export function expandMonthly(raw: Monthly | MonthlyV2): Monthly {
  if (!('v' in raw) || raw.v !== 2) return raw as Monthly;
  const n = raw.h.length;
  const out: Monthly = { cell_size_deg: raw.cell_size_deg, cells: raw.cells, c: new Array(n), ym: new Array(n), h: raw.h, lo: new Array(n), hi: new Array(n), a: raw.h.slice(), m: raw.m };
  let row = 0;
  for (const [ym, count] of raw.runs) {
    let cell = 0;
    for (let k = 0; k < count; k++, row++) {
      cell = k === 0 ? raw.c[row] : cell + raw.c[row];
      out.c[row] = cell;
      out.ym[row] = ym;
    }
  }
  for (let i = 0; i < n; i++) {
    out.lo[i] = i < raw.nb ? raw.lo[i] : raw.h[i];
    out.hi[i] = i < raw.nb ? raw.hi[i] : raw.h[i];
  }
  let at = 0;
  raw.ai.forEach((d, k) => {
    at += d;
    out.a[at] = raw.av[k];
  });
  return out;
}

const regionCache = new Map<string, Promise<Region>>();

export function loadRegion(code: string): Promise<Region> {
  let p = regionCache.get(code);
  if (!p) {
    p = Promise.all([json<Meta>(`${base}/${code}/meta.json`), json<Monthly | MonthlyV2>(`${base}/${code}/monthly.json`)]).then(([meta, monthly]) => ({ meta, monthly: expandMonthly(monthly) }));
    // a failed request may be retried later
    p.catch(() => regionCache.delete(code));
    regionCache.set(code, p);
  }
  return p;
}

export const loadAdmin = (code: string): Promise<{ name: string; ring: [number, number][] }[]> =>
  json<{ name: string; ring: [number, number][] }[]>(`${base}/${code}/adm1.json`).catch(() => []);

/** Do two boxes overlap? East edges past 180 (countries across the antimeridian) are compared shifted too. */
export function bboxOverlap(a: [number, number, number, number], b: [number, number, number, number]): boolean {
  if (a[1] > b[3] || a[3] < b[1]) return false;
  return [-360, 0, 360].some((k) => a[0] + k <= b[2] && a[2] + k >= b[0]);
}

/**
 * Countries whose box overlaps an area, the one holding the area's centre (smallest box first) at the top.
 */
export function countriesFor(index: CountryInfo[], bbox: [number, number, number, number]): CountryInfo[] {
  const cx = (bbox[0] + bbox[2]) / 2;
  const cy = (bbox[1] + bbox[3]) / 2;
  const size = (c: CountryInfo) => (c.bbox[2] - c.bbox[0]) * (c.bbox[3] - c.bbox[1]);
  const holds = (c: CountryInfo) => bboxOverlap(c.bbox, [cx, cy, cx, cy]);
  // a country counts only if one of its 1 degree fire cells overlaps the area (its box can be far larger:
  // islands, overseas territories)
  const touches = (c: CountryInfo) =>
    !c.r1 ||
    c.r1.some((id) => {
      const lat = Math.floor(id / 360) - 90;
      const lon = (id % 360) - 180;
      return bboxOverlap([lon, lat, lon + 1, lat + 1], bbox);
    });
  const near = (c: CountryInfo) =>
    !c.r1 ||
    c.r1.some((id) => {
      const lat = Math.floor(id / 360) - 90;
      const lon = (id % 360) - 180;
      return cx >= lon && cx <= lon + 1 && cy >= lat && cy <= lat + 1;
    });
  return index
    .filter((c) => bboxOverlap(c.bbox, bbox) && touches(c))
    .sort((a, b) => Number(near(b)) - Number(near(a)) || Number(holds(b)) - Number(holds(a)) || size(a) - size(b));
}

/**
 * Several countries as one region: cells are merged by position (a border cell is in both
 * countries' files with the same values, so it is kept once). The first region gives the metadata.
 */
export function mergeRegions(parts: Region[]): Region {
  if (parts.length === 1) return parts[0];
  const first = parts[0];
  const cells: [number, number][] = [];
  const pos = new Map<string, number>();
  const out: Monthly = { cell_size_deg: first.monthly.cell_size_deg, primary: first.monthly.cells.length, cells, c: [], ym: [], h: [], lo: [], hi: [], a: [], m: [] };
  for (const { monthly } of parts) {
    const local: number[] = [];
    const fresh: boolean[] = [];
    monthly.cells.forEach(([lon, lat]) => {
      const key = `${lon},${lat}`;
      let i = pos.get(key);
      fresh.push(i === undefined);
      if (i === undefined) {
        i = cells.length;
        pos.set(key, i);
        cells.push([lon, lat]);
      }
      local.push(i);
    });
    for (let k = 0; k < monthly.c.length; k++) {
      if (!fresh[monthly.c[k]]) continue;
      out.c.push(local[monthly.c[k]]);
      out.ym.push(monthly.ym[k]);
      out.h.push(monthly.h[k]);
      out.lo.push(monthly.lo[k]);
      out.hi.push(monthly.hi[k]);
      out.a.push(monthly.a[k]);
      out.m.push(monthly.m[k]);
    }
  }
  // aggregate() and cellTotals() do not need any row order
  const all = parts.map((p) => p.meta.bbox);
  const bbox: [number, number, number, number] = [Math.min(...all.map((b) => b[0])), Math.min(...all.map((b) => b[1])), Math.max(...all.map((b) => b[2])), Math.max(...all.map((b) => b[3]))];
  return { meta: { ...first.meta, bbox }, monthly: out };
}

const KM_PER_DEG = 111.32;

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 6371.0088 * 2 * Math.asin(Math.sqrt(a));
}

export function pointInRing(lon: number, lat: number, ring: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function pointInAoi(lon: number, lat: number, aoi: Aoi): boolean {
  switch (aoi.kind) {
    case 'region':
      return true;
    case 'bbox':
      return lon >= aoi.bbox[0] && lon <= aoi.bbox[2] && lat >= aoi.bbox[1] && lat <= aoi.bbox[3];
    case 'circle':
      return haversineKm(aoi.lat, aoi.lon, lat, lon) <= aoi.km;
    case 'poly':
      return pointInRing(lon, lat, aoi.ring);
  }
}

export function aoiBbox(aoi: Aoi, regionBbox: [number, number, number, number]): [number, number, number, number] {
  switch (aoi.kind) {
    case 'region':
      return regionBbox;
    case 'bbox':
      return aoi.bbox;
    case 'circle': {
      const dLat = aoi.km / KM_PER_DEG;
      const dLon = aoi.km / (KM_PER_DEG * Math.max(Math.cos((aoi.lat * Math.PI) / 180), 0.05));
      return [aoi.lon - dLon, aoi.lat - dLat, aoi.lon + dLon, aoi.lat + dLat];
    }
    case 'poly': {
      const xs = aoi.ring.map((p) => p[0]);
      const ys = aoi.ring.map((p) => p[1]);
      return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    }
  }
}

/** Ring (closed) describing the AOI outline, for the map. */
export function aoiRing(aoi: Aoi, regionBbox: [number, number, number, number]): [number, number][] {
  if (aoi.kind === 'poly') return [...aoi.ring, aoi.ring[0]];
  if (aoi.kind === 'circle') {
    const ring: [number, number][] = [];
    const [w, s, e, n] = aoiBbox(aoi, regionBbox);
    for (let i = 0; i <= 64; i++) {
      const t = (i / 64) * 2 * Math.PI;
      ring.push([aoi.lon + ((e - w) / 2) * Math.cos(t), aoi.lat + ((n - s) / 2) * Math.sin(t)]);
    }
    return ring;
  }
  const [w, s, e, n] = aoiBbox(aoi, regionBbox);
  return [
    [w, s],
    [e, s],
    [e, n],
    [w, n],
    [w, s],
  ];
}

/**
 * Display cells that belong to the AOI: cells whose centre is inside it.
 * A small AOI that contains no cell centre gets the cells its bounding box touches.
 */
export function selectCells(monthly: Monthly, aoi: Aoi): number[] {
  const size = monthly.cell_size_deg;
  if (aoi.kind === 'region') return Array.from({ length: monthly.primary ?? monthly.cells.length }, (_, i) => i);
  const picked: number[] = [];
  monthly.cells.forEach(([lon, lat], i) => {
    if (pointInAoi(lon + size / 2, lat + size / 2, aoi)) picked.push(i);
  });
  if (picked.length) return picked;
  const [w, s, e, n] = aoiBbox(aoi, [0, 0, 0, 0]);
  monthly.cells.forEach(([lon, lat], i) => {
    if (lon < e && lon + size > w && lat < n && lat + size > s) picked.push(i);
  });
  return picked;
}

/**
 * Sum a series over the selected cells, per month.
 * The uncertainty band of the sum combines the per-cell bands in quadrature
 * (errors of different cells treated as independent - an approximation).
 */
export function aggregate(monthly: Monthly, cellIdx: number[], series: Series): Map<number, MonthValue> {
  const inSet = new Uint8Array(monthly.cells.length);
  cellIdx.forEach((i) => (inSet[i] = 1));
  const src = monthly[series];
  const acc = new Map<number, { v: number; dlo: number; dhi: number }>();
  for (let i = 0; i < monthly.c.length; i++) {
    if (!inSet[monthly.c[i]]) continue;
    const v = src[i];
    if (!v) continue;
    let a = acc.get(monthly.ym[i]);
    if (!a) acc.set(monthly.ym[i], (a = { v: 0, dlo: 0, dhi: 0 }));
    a.v += v;
    if (series === 'h') {
      a.dlo += (monthly.h[i] - monthly.lo[i]) ** 2;
      a.dhi += (monthly.hi[i] - monthly.h[i]) ** 2;
    }
  }
  const out = new Map<number, MonthValue>();
  acc.forEach((a, ym) => out.set(ym, { v: a.v, lo: Math.max(a.v - Math.sqrt(a.dlo), 0), hi: a.v + Math.sqrt(a.dhi) }));
  return out;
}

/** Per-cell totals between two months (inclusive), for the density layer. */
export function cellTotals(monthly: Monthly, series: Series, fromYm: number, toYm: number): Float64Array {
  const totals = new Float64Array(monthly.cells.length);
  const src = monthly[series];
  for (let i = 0; i < monthly.c.length; i++) {
    const ym = monthly.ym[i];
    if (ym >= fromYm && ym <= toYm) totals[monthly.c[i]] += src[i];
  }
  return totals;
}

export function aoiAreaKm2(aoi: Aoi, regionBbox: [number, number, number, number]): number {
  if (aoi.kind === 'circle') return Math.PI * aoi.km ** 2;
  const ring = aoiRing(aoi, regionBbox);
  const lat0 = ring.reduce((s, p) => s + p[1], 0) / ring.length;
  const kx = KM_PER_DEG * Math.cos((lat0 * Math.PI) / 180);
  let area = 0;
  for (let i = 0; i < ring.length - 1; i++)
    area += ring[i][0] * kx * ring[i + 1][1] * KM_PER_DEG - ring[i + 1][0] * kx * ring[i][1] * KM_PER_DEG;
  return Math.abs(area) / 2;
}

/** AOI <-> URL parameter. */
export function encodeAoi(aoi: Aoi): string {
  const f = (v: number) => String(+v.toFixed(4));
  switch (aoi.kind) {
    case 'region':
      return 'region';
    case 'bbox':
      return `bbox:${aoi.bbox.map(f).join(',')}`;
    case 'circle':
      return `circle:${f(aoi.lat)},${f(aoi.lon)},${f(aoi.km)}`;
    case 'poly':
      return `poly:${aoi.ring.map((p) => `${f(p[0])} ${f(p[1])}`).join(';')}`;
  }
}

export function decodeAoi(text: string | null): Aoi | null {
  if (!text || text === 'region') return text ? { kind: 'region' } : null;
  const [kind, body = ''] = text.split(':');
  const nums = body.split(/[,; ]+/).map(Number);
  if (nums.some((n) => !Number.isFinite(n))) return null;
  if (kind === 'bbox') return parseBbox(body);
  if (kind === 'circle' && nums.length === 3 && nums[2] > 0) return { kind: 'circle', lat: nums[0], lon: nums[1], km: nums[2] };
  if (kind === 'poly' && nums.length >= 6 && nums.length % 2 === 0) {
    const ring: [number, number][] = [];
    for (let i = 0; i < nums.length; i += 2) ring.push([nums[i], nums[i + 1]]);
    return { kind: 'poly', ring };
  }
  return null;
}

export function parseBbox(text: string): Aoi | null {
  const n = text.split(/[,\s]+/).filter(Boolean).map(Number);
  if (n.length !== 4 || n.some((v) => !Number.isFinite(v))) return null;
  const [w, s, e, nn] = n;
  if (w >= e || s >= nn || w < -180 || e > 180 || s < -90 || nn > 90) return null;
  return { kind: 'bbox', bbox: [w, s, e, nn] };
}
