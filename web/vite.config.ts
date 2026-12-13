import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// `vite preview` sends the production Content-Security-Policy from customHttp.yml, so local tests
// catch anything the live site would block (e.g. a library that evaluates strings as code).
const csp = /key: Content-Security-Policy\s+value: "([^"]+)"/.exec(readFileSync(new URL('../customHttp.yml', import.meta.url), 'utf8'))?.[1];

// In development /api/* is served by the local API runner (python api/dev_server.py).
// In production Amplify rewrites /api/* to the Lambda Function URLs.
export default defineConfig({
  server: { proxy: { '/api': 'http://127.0.0.1:8787' } },
  preview: { headers: csp ? { 'Content-Security-Policy': csp } : {} },
  build: { target: 'es2020', chunkSizeWarningLimit: 1200 },
  test: { environment: 'node', include: ['tests/**/*.test.ts'] },
});
