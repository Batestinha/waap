import { resolve } from "node:path";
import { uiNotices } from "./vendor/topomare-ui/src/asset-notices";
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// WABP's own member archive site (served by the operator console process on WABP_ARCHIVE_PORT).
export default defineConfig({
  plugins: [uiNotices(resolve(__dirname, "./vendor/topomare-ui/src")), react(), tailwindcss()],
  root: 'src/platform/operatorConsole/client',
  base: '/',
  publicDir: false,
  build: {
    outDir: '../../../../dist/member-archive-client',
    emptyOutDir: true,
    rollupOptions: { input: 'src/platform/operatorConsole/client/archive.html' }
  }
});
