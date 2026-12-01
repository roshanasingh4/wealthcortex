import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The API the dev server proxies to. Override with WC_API_URL when the server
// runs somewhere other than the default port.
const apiTarget = process.env.WC_API_URL || 'http://localhost:4000';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: apiTarget, changeOrigin: true },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.js'],
    css: false,
    restoreMocks: true,
  },
});
