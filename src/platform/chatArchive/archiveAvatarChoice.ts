import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';

export function avatarAddresses(wids: readonly string[]): string[] {
  return [...new Set(wids.filter(Boolean).flatMap(wid => [
    wid, wid.replace(/@c\.us$/u, '@s.whatsapp.net'), wid.replace(/@s\.whatsapp\.net$/u, '@c.us')
  ]))];
}

export const archiveAvatarMime = /^image\/(jpeg|png|webp|gif)$/u;

export async function chooseArchiveAvatars(
  db: Pick<PrismaClient, 'waArchiveAvatar'>,
  bindings: string | { in: string[] },
  references: ReadonlyMap<string, readonly string[]>
) {
  const addresses = avatarAddresses([...references.values()].flat());
  const rows = addresses.length ? await db.waArchiveAvatar.findMany({
    where: { runtimeBindingId: bindings, wid: { in: addresses }, refreshedAt: { gt: new Date(0) } },
    select: { wid: true, storageKey: true, mimeType: true, sha256: true, confirmedAbsent: true, refreshedAt: true,
      binding: { select: { account: { select: { wid: true, identityId: true } } } } },
    orderBy: [{ refreshedAt: 'desc' }, { runtimeBindingId: 'asc' }, { wid: 'asc' }]
  }) : [];
  const byAddress = new Map<string, Array<typeof rows[number]>>();
  for (const row of rows) {
    if (!row.confirmedAbsent && !row.storageKey) continue;
    const copies = byAddress.get(row.wid) ?? [];
    copies.push(row);
    byAddress.set(row.wid, copies);
  }
  const own = (row: typeof rows[number]) => {
    const account = row.binding.account;
    return Boolean(account.identityId && account.wid && avatarAddresses([account.wid]).includes(row.wid));
  };
  return new Map([...references].map(([key, wids]) => {
    const candidates = avatarAddresses(wids).flatMap(wid => byAddress.get(wid) ?? []);
    const row = candidates.sort((a, b) => Number(own(b)) - Number(own(a)) ||
      b.refreshedAt.getTime() - a.refreshedAt.getTime() ||
      Number(b.confirmedAbsent) - Number(a.confirmedAbsent))[0];
    return [key, row?.confirmedAbsent ? undefined : row] as const;
  }));
}

export const archiveAvatarToken = (identityId: string) => createHash('sha256').update(identityId).digest('hex');
