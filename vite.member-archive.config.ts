import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// WABP's own member archive site (served by the operator console process on WABP_ARCHIVE_PORT).
export default defineConfig({
  plugins: [react(), tailwindcss()],
  root: 'src/platform/operatorConsole/client',
  base: '/',
  publicDir: false,
  build: {
    outDir: '../../../../dist/member-archive-client',
    emptyOutDir: true,
    rollupOptions: { input: 'src/platform/operatorConsole/client/archive.html' }
  }
});
