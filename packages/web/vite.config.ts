import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 5173,
    allowedHosts: true,
    proxy: {
      '/v2': 'http://127.0.0.1:3002',
      '/v1': 'http://127.0.0.1:3002',
      '/health': 'http://127.0.0.1:3002',
      '/mcp': 'http://127.0.0.1:3002',
      '/sse': 'http://127.0.0.1:3002',
      '/messages': 'http://127.0.0.1:3002',
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
