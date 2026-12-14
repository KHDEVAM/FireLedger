import * as maplibregl from 'maplibre-gl';
import {
  type ExpressionSpecification,
  type GeoJSONSource,
  type LayerSpecification,
  type Map as MlMap,
  type MapLayerMouseEvent,
  type MapMouseEvent,
} from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { ageColors, tok } from '../colors';
import type { Hotspot } from '../types';

/**
 * MapLibre 6 runs its tile worker from a separate module file. scripts/copy-sources.mjs copies it to
 * public/vendor as .js (always served as JavaScript, which nosniff requires); the version in the URL
 * makes browsers fetch the new file after an upgrade.
 */
maplibregl.setWorkerUrl(new URL(`${import.meta.env.BASE_URL}vendor/maplibre-gl-worker.js?v=${maplibregl.getVersion()}`, location.href).href);

/** OpenStreetMap-based vector basemaps (OpenFreeMap) - see SOURCES.md. Liberty has the most detail (land use, POIs, buildings). */
const BASEMAP = { light: 'https://tiles.openfreemap.org/styles/liberty', dark: 'https://tiles.openfreemap.org/styles/dark' };
/**
 * Cloud-free satellite mosaic: EOX Sentinel-2 cloudless 2024, 10 m (see SOURCES.md). Native detail ends
 * at zoom 14; above that the tiles are stretched and the vector streets and buildings carry the detail.
 */
const S2_CLOUDLESS = 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/g/{z}/{y}/{x}.jpg';
const S2_ATTRIBUTION =
  '<a href="https://s2maps.eu" target="_blank" rel="noopener">Sentinel-2 cloudless 2024</a> by EOX IT Services GmbH (contains modified Copernicus Sentinel data 2024)';
export type Basemap = 'satellite' | 'map';
/** Flat fire cells: strong on the globe, faint once a single ~25 km cell fills the screen. */
const DENSITY_2D: ExpressionSpecification = ['interpolate', ['linear'], ['zoom'], 2.5, 0, 3.5, 0.8, 8, 0.45, 10, 0.25, 12, 0.1, 14, 0.05];
/** The 1 degree world overview shows from space and hands over to the 0.25 degree cells of the area. */
const WORLD_OPACITY: ExpressionSpecification = ['interpolate', ['linear'], ['zoom'], 2.5, 0.85, 3.5, 0];
/** NASA GIBS true-color imagery (VIIRS NOAA-20 corrected reflectance) - see SOURCES.md */
const gibsTiles = (date: string) =>
  `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_NOAA20_CorrectedReflectance_TrueColor/default/${date}/GoogleMapsCompatible_Level9/{z}/{y}/{x}.jpg`;
const dayIso = (daysBack: number) => new Date(Date.now() - daysBack * 864e5).toISOString().slice(0, 10);

/**
 * Without this plugin MapLibre draws Arabic letter by letter, unjoined and left to right.
 * Loaded once, lazily: only when a label in a right-to-left script is on screen.
 */
// @mapbox/mapbox-gl-rtl-text (BSD-2-Clause, see SOURCES.md), copied to public/vendor by scripts/copy-sources.mjs
const rtlPluginUrl = new URL(`${import.meta.env.BASE_URL}vendor/mapbox-gl-rtl-text.mjs`, location.href).href;
if (maplibregl.getRTLTextPluginStatus() === 'unavailable') {
  void Promise.resolve(maplibregl.setRTLTextPlugin(rtlPluginUrl, true)).catch(() => undefined);
}

/**
 * Share of near-black pixels in the zoom-4 GIBS tile around a point. A day's mosaic is
 * filled in pass by pass, so the most recent day is often still black where no
 * processed overpass exists yet.
 */
async function blackShare(date: string, lon: number, lat: number): Promise<number> {
  const z = 4;
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const r = (lat * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n);
  const url = gibsTiles(date).replace('{z}', String(z)).replace('{y}', String(y)).replace('{x}', String(x));
  const res = await fetch(url);
  if (!res.ok) return 1;
  const img = await createImageBitmap(await res.blob());
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const g = c.getContext('2d', { willReadFrequently: true })!;
  g.drawImage(img, 0, 0, 64, 64);
  const px = g.getImageData(0, 0, 64, 64).data;
  let dark = 0;
  for (let i = 0; i < px.length; i += 4) if (Math.max(px[i], px[i + 1], px[i + 2]) < 12) dark++;
  return dark / (px.length / 4);
}

type Ring = [number, number][];
type DrawMode = 'rect' | 'poly';
export type MapView = '3d' | '2d';
export type LabelLang = 'en' | 'fr' | 'ar';
type Layer = 'density' | 'nrt' | 'gibs' | 'wind';
type DataId = 'world' | 'density' | 'aoi' | 'wind' | 'nrt' | 'sketch';

const empty = (): GeoJSON.FeatureCollection => ({ type: 'FeatureCollection', features: [] });

export function ageClass(ageH: number): number {
  return ageH < 6 ? 0 : ageH < 24 ? 1 : ageH < 48 ? 2 : 3;
}

/**
 * Place and road names in the reader's language. In Morocco the OSM `name` tag mixes Latin,
 * Tifinagh and Arabic, so it is only the last fallback. English and French labels get the
 * Arabic name on a second line where OSM has one (as on Moroccan road signs); Arabic labels
 * show the Arabic name alone.
 */
export function labelExpression(lang: LabelLang, multiline: boolean): ExpressionSpecification {
  const get = (k: string): ExpressionSpecification => ['get', k];
  const latin: ExpressionSpecification[] =
    lang === 'fr'
      ? [get('name:fr'), get('name:latin'), get('name_en'), get('name:en')]
      : [get('name:en'), get('name_en'), get('name:latin')];
  if (lang === 'ar') return ['coalesce', get('name:ar'), ...latin, get('name')] as ExpressionSpecification;
  const primary = ['coalesce', ...latin, get('name')] as ExpressionSpecification;
  if (!multiline) return primary;
  return ['case', ['all', ['has', 'name:ar'], ['!=', get('name:ar'), primary]], ['concat', primary, '\n', get('name:ar')], primary];
}

export interface MapOptions {
  dark: boolean;
  lang: LabelLang;
  view: MapView;
  /** fly in from space on first load */
  intro: boolean;
  base: Basemap;
  /** map edges covered by the floating panels, so areas are framed in the part of the map you can see */
  padding: () => maplibregl.PaddingOptions;
  /** text for the hover tip over a density cell */
  cellText: (value: number) => string;
  /** lines for the popup of a live hotspot */
  hotspotText: (h: { frp: number; sat: string; time: string; ageH: number }) => string[];
}

export class FireMap {
  readonly map: MlMap;
  readonly ready: Promise<void>;
  private draw: { mode: DrawMode; pts: Ring; done: (ring: Ring) => void; cancel: () => void } | null = null;
  /** date of the GIBS mosaic in use, and the view it was chosen for */
  private imagery: { date: string; key: string } | null = null;
  /** everything the overlays show, so a basemap change (theme) can rebuild them */
  private data: Record<DataId, GeoJSON.GeoJSON> = { world: empty(), density: empty(), aoi: empty(), wind: empty(), nrt: empty(), sketch: empty() };
  private visible: Record<Layer, boolean> = { density: true, nrt: true, gibs: false, wind: true };
  private gibsDate = dayIso(2);
  private opts: MapOptions;
  private dark: boolean;
  private lang: LabelLang;
  private view: MapView;
  private base: Basemap;
  private hoverTip: maplibregl.Popup;

  constructor(el: HTMLElement, bbox: [number, number, number, number], opts: MapOptions) {
    this.opts = opts;
    this.dark = opts.dark;
    this.lang = opts.lang;
    this.view = opts.view;
    this.base = opts.base;
    const intro = opts.intro && this.view === '3d';
    this.map = new maplibregl.Map({
      container: el,
      style: this.styleUrl(),
      ...(intro ? { center: [(bbox[0] + bbox[2]) / 2 - 40, 18], zoom: 1.2 } : { bounds: bbox, fitBoundsOptions: { padding: opts.padding() } }),
      pitch: !intro && this.view === '3d' ? 40 : 0,
      maxPitch: 70,
      attributionControl: { compact: true },
      // needed to copy the map into the PDF briefing
      canvasContextAttributes: { preserveDrawingBuffer: true },
    } as maplibregl.MapOptions);
    this.map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
    this.map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }));
    this.hoverTip = new maplibregl.Popup({ closeButton: false, closeOnClick: false, className: 'fl-popup', offset: 8 });
    this.map.on('style.load', () => this.decorate());
    this.ready = new Promise((resolve) =>
      this.map.once('load', () => {
        this.bindEvents();
        // the imagery credit is long: start it folded on small screens (the (i) button opens it)
        el.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show');
        resolve();
        if (intro) this.flyIn(bbox);
      }),
    );
  }

  /* ---------- basemap decoration: projection, sky, labels, overlays ---------- */

  /** Runs on every style load (first load and theme changes). */
  private decorate(): void {
    const m = this.map;
    m.setProjection({ type: this.view === '3d' ? 'globe' : 'mercator' });
    m.setSky({
      'sky-color': tok('--map-sky'),
      'horizon-color': tok('--map-horizon'),
      'fog-color': tok('--map-horizon'),
      'sky-horizon-blend': 0.6,
      'horizon-fog-blend': 0.6,
      'fog-ground-blend': 0.3,
      'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 1, 5, 1, 8, 0],
    });
    this.applyLabels();

    // fire data sits under the labels, so names stay readable; 3D columns, live points and outlines above
    const firstSymbol = m.getStyle().layers.find((l) => l.type === 'symbol')?.id;
    if (this.base === 'satellite') this.addSatellite();
    m.addSource('gibs', { type: 'raster', tiles: [gibsTiles(this.gibsDate)], tileSize: 256, maxzoom: 9, attribution: 'Imagery: NASA GIBS / EOSDIS' });
    for (const id of Object.keys(this.data) as DataId[]) m.addSource(id, { type: 'geojson', data: this.data[id] });
    const layers: [LayerSpecification, boolean][] = [
      [{ id: 'gibs', type: 'raster', source: 'gibs' }, true],
      [{ id: 'world', type: 'fill', source: 'world', maxzoom: 4, paint: { 'fill-color': ['get', 'color'], 'fill-opacity': WORLD_OPACITY } }, true],
      [
        {
          id: 'world-3d',
          type: 'fill-extrusion',
          source: 'world',
          maxzoom: 4,
          paint: { 'fill-extrusion-color': ['get', 'color'], 'fill-extrusion-height': ['get', 'h'], 'fill-extrusion-opacity': WORLD_OPACITY, 'fill-extrusion-vertical-gradient': true },
        },
        false,
      ],
      [
        {
          id: 'density',
          type: 'fill',
          source: 'density',
          paint: { 'fill-color': ['get', 'color'], 'fill-opacity': DENSITY_2D },
        },
        true,
      ],
      [
        {
          id: 'density-3d',
          type: 'fill-extrusion',
          source: 'density',
          paint: {
            'fill-extrusion-color': ['get', 'color'],
            // columns shrink as you zoom in, so they never hide a small area of interest
            'fill-extrusion-height': [
              'interpolate',
              ['linear'],
              ['zoom'],
              3,
              ['*', ['get', 'h'], 2],
              5,
              ['get', 'h'],
              7,
              ['*', ['get', 'h'], 0.25],
              9,
              ['*', ['get', 'h'], 0.05],
              12,
              ['*', ['get', 'h'], 0.008],
            ],
            'fill-extrusion-base': 0,
            // see-through when zoomed in, so town names under the columns stay readable
            // a 0.25 degree column is ~25 km wide: zoomed into a town it fades, so the ground shows through
            'fill-extrusion-opacity': ['interpolate', ['linear'], ['zoom'], 2.5, 0, 3.5, 0.9, 5, 0.9, 7, 0.6, 9, 0.3, 11, 0.1, 13, 0.04],
            'fill-extrusion-vertical-gradient': true,
          },
        },
        false,
      ],
      [{ id: 'aoi-glow', type: 'line', source: 'aoi', paint: { 'line-color': tok('--fl-signal-blue'), 'line-width': 8, 'line-opacity': 0.25, 'line-blur': 4 } }, false],
      [{ id: 'aoi', type: 'line', source: 'aoi', paint: { 'line-color': tok(this.base === 'satellite' ? '--map-aoi-sat' : '--map-aoi'), 'line-width': 2.5 } }, false],
      [{ id: 'wind', type: 'line', source: 'wind', paint: { 'line-color': tok('--map-wind'), 'line-width': 3, 'line-dasharray': [1.5, 1] } }, false],
      [
        {
          id: 'nrt-halo',
          type: 'circle',
          source: 'nrt',
          paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 7, 10, 16], 'circle-color': ['get', 'color'], 'circle-opacity': 0.22, 'circle-blur': 0.6 },
        },
        false,
      ],
      [
        {
          id: 'nrt',
          type: 'circle',
          source: 'nrt',
          paint: {
            'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 3.5, 10, 7],
            'circle-color': ['get', 'color'],
            'circle-stroke-color': tok('--fl-paper'),
            'circle-stroke-width': 1.5,
            'circle-pitch-alignment': 'map',
          },
        },
        false,
      ],
      [{ id: 'sketch', type: 'line', source: 'sketch', paint: { 'line-color': tok('--fl-signal-blue'), 'line-width': 2, 'line-dasharray': [2, 1] } }, false],
      [{ id: 'sketch-pts', type: 'circle', source: 'sketch', paint: { 'circle-radius': 4, 'circle-color': tok('--fl-signal-blue') } }, false],
    ];
    for (const [layer, below] of layers) m.addLayer(layer, below ? firstSymbol : undefined);
    this.applyVisibility();
  }

  /**
   * Cloud-free imagery under the roads, borders and labels of the vector style. Fills (land use,
   * water, buildings) are hidden; labels turn white with a dark halo so they read on imagery.
   */
  private addSatellite(): void {
    const m = this.map;
    const layers = m.getStyle().layers;
    const anchor = layers.find((l) => l.type === 'line' && /road|highway|tunnel|bridge|boundary|admin|rail|transport/.test(l.id))?.id ?? layers.find((l) => l.type === 'symbol')?.id;
    m.addSource('s2', { type: 'raster', tiles: [S2_CLOUDLESS], tileSize: 256, maxzoom: 14, attribution: S2_ATTRIBUTION });
    m.addLayer({ id: 's2', type: 'raster', source: 's2', paint: { 'raster-fade-duration': 150 } }, anchor);
    for (const l of layers) {
      if (l.type === 'fill' || l.type === 'fill-extrusion' || (l.type === 'raster' && l.id !== 's2') || l.type === 'hillshade') {
        m.setLayoutProperty(l.id, 'visibility', 'none');
      } else if (l.type === 'symbol' && m.getLayoutProperty(l.id, 'text-field')) {
        m.setPaintProperty(l.id, 'text-color', '#ffffff');
        m.setPaintProperty(l.id, 'text-halo-color', 'rgba(0, 10, 34, 0.85)');
        m.setPaintProperty(l.id, 'text-halo-width', 1.6);
      }
    }
  }

  private styleUrl(): string {
    // satellite: the detailed vector style supplies roads, borders and names over the imagery
    return this.base === 'satellite' ? BASEMAP.light : BASEMAP[this.dark ? 'dark' : 'light'];
  }

  /** Re-label every named symbol layer of the basemap in the current language. */
  private applyLabels(): void {
    const m = this.map;
    for (const layer of m.getStyle().layers) {
      if (layer.type !== 'symbol') continue;
      const field = m.getLayoutProperty(layer.id, 'text-field');
      if (!field || !/"name/.test(JSON.stringify(field))) continue;
      const multiline = m.getLayoutProperty(layer.id, 'symbol-placement') !== 'line';
      m.setLayoutProperty(layer.id, 'text-field', labelExpression(this.lang, multiline));
    }
  }

  private applyVisibility(): void {
    const m = this.map;
    const set = (id: string, on: boolean) => m.getLayer(id) && m.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
    const is3d = this.view === '3d';
    set('gibs', this.visible.gibs);
    set('density', this.visible.density);
    set('world', this.visible.density && !is3d);
    set('world-3d', this.visible.density && is3d);
    set('density-3d', this.visible.density && is3d);
    set('nrt', this.visible.nrt);
    set('nrt-halo', this.visible.nrt);
    set('wind', this.visible.wind && this.visible.nrt);
    // flat footprints under the columns, fainter in 3D
    if (m.getLayer('density')) m.setPaintProperty('density', 'fill-opacity', is3d ? ['interpolate', ['linear'], ['zoom'], 2.5, 0, 3.5, 0.35, 5, 0.35, 8, 0.12, 11, 0.04] : DENSITY_2D);
  }

  private bindEvents(): void {
    const m = this.map;
    m.on('click', (e) => this.onClick(e));
    m.on('mousemove', (e) => this.onMove(e));
    m.on('dblclick', (e) => {
      if (this.draw?.mode === 'poly') {
        e.preventDefault();
        this.finishDraw();
      }
    });
    m.getContainer().addEventListener('keydown', (ev) => {
      if (!this.draw) return;
      if (ev.key === 'Escape') this.cancelDraw();
      if (ev.key === 'Enter' && this.draw.mode === 'poly') this.finishDraw();
    });

    // hover tip over a density cell (2D fill or 3D column)
    const onCell = (e: MapLayerMouseEvent) => {
      if (this.draw) return;
      const v = e.features?.[0]?.properties?.v as number | undefined;
      if (v === undefined) return;
      m.getCanvas().style.cursor = 'pointer';
      this.hoverTip.setLngLat(e.lngLat).setText(this.opts.cellText(v)).addTo(m);
    };
    const offCell = () => {
      if (!this.draw) m.getCanvas().style.cursor = '';
      this.hoverTip.remove();
    };
    for (const id of ['density', 'density-3d', 'world', 'world-3d']) {
      m.on('mousemove', id, onCell);
      m.on('mouseleave', id, offCell);
    }

    // click a live hotspot for its details
    m.on('click', 'nrt', (e) => {
      if (this.draw) return;
      const p = e.features?.[0]?.properties as { frp: number; sat: string; time: string; ageH: number } | undefined;
      if (!p) return;
      const box = document.createElement('div');
      this.opts.hotspotText(p).forEach((line, i) => {
        const el = document.createElement(i === 0 ? 'strong' : 'div');
        el.textContent = line;
        box.appendChild(el);
      });
      new maplibregl.Popup({ className: 'fl-popup', offset: 10 }).setLngLat(e.lngLat).setDOMContent(box).addTo(m);
    });
    m.on('mouseenter', 'nrt', () => !this.draw && (m.getCanvas().style.cursor = 'pointer'));
    m.on('mouseleave', 'nrt', () => !this.draw && (m.getCanvas().style.cursor = ''));
  }

  /** From space to the region: the opening shot of the 3D globe. */
  private flyIn(bbox: [number, number, number, number]): void {
    const cam = this.map.cameraForBounds(bbox, { padding: this.opts.padding() });
    if (!cam) return;
    // a short pause on the whole globe, then the flight
    setTimeout(() => this.map.flyTo({ ...cam, pitch: 42, bearing: -8, duration: 3800, curve: 1.6, essential: false }), 500);
  }

  /* ---------- public API ---------- */

  private setData(id: DataId, data: GeoJSON.GeoJSON): void {
    this.data[id] = data;
    (this.map.getSource(id) as GeoJSONSource | undefined)?.setData(data);
  }

  /**
   * Fire density per grid cell. `scaleMax` sets the column height scale (the time-lapse keeps one
   * scale for every month so frames are comparable).
   */
  setDensity(cells: [number, number][], size: number, totals: ArrayLike<number>, color: (v: number) => string, scaleMax: number): void {
    const features: GeoJSON.Feature[] = [];
    const top = Math.max(scaleMax, 1);
    cells.forEach(([lon, lat], i) => {
      const v = totals[i];
      if (!(v > 0)) return;
      features.push({
        type: 'Feature',
        // height in metres: square root, so a few extreme cells don't flatten the rest
        properties: { v, color: color(v), h: Math.round(2000 + 60000 * Math.sqrt(Math.min(v / top, 1))) },
        geometry: { type: 'Polygon', coordinates: [[[lon, lat], [lon + size, lat], [lon + size, lat + size], [lon, lat + size], [lon, lat]]] },
      });
    });
    this.setData('density', { type: 'FeatureCollection', features });
  }

  /** World overview: 1 degree cells, tall columns so they read from space. */
  setWorld(cells: [number, number][], size: number, totals: ArrayLike<number>, color: (v: number) => string, scaleMax: number): void {
    const top = Math.max(scaleMax, 1);
    const features: GeoJSON.Feature[] = [];
    cells.forEach(([lon, lat], i) => {
      const v = totals[i];
      if (!(v > 0)) return;
      features.push({
        type: 'Feature',
        properties: { v, color: color(v), h: Math.round(20000 + 700000 * Math.sqrt(Math.min(v / top, 1))) },
        geometry: { type: 'Polygon', coordinates: [[[lon, lat], [lon + size, lat], [lon + size, lat + size], [lon, lat + size], [lon, lat]]] },
      });
    });
    this.setData('world', { type: 'FeatureCollection', features });
  }

  setAoi(ring: Ring | null): void {
    this.setData('aoi', ring ? { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: ring } } : empty());
  }

  setNrt(hotspots: Hotspot[]): void {
    const colors = ageColors();
    // oldest first so the most recent detections are drawn on top
    const sorted = [...hotspots].sort((a, b) => b.ageH - a.ageH);
    this.setData('nrt', {
      type: 'FeatureCollection',
      features: sorted.map((h) => ({
        type: 'Feature',
        properties: { color: colors[ageClass(h.ageH)], frp: h.frp, sat: h.sat, time: h.time, ageH: h.ageH },
        geometry: { type: 'Point', coordinates: [h.lon, h.lat] },
      })),
    });
  }

  /** Indicative downwind vector from a point. */
  setWind(line: Ring | null): void {
    this.setData('wind', line ? { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: line } } : empty());
  }

  setVisible(layer: Layer, on: boolean): void {
    this.visible[layer] = on;
    // a box ticked before the basemap has loaded applies once the layers exist
    void this.ready.then(() => this.applyVisibility());
  }

  getView(): MapView {
    return this.view;
  }

  /** 3D globe with fire columns, or a flat 2D map. */
  setView(view: MapView): void {
    this.view = view;
    void this.ready.then(() => {
      this.map.setProjection({ type: view === '3d' ? 'globe' : 'mercator' });
      this.applyVisibility();
      this.map.easeTo({ pitch: view === '3d' ? 42 : 0, bearing: view === '3d' ? -8 : 0, duration: 900 });
    });
  }

  /** Labels in the page language. */
  setLanguage(lang: LabelLang): void {
    this.lang = lang;
    void this.ready.then(() => this.applyLabels());
  }

  /** Light or dark basemap; overlays are rebuilt by decorate() when the new style loads. */
  setTheme(dark: boolean): void {
    if (dark === this.dark) return;
    this.dark = dark;
    // the satellite view looks the same in both themes
    if (this.base === 'map') void this.ready.then(() => this.map.setStyle(this.styleUrl(), { diff: false }));
  }

  getBase(): Basemap {
    return this.base;
  }

  /** Cloud-free satellite imagery or the vector map; overlays are rebuilt by decorate(). */
  setBase(base: Basemap): void {
    if (base === this.base) return;
    this.base = base;
    void this.ready.then(() => this.map.setStyle(this.styleUrl(), { diff: false }));
  }

  /**
   * Point the imagery layer at the most recent day whose mosaic is (mostly) filled over
   * the current view, and return that date. Falls back to two days ago if NASA is unreachable.
   */
  async chooseImageryDate(): Promise<string> {
    await this.ready;
    const c = this.map.getCenter();
    const key = `${Math.round(c.lng / 10)},${Math.round(c.lat / 10)}`;
    if (this.imagery?.key === key) return this.imagery.date;
    let date = dayIso(2);
    for (let back = 1; back <= 5; back++) {
      try {
        if ((await blackShare(dayIso(back), c.lng, c.lat)) < 0.1) {
          date = dayIso(back);
          break;
        }
      } catch {
        break;
      }
    }
    if (this.gibsDate !== date) (this.map.getSource('gibs') as maplibregl.RasterTileSource | undefined)?.setTiles([gibsTiles(date)]);
    this.gibsDate = date;
    this.imagery = { date, key };
    return date;
  }

  fit(bbox: [number, number, number, number]): void {
    this.map.fitBounds(bbox, { padding: this.opts.padding(), maxZoom: 12, duration: 700, pitch: this.view === '3d' ? 42 : 0 });
  }

  snapshot(): string {
    return this.map.getCanvas().toDataURL('image/png');
  }

  /* ---------- drawing: click to add corners / vertices ---------- */

  startDraw(mode: DrawMode, done: (ring: Ring) => void, cancel: () => void): void {
    this.cancelDraw();
    this.draw = { mode, pts: [], done, cancel };
    this.hoverTip.remove();
    // drawing is done looking straight down, so corners land where they are clicked
    if (this.map.getPitch() || this.map.getBearing()) this.map.jumpTo({ pitch: 0, bearing: 0 });
    this.map.doubleClickZoom.disable();
    this.map.getCanvas().style.cursor = 'crosshair';
    // keyboard focus for Enter / Escape, without scrolling the page under the pointer
    this.map.getCanvas().focus({ preventScroll: true });
  }

  cancelDraw(): void {
    if (!this.draw) return;
    const { cancel } = this.draw;
    this.endDraw();
    cancel();
  }

  private endDraw(): void {
    this.draw = null;
    this.setData('sketch', empty());
    this.map.getCanvas().style.cursor = '';
    setTimeout(() => this.map.doubleClickZoom.enable(), 300);
  }

  private finishDraw(): void {
    if (!this.draw) return;
    const { pts, done, mode } = this.draw;
    if (mode === 'poly' && pts.length < 3) return;
    this.endDraw();
    done(pts);
  }

  private onClick(e: MapMouseEvent): void {
    if (!this.draw) return;
    const p: [number, number] = [e.lngLat.lng, e.lngLat.lat];
    const d = this.draw;
    if (d.mode === 'rect') {
      if (!d.pts.length) {
        d.pts.push(p);
        this.sketch([p]);
      } else {
        const [a] = d.pts;
        const done = d.done;
        this.endDraw();
        done(rect(a, p));
      }
      return;
    }
    // polygon: clicking near the first vertex closes it
    if (d.pts.length >= 3) {
      const first = this.map.project(d.pts[0] as [number, number]);
      if (Math.hypot(first.x - e.point.x, first.y - e.point.y) < 12) return this.finishDraw();
    }
    const last = d.pts[d.pts.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) d.pts.push(p);
    this.sketch(d.pts);
  }

  private onMove(e: MapMouseEvent): void {
    if (!this.draw || !this.draw.pts.length) return;
    const p: [number, number] = [e.lngLat.lng, e.lngLat.lat];
    if (this.draw.mode === 'rect') this.sketch([...rect(this.draw.pts[0], p), this.draw.pts[0]]);
    else this.sketch([...this.draw.pts, p]);
  }

  private sketch(pts: Ring): void {
    const features: GeoJSON.Feature[] = pts.map((c) => ({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: c } }));
    if (pts.length > 1) features.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: pts } });
    this.setData('sketch', { type: 'FeatureCollection', features });
  }
}

function rect(a: [number, number], b: [number, number]): Ring {
  const w = Math.min(a[0], b[0]);
  const e = Math.max(a[0], b[0]);
  const s = Math.min(a[1], b[1]);
  const n = Math.max(a[1], b[1]);
  return [
    [w, s],
    [e, s],
    [e, n],
    [w, n],
  ];
}
