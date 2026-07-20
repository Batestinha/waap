import { describe, expect, it, vi } from 'vitest';
import { OperatorConsoleWhatsAppWebSessionService } from '../src/platform/operatorConsole/whatsappWebSessionService';

describe('OperatorConsoleWhatsAppWebSessionService', () => {
  it('reports a per-session browser profile path from the default LocalAuth root', async () => {
    const db = whatsappWebDbFixture();
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, db as never);

    await expect(service.status({ whatsAppSessionId: 'session alpha' })).resolves.toMatchObject({
      state: 'stopped',
      whatsAppSessionId: 'session alpha',
      activeWhatsAppSessionId: null,
      profilePath: '/app/data/wwebjs_auth/sessions/session-alpha/operator-console-browser'
    });
    expect(db.whatsAppSession.findUnique).toHaveBeenCalledWith({
      where: { id: 'session alpha' },
      select: { localAuthPath: true }
    });
  });

  it('uses the WhatsAppSession custom LocalAuth root for the plain browser profile', async () => {
    const db = whatsappWebDbFixture({
      localAuthPaths: {
        'session-a': '/app/data/custom-web-auth/session-a'
      }
    });
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, db as never);

    await expect(service.status({ whatsAppSessionId: 'session-a' })).resolves.toMatchObject({
      profilePath: '/app/data/custom-web-auth/session-a/operator-console-browser'
    });
  });

  it('normalizes saved settings without legacy lifecycle switches', async () => {
    const db = whatsappWebDbFixture({
      settingsValue: {
        overlayEnabled: true,
        defaultMode: 'interactive',
        startMode: 'on_page_open',
        idleTimeoutMs: 0,
        keepRunningWhileHidden: true
      }
    });
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, db as never);

    await expect(service.getSettings()).resolves.toEqual({
      overlayEnabled: true,
      defaultMode: 'interactive'
    });
  });

  it('accepts Fastify-style query arrays for the selected WhatsApp session', async () => {
    const db = whatsappWebDbFixture();
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, db as never);

    await expect(service.status({ whatsAppSessionId: ['session beta'] })).resolves.toMatchObject({
      whatsAppSessionId: 'session beta',
      profilePath: '/app/data/wwebjs_auth/sessions/session-beta/operator-console-browser'
    });
  });
});

type BotSettingRow = {
  key: string;
  valueJson: unknown;
  description: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type BotSettingUpsertArgs = {
  where: { key: string };
  create: { key: string; valueJson: unknown; description?: string | undefined };
  update: { valueJson: unknown; description?: string | undefined };
};

function whatsappWebDbFixture(input: {
  settingsValue?: unknown;
  localAuthPaths?: Record<string, string>;
} = {}) {
  const now = new Date('2026-07-20T00:00:00.000Z');
  const settings = new Map<string, BotSettingRow>();
  if (Object.hasOwn(input, 'settingsValue')) {
    settings.set('operatorConsole.whatsappWeb', {
      key: 'operatorConsole.whatsappWeb',
      valueJson: input.settingsValue,
      description: null,
      createdAt: now,
      updatedAt: now
    });
  }

  return {
    botSetting: {
      findUnique: vi.fn(async (args: { where: { key: string } }) => settings.get(args.where.key) ?? null),
      upsert: vi.fn(async (args: BotSettingUpsertArgs) => {
        const current = settings.get(args.where.key);
        const row: BotSettingRow = {
          key: args.where.key,
          valueJson: current ? args.update.valueJson : args.create.valueJson,
          description: args.update.description ?? args.create.description ?? current?.description ?? null,
          createdAt: current?.createdAt ?? now,
          updatedAt: now
        };
        settings.set(args.where.key, row);
        return row;
      })
    },
    auditLog: {
      create: vi.fn(async (args: { data: unknown }) => ({ id: 'audit', ...args.data as object }))
    },
    whatsAppSession: {
      findUnique: vi.fn(async (args: { where: { id: string }; select: { localAuthPath: true } }) => {
        const localAuthPath = input.localAuthPaths?.[args.where.id];
        return localAuthPath ? { localAuthPath } : null;
      })
    }
  };
}
