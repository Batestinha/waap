import { resolve } from "node:path";
import { uiNotices } from "./vendor/topomare-ui/src/asset-notices";
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { appearanceProfilesBootScript } from './vendor/topomare-ui/src/appearance-profiles';

const operatorConsoleBuildId = process.env.OPERATOR_CONSOLE_BUILD_ID?.trim() || new Date().toISOString();
const operatorConsoleDevProxyTarget = process.env.OPERATOR_CONSOLE_DEV_PROXY_TARGET?.trim() || 'http://127.0.0.1:3100';

export default defineConfig({
  plugins: [
    uiNotices(resolve(__dirname, "./vendor/topomare-ui/src")),
    react(),
    tailwindcss(),
    {
      name: 'operator-console-appearance-first-paint',
      transformIndexHtml: () => [{ tag: 'script', children: appearanceProfilesBootScript('wabp-console'), injectTo: 'head-prepend' }],
    },
    {
      name: 'operator-console-build-metadata',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'operator-console-build.json',
          source: `${JSON.stringify({
            buildId: operatorConsoleBuildId,
            generatedAt: new Date().toISOString()
          }, null, 2)}\n`
        });
      }
    }
  ],
  define: {
    __OPERATOR_CONSOLE_BUILD_ID__: JSON.stringify(operatorConsoleBuildId)
  },
  root: 'src/platform/operatorConsole/client',
  base: '/',
  build: {
    outDir: '../../../../dist/operator-console-client',
    emptyOutDir: true
  },
  server: {
    port: 5173,
    proxy: {
      '/api': operatorConsoleDevProxyTarget,
      '/health': operatorConsoleDevProxyTarget
    }
  }
});
