// Spec 051: the plugin frame's client host (src/plugin-frame/frame.ts) as one classic IIFE script, with React 18.3.1 —
// the version DSH 0.2.2's web client gives plugin modules — aliased in, separate from the workbench's own React.
import { defineConfig } from 'vite';

export default defineConfig({
  resolve: {
    alias: [
      { find: /^react$/, replacement: 'react-18' },
      { find: /^react\/(.*)$/, replacement: 'react-18/$1' },
      { find: /^react-dom$/, replacement: 'react-dom-18' },
      { find: /^react-dom\/server$/, replacement: 'react-dom-18/server.browser' },
      { find: /^react-dom\/(.*)$/, replacement: 'react-dom-18/$1' },
    ],
  },
  publicDir: false,
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: {
    outDir: 'dist/plugin-frame',
    emptyOutDir: false,
    sourcemap: false,
    lib: { entry: 'src/plugin-frame/frame.ts', formats: ['iife'], name: 'GulingPluginFrame', fileName: () => 'frame.js' },
  },
});
