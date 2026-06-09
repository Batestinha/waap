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

  const clientOptions: Record<string, unknown> = {
    authStrategy: new wwebjs.LocalAuth({
      clientId: config.BOT_INSTANCE_ID,
      dataPath: config.WA_LOCAL_AUTH_PATH
    }),
    puppeteer: {
      headless: true
    }
  };

  if (config.WA_LINK_METHOD === 'pairing_code') {
    const phoneNumber = config.WA_PAIRING_PHONE_NUMBER.trim();
    if (!phoneNumber) {
      throw new Error('WA_PAIRING_PHONE_NUMBER is required when WA_LINK_METHOD=pairing_code.');
    }
    if (!/^\d+$/.test(phoneNumber)) {
      throw new Error('WA_PAIRING_PHONE_NUMBER must use international symbol-free digits, for example 12025550108.');
    }
    clientOptions.pairWithPhoneNumber = {
      phoneNumber,
      showNotification: config.WA_PAIRING_CODE_SHOW_NOTIFICATION,
      intervalMs: config.WA_PAIRING_CODE_INTERVAL_MS
    };
  }

  return new wwebjs.Client(clientOptions);
}
