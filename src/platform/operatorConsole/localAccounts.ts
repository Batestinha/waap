import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { PrismaClient } from '@prisma/client';

const scrypt = promisify(scryptCallback) as (
  password: string | Buffer,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number }
) => Promise<Buffer>;

/** scrypt cost: 2^15 x 8 x 1 needs 32 MiB, well inside the console's budget. */
const SCRYPT = { N: 32_768, r: 8, p: 1, keyLength: 64, saltBytes: 16 } as const;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

export const LOCAL_USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{1,62}$/;
export const LOCAL_PASSWORD_MIN_LENGTH = 12;
export const LOCAL_PASSWORD_MAX_LENGTH = 1024;

export const LOCAL_SESSION_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
export const LOCAL_SESSION_ABSOLUTE_MS = 30 * 24 * 60 * 60 * 1000;
/** lastSeenAt is refreshed at most this often, so reads don't each write a row. */
const LAST_SEEN_REFRESH_MS = 10 * 60 * 1000;

export function normalizeUsername(value: string): string {
  return value.trim().toLowerCase();
}

export function validateNewCredentials(username: string, password: string): string | null {
  if (!LOCAL_USERNAME_PATTERN.test(username)) {
    return 'Usernames are 2-63 characters: lowercase letters, digits, dot, dash or underscore, starting with a letter or digit.';
  }
  if (password.length < LOCAL_PASSWORD_MIN_LENGTH) {
    return `Passwords need at least ${LOCAL_PASSWORD_MIN_LENGTH} characters.`;
  }
  if (password.length > LOCAL_PASSWORD_MAX_LENGTH) {
    return 'That password is too long.';
  }
  return null;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SCRYPT.saltBytes);
  const key = await scrypt(password.normalize('NFKC'), salt, SCRYPT.keyLength,
    { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT_MAXMEM });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), key.toString('base64url')].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [N, r, p] = parts.slice(1, 4).map((value) => Number.parseInt(value, 10));
  if (!N || !r || !p || N > 1 << 20 || r > 32 || p > 16) return false;
  const salt = Buffer.from(parts[4]!, 'base64url');
  const expected = Buffer.from(parts[5]!, 'base64url');
  if (!salt.length || expected.length < 32) return false;
  const actual = await scrypt(password.normalize('NFKC'), salt, expected.length,
    { N, r, p, maxmem: Math.max(SCRYPT_MAXMEM, 256 * N * r) });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** A hash to compare against when the username is unknown, so both paths cost the same. */
let decoyHash: Promise<string> | null = null;
export function decoyPasswordHash(): Promise<string> {
  decoyHash ??= hashPassword(randomBytes(24).toString('base64url'));
  return decoyHash;
}

export function newOpaqueToken(): string {
  return randomBytes(32).toString('base64url');
}

export function tokenDigest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function safeEqualStrings(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface LocalAccountRecord {
  id: string;
  username: string;
  role: string;
  externalIssuer?: string | null | undefined;
  externalSubject?: string | null | undefined;
  displayName?: string | null | undefined;
}

/** Password hash of accounts that sign in elsewhere: it can never verify. */
export const EXTERNAL_ACCOUNT_PASSWORD_HASH = '!external';

export interface LocalSessionRecord {
  sessionId: string;
  csrfTokenHash: string;
  account: LocalAccountRecord;
}

export interface IssuedLocalSession {
  sessionToken: string;
  csrfToken: string;
  expiresAt: Date;
}

/** Persistence for local console accounts and their sessions. */
export class LocalAccountStore {
  constructor(
    private readonly db: Pick<PrismaClient, 'operatorConsoleAccount' | 'operatorConsoleSession' | '$transaction'>,
    private readonly now: () => number = Date.now
  ) {}

  async accountCount(): Promise<number> {
    return this.db.operatorConsoleAccount.count({ where: { disabledAt: null } });
  }

  /** Creates the first owner; refuses once any account exists (setup is one-shot). */
  async createFirstOwner(username: string, password: string): Promise<LocalAccountRecord | null> {
    const passwordHash = await hashPassword(password);
    return this.db.$transaction(async (tx) => {
      if (await tx.operatorConsoleAccount.count() > 0) return null;
      const account = await tx.operatorConsoleAccount.create({
        data: { username, passwordHash, role: 'owner', passwordChangedAt: new Date(this.now()) },
        select: { id: true, username: true, role: true }
      });
      return account;
    }, { isolationLevel: 'Serializable' });
  }

  async verifyCredentials(username: string, password: string): Promise<LocalAccountRecord | null> {
    const account = await this.db.operatorConsoleAccount.findUnique({
      where: { username },
      select: { id: true, username: true, role: true, passwordHash: true, disabledAt: true }
    });
    const valid = await verifyPassword(password, account?.passwordHash ?? await decoyPasswordHash());
    if (!account || !valid || account.disabledAt) return null;
    return { id: account.id, username: account.username, role: account.role };
  }

  async issueSession(accountId: string, userAgent: string | undefined): Promise<IssuedLocalSession> {
    const sessionToken = newOpaqueToken();
    const csrfToken = newOpaqueToken();
    // Every timestamp compared in resolveSession comes from this process's clock.
    const now = new Date(this.now());
    const expiresAt = new Date(now.getTime() + LOCAL_SESSION_ABSOLUTE_MS);
    await this.db.operatorConsoleSession.create({
      data: {
        accountId,
        createdAt: now,
        lastSeenAt: now,
        tokenHash: tokenDigest(sessionToken),
        csrfTokenHash: tokenDigest(csrfToken),
        expiresAt,
        userAgent: userAgent?.slice(0, 300) ?? null
      }
    });
    return { sessionToken, csrfToken, expiresAt };
  }

  async resolveSession(sessionToken: string): Promise<LocalSessionRecord | null> {
    const session = await this.db.operatorConsoleSession.findUnique({
      where: { tokenHash: tokenDigest(sessionToken) },
      select: {
        id: true, csrfTokenHash: true, createdAt: true, lastSeenAt: true, expiresAt: true, revokedAt: true,
        account: { select: { id: true, username: true, role: true, disabledAt: true, passwordChangedAt: true,
          externalIssuer: true, externalSubject: true, displayName: true } }
      }
    });
    const now = this.now();
    if (
      !session
      || session.revokedAt
      || session.expiresAt.getTime() <= now
      || session.lastSeenAt.getTime() + LOCAL_SESSION_IDLE_MS <= now
      || session.account.disabledAt
      || session.account.passwordChangedAt.getTime() > session.createdAt.getTime()
    ) {
      return null;
    }
    if (now - session.lastSeenAt.getTime() >= LAST_SEEN_REFRESH_MS) {
      await this.db.operatorConsoleSession.update({ where: { id: session.id }, data: { lastSeenAt: new Date(now) } });
    }
    return {
      sessionId: session.id,
      csrfTokenHash: session.csrfTokenHash,
      account: {
        id: session.account.id, username: session.account.username, role: session.account.role,
        externalIssuer: session.account.externalIssuer, externalSubject: session.account.externalSubject,
        displayName: session.account.displayName
      }
    };
  }

  async revokeSession(sessionToken: string): Promise<void> {
    await this.db.operatorConsoleSession.updateMany({
      where: { tokenHash: tokenDigest(sessionToken), revokedAt: null },
      data: { revokedAt: new Date(this.now()) }
    });
  }

  /** Sets a new password and signs out every session of the account. */
  async setPassword(accountId: string, password: string): Promise<void> {
    const passwordHash = await hashPassword(password);
    const now = new Date(this.now());
    await this.db.$transaction([
      this.db.operatorConsoleAccount.update({ where: { id: accountId }, data: { passwordHash, passwordChangedAt: now } }),
      this.db.operatorConsoleSession.updateMany({ where: { accountId, revokedAt: null }, data: { revokedAt: now } })
    ]);
  }

  /** The account of an OpenID Connect sign-in, created on first sign-in; its display name follows the provider. */
  async upsertExternalAccount(input: { issuer: string; subject: string; displayName: string }): Promise<LocalAccountRecord & { disabledAt: Date | null }> {
    const select = { id: true, username: true, role: true, externalIssuer: true, externalSubject: true, displayName: true, disabledAt: true } as const;
    const existing = await this.db.operatorConsoleAccount.findFirst({
      where: { externalIssuer: input.issuer, externalSubject: input.subject }, select
    });
    const displayName = input.displayName.slice(0, 200);
    if (existing) {
      if (existing.displayName === displayName) return existing;
      await this.db.operatorConsoleAccount.update({ where: { id: existing.id }, data: { displayName } });
      return { ...existing, displayName };
    }
    const username = `oidc-${tokenDigest(`${input.issuer}\n${input.subject}`).slice(0, 20)}`;
    return this.db.operatorConsoleAccount.create({
      data: { username, passwordHash: EXTERNAL_ACCOUNT_PASSWORD_HASH, role: 'owner', externalIssuer: input.issuer,
        externalSubject: input.subject, displayName, passwordChangedAt: new Date(this.now()) },
      select
    });
  }

  async findAccount(username: string): Promise<LocalAccountRecord | null> {
    return this.db.operatorConsoleAccount.findUnique({
      where: { username },
      select: { id: true, username: true, role: true, externalIssuer: true }
    });
  }

  /** Deletes sessions that can no longer be used. */
  async pruneSessions(): Promise<number> {
    const now = this.now();
    const result = await this.db.operatorConsoleSession.deleteMany({
      where: {
        OR: [
          { expiresAt: { lte: new Date(now) } },
          { revokedAt: { lte: new Date(now - LOCAL_SESSION_IDLE_MS) } },
          { lastSeenAt: { lte: new Date(now - LOCAL_SESSION_IDLE_MS) } }
        ]
      }
    });
    return result.count;
  }
}
