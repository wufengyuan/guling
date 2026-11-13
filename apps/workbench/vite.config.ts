import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Same origin as /api in production (edge). In development, /api goes to the local compose edge.
export default defineConfig({
  base: '/',
  plugins: [react()],
  server: { proxy: { '/api': { target: 'http://127.0.0.1:18080', changeOrigin: false } } },
  // One vendor bundle (antd + Ant Design X) on an intranet, served with long-term caching (hashed names).
  build: { outDir: 'dist', sourcemap: false, chunkSizeWarningLimit: 1200 },
});
