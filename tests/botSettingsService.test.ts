import { describe, expect, it, vi } from 'vitest';
import {
  BOT_SETTING_DEFAULTS,
  BOT_SETTING_KEYS,
  BotSettingsService
} from '../src/core/botSettings';

describe('BotSettingsService', () => {
  it('returns null for missing generic settings and default values for missing booleans', async () => {
    const db = settingsDb();
    const settings = new BotSettingsService(db as never);

    await expect(settings.get('missing')).resolves.toBeNull();
    await expect(settings.getBoolean('missing', true)).resolves.toBe(true);
    await expect(settings.isCommunityInheritanceEnabled()).resolves.toBe(
      BOT_SETTING_DEFAULTS[BOT_SETTING_KEYS.communityInheritanceEnabled]
    );
  });

  it('upserts json settings and preserves description when provided', async () => {
    const db = settingsDb();
    const settings = new BotSettingsService(db as never);

    await expect(settings.setJson('features.example', { enabled: true }, 'Example flag')).resolves.toMatchObject({
      key: 'features.example',
      value: { enabled: true },
      description: 'Example flag'
    });

    await expect(settings.get('features.example')).resolves.toMatchObject({
      key: 'features.example',
      value: { enabled: true },
      description: 'Example flag'
    });
  });

  it('reads boolean settings strictly and stores the community inheritance toggle', async () => {
    const db = settingsDb();
    const settings = new BotSettingsService(db as never);

    await settings.setJson('string.flag', 'true');
    await expect(settings.getBoolean('string.flag', false)).resolves.toBe(false);

    await settings.setCommunityInheritanceEnabled(true);

    await expect(settings.isCommunityInheritanceEnabled()).resolves.toBe(true);
    expect(db.botSetting.upsert).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { key: BOT_SETTING_KEYS.communityInheritanceEnabled },
      create: expect.objectContaining({
        key: BOT_SETTING_KEYS.communityInheritanceEnabled,
        valueJson: true,
        description: 'Enables WhatsApp Community metadata to influence group scope inheritance.'
      }),
      update: expect.objectContaining({
        valueJson: true,
        description: 'Enables WhatsApp Community metadata to influence group scope inheritance.'
      })
    }));
  });
});

function settingsDb() {
  const rows = new Map<string, {
    key: string;
    valueJson: unknown;
    description: string | null;
    createdAt: Date;
    updatedAt: Date;
  }>();
  return {
    botSetting: {
      findUnique: vi.fn(async ({ where }: { where: { key: string } }) => rows.get(where.key) ?? null),
      upsert: vi.fn(async (input: {
        where: { key: string };
        create: { key: string; valueJson: unknown; description?: string | undefined };
        update: { valueJson: unknown; description?: string | undefined };
      }) => {
        const existing = rows.get(input.where.key);
        const now = new Date('2026-06-11T12:00:00.000Z');
        const next = existing
          ? {
              ...existing,
              valueJson: input.update.valueJson,
              description: input.update.description ?? existing.description,
              updatedAt: now
            }
          : {
              key: input.create.key,
              valueJson: input.create.valueJson,
              description: input.create.description ?? null,
              createdAt: now,
              updatedAt: now
            };
        rows.set(next.key, next);
        return next;
      })
    }
  };
}
