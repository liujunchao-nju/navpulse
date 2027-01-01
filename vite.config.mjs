import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import fs from 'node:fs';

const buildId = process.env.NAVPULSE_BUILD_ID || createHash('sha256').update(String(Date.now())).digest('hex').slice(0, 16);

export default defineConfig({
  root: resolve(process.cwd(), 'app'),
  publicDir: resolve(process.cwd(), 'public'),
  base: './',
  plugins: [
    vue(),
    {
      name: 'navpulse-sw-build-id',
      closeBundle() {
        const swPath = resolve(process.cwd(), 'dist_site', 'sw.js');
        if (fs.existsSync(swPath)) {
          const txt = fs.readFileSync(swPath, 'utf8').replaceAll('__APP_BUILD_ID__', buildId);
          fs.writeFileSync(swPath, txt, 'utf8');
        }
        const verPath = resolve(process.cwd(), 'dist_site', 'app-version.json');
        fs.writeFileSync(verPath, JSON.stringify({ app_build_id: buildId }), 'utf8');
      },
    },
  ],
  define: {
    __APP_BUILD_ID__: JSON.stringify(buildId),
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  resolve: {
    alias: {
      '@': resolve(process.cwd(), 'src'),
      vue: 'vue/dist/vue.esm-bundler.js',
    },
  },
  build: {
    outDir: resolve(process.cwd(), 'dist_site'),
    emptyOutDir: true,
    assetsDir: 'assets',
    sourcemap: false,
    target: 'es2020',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/echarts') || id.includes('node_modules/zrender')) return 'echarts';
          if (id.includes('node_modules/vue')) return 'vue-vendor';
        },
      },
    },
  },
});
