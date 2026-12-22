import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@waaps\/plugin-sdk\/(.+)$/u, replacement: path.resolve(__dirname, 'packages/plugin-sdk/src/$1.ts') },
      { find: '@waaps/plugin-sdk', replacement: path.resolve(__dirname, 'packages/plugin-sdk/src/index.ts') }
    ]
  },
  test: {
    environment: 'node',
    globals: true,
    // archive-ui's main entry imports the @topomare/ui kit, which ships TypeScript source: let Vite transform both rather than
    // hand them to Node.
    server: { deps: { inline: ['@topomare/archive-ui', '@topomare/ui'] } },
    env: {
      WHATSAPP_ACCOUNT_ID: 'vitest-account',
      WHATSAPP_SESSION_ID: 'vitest-session',
      RUNTIME_BINDING_ID: 'vitest-runtime-binding',
      TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE: '',
      PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE: '',
      WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE: '',
      BOT_INTERNAL_ADMIN_TOKEN_FILE: '',
      TOPOMARE_OPERATOR_CONSOLE_ORIGIN: 'https://waap.topomare.de',
      TOPOMARE_OPERATOR_CONSOLE_TAILSCALE_ORIGIN: 'https://wa-bot-operator-console.example.ts.net',
      TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID: '018fd3dd-7f55-7c33-b2c7-66c6f7f14d2a',
      TOPOMARE_OPERATOR_CONSOLE_SESSION_URL: 'http://topomare-central-api:3200/v1/integrations/operator-console/session'
    },
    include: [
      'tests/**/*.test.ts',
      'src/platform/operatorConsole/client/src/**/*.test.tsx'
    ]
  }
});
