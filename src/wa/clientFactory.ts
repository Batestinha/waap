import type { AppConfig } from '../config';

type WhatsappWebJsModule = {
  Client: new (options: Record<string, unknown>) => unknown;
  LocalAuth: new (options: Record<string, unknown>) => unknown;
};

export function createWhatsappClient(config: AppConfig): unknown {
  // Keep the direct whatsapp-web.js import isolated to this adapter boundary.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const wwebjs = require('whatsapp-web.js') as WhatsappWebJsModule;

  if (config.WA_AUTH_STRATEGY !== 'local') {
    throw new Error('RemoteAuth is intentionally not wired for the MVP. Add a transport-local implementation first.');
  }

  return new wwebjs.Client({
    authStrategy: new wwebjs.LocalAuth({
      clientId: config.BOT_INSTANCE_ID,
      dataPath: config.WA_LOCAL_AUTH_PATH
    }),
    puppeteer: {
      headless: true
    }
  });
}
