import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
export default defineConfig({
  plugins: [vue()],
  publicDir: false,
  base: './',
  build: {
    outDir: 'sample-dist',
    assetsInlineLimit: (file, content) =>
      file.endsWith('weiban-admin.png') || content.length < 50000,
    cssCodeSplit: false,
    rolldownOptions: { input: './sample.html', output: { codeSplitting: false } },
  },
});
