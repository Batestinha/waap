import { describe, expect, it, vi } from 'vitest';
import { BotSettingsService } from '../src/platform/settings';

describe('BotSettingsService', () => {
  it('returns null for missing generic settings and default values for missing booleans', async () => {
    const db = settingsDb();
    const settings = new BotSettingsService(db as never);

    await expect(settings.get('missing')).resolves.toBeNull();
    await expect(settings.getBoolean('missing', true)).resolves.toBe(true);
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

  it('reads and stores boolean settings strictly', async () => {
    const db = settingsDb();
    const settings = new BotSettingsService(db as never);

    await settings.setJson('string.flag', 'true');
    await expect(settings.getBoolean('string.flag', false)).resolves.toBe(false);

    await settings.setBoolean('features.example.enabled', true, 'Example flag');

    await expect(settings.getBoolean('features.example.enabled', false)).resolves.toBe(true);
    expect(db.botSetting.upsert).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { key: 'features.example.enabled' },
      create: expect.objectContaining({
        key: 'features.example.enabled',
        valueJson: true,
        description: 'Example flag'
      }),
      update: expect.objectContaining({
        valueJson: true,
        description: 'Example flag'
      })
    }));
  });

  it('stores and reads encrypted secret settings', async () => {
    const db = settingsDb();
    const settings = new BotSettingsService(db as never);
    const config = {
      SECRET_PROVIDER: 'local',
      SECRET_ENCRYPTION_KEY: 'test-secret-key-material'
    };

    await settings.setSecret('openai.apiKey', 'secret-value', config as never);

    expect(db.botSetting.upsert).toHaveBeenLastCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        valueJson: expect.objectContaining({ encryptedSecretRef: expect.stringMatching(/^local:v1:/) })
      })
    }));
    await expect(settings.getSecret('openai.apiKey', config as never)).resolves.toBe('secret-value');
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
