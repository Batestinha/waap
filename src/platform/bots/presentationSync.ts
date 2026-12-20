import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { TransportAdapter } from '../transport/transportTypes';
import { PrivateMessageHeldError } from '../transport/privateMessageSafety';

export const botPresentationKey = 'runtime.bot.presentation';

const stateSchema = z.object({
  botId: z.string(),
  generation: z.string(),
  namePending: z.boolean(),
  picturePending: z.boolean(),
  managesPicture: z.boolean(),
  pictureSyncedAt: z.number().optional(),
  retryAt: z.number().optional(),
  failed: z.boolean().optional()
});
type State = z.infer<typeof stateSchema>;
type PresentationDb = Pick<Prisma.TransactionClient, 'runtimeSetting'>;

export function presentationState(value: unknown): State | undefined {
  const parsed = stateSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function settingKey(accountId: string) {
  return { whatsAppAccountId: accountId, key: botPresentationKey };
}

export async function readPresentation(db: PresentationDb, accountId: string, botId: string) {
  const row = await db.runtimeSetting.findUnique({ where: { whatsAppAccountId_key: settingKey(accountId) } });
  const state = presentationState(row?.valueJson);
  return state?.botId === botId ? state : undefined;
}

export async function queuePresentation(db: PresentationDb, accountId: string, botId: string, changes: {
  name?: boolean | undefined;
  picture?: boolean | undefined;
  importedPicture?: boolean | undefined;
}) {
  const current = await readPresentation(db, accountId, botId);
  const state: State = {
    botId,
    generation: randomUUID(),
    namePending: Boolean(changes.name || current?.namePending),
    picturePending: Boolean(changes.picture || current?.picturePending),
    managesPicture: Boolean(changes.picture || changes.importedPicture || current?.managesPicture),
    ...(current?.pictureSyncedAt !== undefined || changes.importedPicture
      ? { pictureSyncedAt: current?.pictureSyncedAt ?? Date.now() } : {})
  };
  const key = settingKey(accountId);
  await db.runtimeSetting.upsert({
    where: { whatsAppAccountId_key: key },
    create: { ...key, valueJson: state },
    update: { valueJson: state }
  });
}

/** Reconcile the current account only, after the runtime has verified its linked identity. */
export async function syncBotPresentation(input: {
  db: Pick<PrismaClient, 'bot' | 'runtimeSetting'>;
  accountId: string;
  transport: Pick<TransportAdapter, 'setAccountDisplayName' | 'operateNativeAccount'>;
  ready: () => boolean;
  now?: () => number;
  storePicture?: (picture: string | null, syncedAt: Date) => Promise<void>;
  repairPicture?: boolean;
}) {
  const { db, accountId, transport, ready } = input;
  if (!ready()) return;
  const saved = await db.runtimeSetting.findUnique({ where: { whatsAppAccountId_key: settingKey(accountId) } });
  const bot = await db.bot.findUnique({
    where: { whatsAppAccountId: accountId },
    select: { id: true, name: true, avatar: true, account: { select: { displayName: true, retiredAt: true } } }
  });
  if (!bot || bot.account.retiredAt) return;
  let state = presentationState(saved?.valueJson);
  if (state && state.botId !== bot.id) return;
  if (!state) {
    // Older bots have no intent row. They own the name and any picture already set in WAAP.
    const initial: State = { botId: bot.id, generation: randomUUID(), namePending: bot.name !== bot.account.displayName,
      picturePending: bot.avatar !== null, managesPicture: bot.avatar !== null };
    const inserted = await db.runtimeSetting.createMany({
      data: [{ ...settingKey(accountId), valueJson: initial }],
      skipDuplicates: true
    });
    if (!inserted.count) return;
    state = initial;
  }
  const now = input.now ?? Date.now;
  if (state.failed || (state.retryAt ?? 0) > now()) return;
  if (input.repairPicture && state.managesPicture && !state.picturePending && saved) {
    await input.storePicture?.(bot.avatar, new Date(state.pictureSyncedAt ?? saved.updatedAt.getTime()));
  }
  if (!state.namePending && !state.picturePending) return;
  const pending: State = { ...state };
  delete pending.retryAt;
  delete pending.failed;
  const where: Prisma.RuntimeSettingWhereInput = { ...settingKey(accountId),
    valueJson: { path: ['generation'], equals: state.generation },
    account: { retiredAt: null, bot: { id: bot.id } }
  };
  const current = async () => ready() && Boolean(await db.runtimeSetting.findFirst({ where, select: { id: true } }));
  const update = (value: State) => db.runtimeSetting.updateMany({ where, data: { valueJson: value } });
  let acceptedAt: Date | undefined;
  try {
    if (pending.namePending && await current()) {
      await transport.setAccountDisplayName(bot.name);
      pending.namePending = false;
      if (!(await update(pending)).count) return;
    }
    if (pending.picturePending && await current()) {
      if (!transport.operateNativeAccount) throw new Error('The active transport cannot set its profile picture.');
      if (bot.avatar === null) await transport.operateNativeAccount({ kind: 'profile.picture.clear' });
      else await transport.operateNativeAccount({ kind: 'profile.picture.set', picture: bot.avatar.split(',')[1]! });
      pending.picturePending = false;
      pending.pictureSyncedAt = now();
      await update(pending);
      acceptedAt = new Date(pending.pictureSyncedAt);
    }
  } catch (error) {
    await update(error instanceof PrivateMessageHeldError
      ? { ...pending, retryAt: error.retryAt.getTime() }
      : { ...pending, failed: true });
  }
  if (acceptedAt) await input.storePicture?.(bot.avatar, acceptedAt);
}
