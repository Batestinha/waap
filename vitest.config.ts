import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    include: [
      'tests/**/*.test.ts',
      'src/platform/operatorConsole/client/src/**/*.test.tsx'
    ]
  }
});
