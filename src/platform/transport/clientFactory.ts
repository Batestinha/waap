import type { AppConfig } from '../config/runtimeConfig';

type WhatsappWebJsModule = {
  Client: new (options: Record<string, unknown>) => unknown;
  LocalAuth: new (options: Record<string, unknown>) => unknown;
  RemoteAuth?: new (options: Record<string, unknown>) => unknown;
};

export function createWhatsappClient(config: AppConfig): unknown {
  // Keep the direct whatsapp-web.js import isolated to this adapter boundary.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const wwebjs = require('whatsapp-web.js') as WhatsappWebJsModule;

  const clientOptions: Record<string, unknown> = {
    authStrategy: createAuthStrategy(wwebjs, config),
    puppeteer: createPuppeteerOptions(config)
  };

  if (config.WA_LINK_METHOD === 'pairing_code') {
    const phoneNumber = normalizePairingPhoneNumber(config.WA_PAIRING_PHONE_NUMBER);
    if (!phoneNumber) {
      throw new Error('WA_PAIRING_PHONE_NUMBER is required when WA_LINK_METHOD=pairing_code.');
    }
    clientOptions.pairWithPhoneNumber = {
      phoneNumber,
      showNotification: config.WA_PAIRING_CODE_SHOW_NOTIFICATION,
      intervalMs: config.WA_PAIRING_CODE_INTERVAL_MS
    };
  }

  return new wwebjs.Client(clientOptions);
}

export function createPuppeteerOptions(config: Pick<AppConfig, 'PUPPETEER_ARGS' | 'PUPPETEER_EXECUTABLE_PATH'>): Record<string, unknown> {
  const options: Record<string, unknown> = {
    headless: true
  };
  if (config.PUPPETEER_EXECUTABLE_PATH) {
    options.executablePath = config.PUPPETEER_EXECUTABLE_PATH;
  }
  if (config.PUPPETEER_ARGS && config.PUPPETEER_ARGS.length > 0) {
    options.args = config.PUPPETEER_ARGS;
  }
  return options;
}

function createAuthStrategy(wwebjs: WhatsappWebJsModule, config: AppConfig): unknown {
  if (config.WA_AUTH_STRATEGY === 'local') {
    return new wwebjs.LocalAuth({
      clientId: config.BOT_INSTANCE_ID,
      dataPath: config.WA_LOCAL_AUTH_PATH
    });
  }

  if (!wwebjs.RemoteAuth) {
    throw new Error('Installed whatsapp-web.js version does not expose RemoteAuth.');
  }
  if (!config.WA_REMOTE_AUTH_STORE_MODULE) {
    throw new Error('WA_REMOTE_AUTH_STORE_MODULE is required when WA_AUTH_STRATEGY=remote.');
  }

  return new wwebjs.RemoteAuth({
    clientId: config.BOT_INSTANCE_ID,
    store: loadRemoteAuthStore(config.WA_REMOTE_AUTH_STORE_MODULE),
    backupSyncIntervalMs: config.WA_REMOTE_AUTH_BACKUP_INTERVAL_MS
  });
}

function loadRemoteAuthStore(modulePath: string): unknown {
  // Deployments provide a transport-local RemoteAuth store module so core code
  // does not depend on one database or cloud vendor.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const loaded = require(modulePath) as unknown;
  if (loaded && typeof loaded === 'object' && 'default' in loaded) {
    return (loaded as { default: unknown }).default;
  }
  if (loaded && typeof loaded === 'object' && 'store' in loaded) {
    return (loaded as { store: unknown }).store;
  }
  return loaded;
}

export function normalizePairingPhoneNumber(raw: string): string {
  return raw.replace(/\D/g, '');
}
