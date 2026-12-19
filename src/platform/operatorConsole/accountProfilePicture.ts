import { archiveAvatarMime, chooseArchiveAvatars } from '../chatArchive/archiveAvatarChoice';
import type { PrismaClient } from '@prisma/client';
import type { ChatArchiveMediaStore } from '../chatArchive/chatArchiveMediaStore';
import { IdentityAddressService } from '../identity/identityAddressService';

const MAX_PICTURE_BYTES = 2 * 1024 * 1024;

/** Read the account's persisted WhatsApp thumbnail, including while its bot is stopped. */
export class AccountProfilePictureService {
  constructor(
    private readonly db: PrismaClient,
    private readonly mediaStore: Pick<ChatArchiveMediaStore, 'read'>,
    private readonly identities: Pick<IdentityAddressService, 'privateArchiveChatIds'> = new IdentityAddressService(db)
  ) {}

  async read(accountId: string, readableBindingIds?: string[]): Promise<{ buffer: Buffer; mimeType: string; etag: string | null } | null> {
    const account = await this.db.whatsAppAccount.findUnique({
      where: { id: accountId },
      select: { wid: true, identityId: true, runtimeBinding: { select: { id: true } } }
    });
    if (!account?.wid || !account.runtimeBinding) return null;
    const aliases = account.identityId ? await this.identities.privateArchiveChatIds(account.identityId) : [];
    const binding = { in: readableBindingIds ?? (await this.db.runtimeBinding.findMany({
      select: { id: true }
    })).map(row => row.id) };
    const row = (await chooseArchiveAvatars(this.db, binding, new Map([[accountId, [account.wid, ...aliases]]]))).get(accountId);
    if (!row?.storageKey || !row.mimeType || !archiveAvatarMime.test(row.mimeType)) return null;
    const buffer = await this.mediaStore.read(row.storageKey).catch(() => null);
    if (!buffer?.length || buffer.length > MAX_PICTURE_BYTES) return null;
    return { buffer, mimeType: row.mimeType, etag: row.sha256 && /^[a-f0-9]{64}$/u.test(row.sha256) ? `"${row.sha256}"` : null };
  }
}
