import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: process.env.VITEST
    ? {
        alias: {
          'cloudflare:workers': path.resolve(__dirname, 'test/helpers/cloudflare-workers-shim.ts'),
        },
      }
    : undefined,
  build: {
    outDir: 'dist/client',
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react') || id.includes('node_modules/react-dom')) {
            return 'vendor-react';
          }
          if (id.includes('node_modules/lucide-react')) {
            return 'vendor-icons';
          }
          if (id.includes('node_modules/qrcode')) {
            return 'vendor-qr';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
        ws: true,
      },
      '/userapi': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
      '/img': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
      '/qr.png': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
      '/openapi.json': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
    },
  },
});
