import { describe, expect, it } from 'vitest';
import { CHAT_ARCHIVE_SERVED_UNITS_SETTING_KEY, RuntimeConfigService, validateRuntimeSettingValue } from '../src/platform/config/configModel';
import { builtinControls } from '../src/platform/operatorConsole/controlCatalog/builtinControls';

// USER 12-14: the archive site's extra units are a console setting; the env list stays the default.
function service(rows: Array<{ whatsAppAccountId: string | null; key: string; valueJson: unknown }>) {
  const db = {
    runtimeSetting: {
      findUnique: async ({ where }: { where: { whatsAppAccountId_key: { whatsAppAccountId: string; key: string } } }) =>
        rows.find(row => row.whatsAppAccountId === where.whatsAppAccountId_key.whatsAppAccountId && row.key === where.whatsAppAccountId_key.key) ?? null,
      findFirst: async ({ where }: { where: { whatsAppAccountId: null; key: string } }) =>
        rows.find(row => row.whatsAppAccountId === null && row.key === where.key) ?? null
    }
  };
  return new RuntimeConfigService(db as never, 'account-1', 'binding-1');
}

describe('archive site served units setting', () => {
  it('reads the account setting before the global one, without duplicates', async () => {
    expect(await service([]).chatArchiveServedUnitIds()).toEqual([]);
    expect(await service([{ whatsAppAccountId: null, key: CHAT_ARCHIVE_SERVED_UNITS_SETTING_KEY, valueJson: { unitIds: ['unit-a', 'unit-a'] } }])
      .chatArchiveServedUnitIds()).toEqual(['unit-a']);
    expect(await service([
      { whatsAppAccountId: null, key: CHAT_ARCHIVE_SERVED_UNITS_SETTING_KEY, valueJson: { unitIds: ['unit-a'] } },
      { whatsAppAccountId: 'account-1', key: CHAT_ARCHIVE_SERVED_UNITS_SETTING_KEY, valueJson: { unitIds: ['unit-b'] } }
    ]).chatArchiveServedUnitIds()).toEqual(['unit-b']);
  });

  it('treats an unreadable saved value as no extra units, and refuses to save one', async () => {
    expect(await service([{ whatsAppAccountId: null, key: CHAT_ARCHIVE_SERVED_UNITS_SETTING_KEY, valueJson: { unitIds: ['bad id'] } }])
      .chatArchiveServedUnitIds()).toEqual([]);
    expect(() => validateRuntimeSettingValue(CHAT_ARCHIVE_SERVED_UNITS_SETTING_KEY, { unitIds: ['bad id'] })).toThrow();
    expect(() => validateRuntimeSettingValue(CHAT_ARCHIVE_SERVED_UNITS_SETTING_KEY, { unitIds: ['cmx3nljom0013o60j9sn77k1a'] })).not.toThrow();
  });

  it('is a console control that needs no restart', () => {
    const control = builtinControls.find(item => item.id === 'runtime.chatArchive.servedUnitIds');
    expect(control).toMatchObject({ plane: 'db-runtime-setting', restartRequirement: 'NO_RESTART',
      storage: { kind: 'runtime-setting', key: CHAT_ARCHIVE_SERVED_UNITS_SETTING_KEY, path: 'unitIds' } });
  });
});
