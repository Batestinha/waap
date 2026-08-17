import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    env: {
      TOPOMARE_OPERATOR_CONSOLE_ORIGIN: 'https://wabpconsole.topomare.de',
      TOPOMARE_OPERATOR_CONSOLE_TAILSCALE_ORIGIN: 'https://wa-bot-operator-console.example.ts.net',
      TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID: '018fd3dd-7f55-7c33-b2c7-66c6f7f14d2a',
      TOPOMARE_OPERATOR_CONSOLE_SESSION_URL: 'https://topomare-api.example.invalid/v1/integrations/operator-console/session'
    },
    include: [
      'tests/**/*.test.ts',
      'src/platform/operatorConsole/client/src/**/*.test.tsx'
    ]
  }
});
