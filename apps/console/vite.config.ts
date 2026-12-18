import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
const proxy = Object.fromEntries(
  ['/api', '/health'].map((url) => [url, { target: 'http://127.0.0.1:3000', changeOrigin: false }]),
);
const local = {
  host: '127.0.0.1',
  port: 5196,
  strictPort: true,
  proxy,
  headers: {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  },
};
export default defineConfig({ plugins: [vue()], server: local, preview: local });
