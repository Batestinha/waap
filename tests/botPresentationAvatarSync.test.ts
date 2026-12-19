import { describe, expect, it, vi } from 'vitest';
import { syncBotPresentation } from '../src/platform/bots/presentationSync';

const picture = 'data:image/jpeg;base64,AA==';
const syncedAt = new Date('2026-12-18T23:53:00Z');
const state = { botId: 'bot', generation: 'gen', namePending: false, picturePending: true, managesPicture: true };
function harness(avatar: string | null = picture) {
  const db = {
    runtimeSetting: { findUnique: vi.fn().mockResolvedValue({ valueJson: state, updatedAt: syncedAt }),
      findFirst: vi.fn().mockResolvedValue({ id: 'setting' }), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    bot: { findUnique: vi.fn().mockResolvedValue({ id: 'bot', avatar, account: { retiredAt: null } }) }
  };
  const operateNativeAccount = vi.fn();
  const storePicture = vi.fn();
  const sync = (repairPicture = false) => syncBotPresentation({ db: db as never, accountId: 'account',
    transport: { operateNativeAccount, setAccountDisplayName: vi.fn() }, ready: () => true, now: () => syncedAt.getTime(),
    repairPicture, storePicture });
  return { db, operateNativeAccount, storePicture, sync };
}

describe('bot presentation avatar sync', () => {
  it.each([picture, null])('publishes the accepted set or clear only after acknowledgement (%s)', async value => {
    const { db, operateNativeAccount, storePicture, sync } = harness(value);
    const ack = Promise.withResolvers<void>();
    operateNativeAccount.mockReturnValue(ack.promise);
    const running = sync();
    await vi.waitFor(() => expect(operateNativeAccount).toHaveBeenCalledOnce());
    expect(storePicture).not.toHaveBeenCalled();
    expect(operateNativeAccount).toHaveBeenCalledWith(value ? { kind: 'profile.picture.set', picture: 'AA==' } : { kind: 'profile.picture.clear' });
    ack.resolve();
    await running;
    expect(db.runtimeSetting.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { valueJson: expect.objectContaining({ picturePending: false, pictureSyncedAt: syncedAt.getTime() }) }
    }));
    expect(storePicture).toHaveBeenCalledExactlyOnceWith(value, syncedAt);
  });

  it('does not publish a refused picture or repair a previously failed picture', async () => {
    const { db, operateNativeAccount, storePicture, sync } = harness();
    operateNativeAccount.mockRejectedValue(new Error('refused'));
    await sync(true);
    expect(storePicture).not.toHaveBeenCalled();
    db.runtimeSetting.findUnique.mockResolvedValue({ valueJson: { ...state, failed: true }, updatedAt: syncedAt });
    await sync(true);
    expect(operateNativeAccount).toHaveBeenCalledOnce();
    expect(storePicture).not.toHaveBeenCalled();
  });

  it('repairs a completed legacy sync from its persisted timestamp without a WhatsApp call', async () => {
    const { db, operateNativeAccount, storePicture, sync } = harness();
    db.runtimeSetting.findUnique.mockResolvedValue({ valueJson: { ...state, picturePending: false }, updatedAt: syncedAt });
    await sync(true);
    expect(storePicture).toHaveBeenCalledExactlyOnceWith(picture, syncedAt);
    expect(operateNativeAccount).not.toHaveBeenCalled();
  });
});
