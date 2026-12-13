// Publishes files the site serves as-is: the source registry (linked from the Methods page), the
// MapLibre tile worker (as .js, always served as JavaScript) and the right-to-left text plugin that
// shapes Arabic labels. All self-hosted, so the CSP needs no third-party script host.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
copyFileSync(resolve(here, '../../SOURCES.md'), resolve(here, '../public/SOURCES.md'));
mkdirSync(resolve(here, '../public/vendor'), { recursive: true });
// .mjs on purpose: MapLibre 6 workers import() .mjs plugins, but eval() anything else, which the CSP blocks
copyFileSync(
  resolve(here, '../node_modules/@mapbox/mapbox-gl-rtl-text/dist/mapbox-gl-rtl-text.js'),
  resolve(here, '../public/vendor/mapbox-gl-rtl-text.mjs'),
);
copyFileSync(
  resolve(here, '../node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs'),
  resolve(here, '../public/vendor/maplibre-gl-worker.js'),
);
