import { defineConfig, type Plugin } from 'vite';

/**
 * Build: static assets into dist/, served by the Worker's assets binding (SPA fallback).
 *
 * Dev:
 *   npm run dev       proxies /api to API_TARGET (default http://127.0.0.1:8787, wrangler dev)
 *   npm run dev:mock  serves /api from the mock server built from the contracts route spec and
 *                     fixture scenarios (mock/). MOCK_ROLE=viewer shows the viewer experience.
 */
function mockApi(): Plugin {
  return {
    name: 'routemon-mock-api',
    async configureServer(server) {
      // Loaded through Vite so the TypeScript contracts package resolves as in tests.
      const mod = (await server.ssrLoadModule('/mock/middleware.ts')) as typeof import('./mock/middleware');
      server.middlewares.use(mod.createMockMiddleware({ role: process.env.MOCK_ROLE === 'viewer' ? 'viewer' : 'admin' }));
    },
  };
}

export default defineConfig(({ mode }) => ({
  oxc: { jsx: { runtime: 'automatic', importSource: 'preact' } },
  plugins: mode === 'mock' ? [mockApi()] : [],
  server: mode === 'mock' ? {} : { proxy: { '/api': process.env.API_TARGET ?? 'http://127.0.0.1:8787' } },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // No source maps: dist/ is served as-is by the Worker's assets binding, so any .map written
    // here would be public. The ECharts chunk budget is in the README.
    sourcemap: false,
  },
}));
