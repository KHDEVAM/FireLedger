// Publishes files the site serves as-is: the source registry (linked from the Methods page) and
// the right-to-left text plugin MapLibre loads to shape Arabic labels (self-hosted, so the CSP
// needs no third-party script host). The package's "exports" hide its dist file from imports.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
copyFileSync(resolve(here, '../../SOURCES.md'), resolve(here, '../public/SOURCES.md'));
mkdirSync(resolve(here, '../public/vendor'), { recursive: true });
copyFileSync(
  resolve(here, '../node_modules/@mapbox/mapbox-gl-rtl-text/dist/mapbox-gl-rtl-text.js'),
  resolve(here, '../public/vendor/mapbox-gl-rtl-text.js'),
);
