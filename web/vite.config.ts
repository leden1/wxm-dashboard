import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: '../worker/dist',
    emptyOutDir: true,
    // ECharts is lazy-loaded into its own chunk; this is expected, not a warning.
    chunkSizeWarningLimit: 650,
  },
  server: {
    proxy: {
      '/api': 'http://localhost:8787',
    },
  },
});
