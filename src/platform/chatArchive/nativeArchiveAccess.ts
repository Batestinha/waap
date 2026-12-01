import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { NATIVE_ARCHIVE_ISSUER } from './chatArchiveWebConfig';
import { federatedAccountColumns } from '../identity/federatedSubjectLink';

/**
 * WABP's own member archive site: who may sign in and how.
 *
 * A member asks the bot (the /chatarchive menu) and receives a one-time link, valid for a few minutes, bound to
 * their WhatsApp identity. Redeeming it starts a site session and records a federated link under
 * NATIVE_ARCHIVE_ISSUER, so the archive read service authorizes the member exactly as it authorizes members of
 * an external site: by issuer, subject and account id, with revocation through the link.
 */

export const NATIVE_ARCHIVE_INSTALLATION_ID = 'wabp-native-archive';
export const SIGN_IN_LINK_TTL_MS = 15 * 60 * 1000;
export const MEMBER_SESSION_IDLE_MS = 14 * 24 * 60 * 60 * 1000;
export const MEMBER_SESSION_ABSOLUTE_MS = 60 * 24 * 60 * 60 * 1000;
const LAST_SEEN_REFRESH_MS = 10 * 60 * 1000;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

type Db = Pick<PrismaClient, 'archiveSignInLink' | 'archiveMemberSession' | 'federatedSubjectLink' | '$transaction'>;

export function digest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function isOpaqueToken(value: string | null | undefined): value is string {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}

export function sameToken(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The member archive actor for an identity: WABP's own issuer, the identity as subject and account id. */
export function nativeArchiveActor(identityId: string): { issuer: string; subject: string; accountId: string } {
  return { issuer: NATIVE_ARCHIVE_ISSUER, subject: identityId, accountId: identityId };
}

/** A one-time sign-in link for one member, opening the given chat when there is one. */
export async function mintArchiveSignInLink(db: Pick<Db, 'archiveSignInLink'>, input: {
  identityId: string;
  runtimeBindingId: string;
  publicUrl: string;
  scopeId?: string | undefined;
  chatId?: string | undefined;
  now?: Date | undefined;
}): Promise<string> {
  const token = newToken();
  const now = input.now ?? new Date();
  await db.archiveSignInLink.create({
    data: {
      tokenHash: digest(token),
      identityId: input.identityId,
      runtimeBindingId: input.runtimeBindingId,
      createdAt: now,
      expiresAt: new Date(now.getTime() + SIGN_IN_LINK_TTL_MS)
    }
  });
  const url = new URL(`/s/${token}`, input.publicUrl);
  if (input.chatId) url.searchParams.set('chatId', input.chatId);
  if (input.scopeId) url.searchParams.set('workspace', `scope:${input.scopeId}`);
  return url.href;
}

export type RedeemResult =
  | { ok: true; identityId: string; runtimeBindingId: string }
  | { ok: false; reason: 'unknown' | 'used' | 'expired' | 'revoked' };

/** Uses a sign-in link once and records the member's federated link (unless an operator revoked it). */
export async function redeemArchiveSignInLink(db: Db, token: string, now = new Date()): Promise<RedeemResult> {
  if (!isOpaqueToken(token)) return { ok: false, reason: 'unknown' };
  const link = await db.archiveSignInLink.findUnique({ where: { tokenHash: digest(token) } });
  if (!link) return { ok: false, reason: 'unknown' };
  if (link.usedAt) return { ok: false, reason: 'used' };
  if (link.expiresAt.getTime() <= now.getTime()) return { ok: false, reason: 'expired' };
  const claimed = await db.archiveSignInLink.updateMany({ where: { id: link.id, usedAt: null }, data: { usedAt: now } });
  if (claimed.count !== 1) return { ok: false, reason: 'used' };
  const existing = await db.federatedSubjectLink.findUnique({
    where: { issuer_identityId: { issuer: NATIVE_ARCHIVE_ISSUER, identityId: link.identityId } }
  });
  if (existing?.revokedAt) return { ok: false, reason: 'revoked' };
  if (!existing) {
    const actor = nativeArchiveActor(link.identityId);
    await db.federatedSubjectLink.create({
      data: { issuer: actor.issuer, subject: actor.subject, ...federatedAccountColumns(actor.accountId),
        identityId: link.identityId, verifiedAt: now }
    });
  }
  return { ok: true, identityId: link.identityId, runtimeBindingId: link.runtimeBindingId };
}

export interface MemberSession {
  sessionId: string;
  identityId: string;
  runtimeBindingId: string;
  csrfTokenHash: string;
}

export class ArchiveMemberSessionStore {
  constructor(private readonly db: Pick<Db, 'archiveMemberSession' | 'archiveSignInLink'>, private readonly now: () => number = Date.now) {}

  async issue(input: { identityId: string; runtimeBindingId: string }): Promise<{ sessionToken: string; csrfToken: string }> {
    const sessionToken = newToken();
    const csrfToken = newToken();
    const now = new Date(this.now());
    await this.db.archiveMemberSession.create({
      data: { tokenHash: digest(sessionToken), csrfTokenHash: digest(csrfToken), identityId: input.identityId,
        runtimeBindingId: input.runtimeBindingId, createdAt: now, lastSeenAt: now,
        expiresAt: new Date(now.getTime() + MEMBER_SESSION_ABSOLUTE_MS) }
    });
    return { sessionToken, csrfToken };
  }

  async resolve(sessionToken: string): Promise<MemberSession | null> {
    if (!isOpaqueToken(sessionToken)) return null;
    const session = await this.db.archiveMemberSession.findUnique({ where: { tokenHash: digest(sessionToken) } });
    const now = this.now();
    if (!session || session.revokedAt || session.expiresAt.getTime() <= now
      || session.lastSeenAt.getTime() + MEMBER_SESSION_IDLE_MS <= now) return null;
    if (now - session.lastSeenAt.getTime() >= LAST_SEEN_REFRESH_MS) {
      await this.db.archiveMemberSession.update({ where: { id: session.id }, data: { lastSeenAt: new Date(now) } });
    }
    return { sessionId: session.id, identityId: session.identityId, runtimeBindingId: session.runtimeBindingId,
      csrfTokenHash: session.csrfTokenHash };
  }

  async revoke(sessionToken: string): Promise<void> {
    if (!isOpaqueToken(sessionToken)) return;
    await this.db.archiveMemberSession.updateMany({ where: { tokenHash: digest(sessionToken), revokedAt: null },
      data: { revokedAt: new Date(this.now()) } });
  }

  /** Removes sessions and sign-in links that can no longer be used. */
  async prune(): Promise<void> {
    const now = new Date(this.now());
    await this.db.archiveMemberSession.deleteMany({ where: { OR: [{ expiresAt: { lte: now } },
      { lastSeenAt: { lte: new Date(now.getTime() - MEMBER_SESSION_IDLE_MS) } }] } });
    await this.db.archiveSignInLink.deleteMany({ where: { expiresAt: { lte: new Date(now.getTime() - SIGN_IN_LINK_TTL_MS) } } });
  }
}
