import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { OperatorConsoleConfig } from './types';

const SESSION_COOKIE = 'operator_console_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

interface SessionRecord {
  id: string;
  createdAt: number;
  lastSeenAt: number;
}

export class OperatorConsoleAuth {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly launchToken = randomBytes(24).toString('base64url');

  constructor(private readonly config: OperatorConsoleConfig) {}

  loginUrl(): string {
    const url = new URL('/login.html', this.config.publicOrigin);
    if (this.config.requireAuth) {
      url.searchParams.set('token', this.launchToken);
    }
    return url.toString();
  }

  authStatus(): { required: boolean; hasConfiguredToken: boolean } {
    return {
      required: this.config.requireAuth,
      hasConfiguredToken: Boolean(this.config.adminToken)
    };
  }

  createSession(token: string): string {
    if (!this.tokenMatches(token)) {
      throw new Error('Invalid operator-console token.');
    }
    const id = randomBytes(32).toString('base64url');
    const now = Date.now();
    this.sessions.set(hashSessionId(id), { id, createdAt: now, lastSeenAt: now });
    this.pruneExpired(now);
    return id;
  }

  requireRequest(request: FastifyRequest): void {
    if (!this.config.requireAuth) {
      return;
    }
    const sessionId = readCookie(request.headers.cookie, SESSION_COOKIE);
    if (!sessionId || !this.sessionIsValid(sessionId)) {
      throw new Error('Authentication required.');
    }
  }

  setSessionCookie(reply: FastifyReply, sessionId: string): void {
    const secure = this.config.publicOrigin.startsWith('https://');
    const cookie = [
      `${SESSION_COOKIE}=${encodeURIComponent(sessionId)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
      secure ? 'Secure' : undefined
    ].filter(Boolean).join('; ');
    reply.header('Set-Cookie', cookie);
  }

  clearSessionCookie(reply: FastifyReply): void {
    reply.header('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
  }

  logout(request: FastifyRequest): void {
    const sessionId = readCookie(request.headers.cookie, SESSION_COOKIE);
    if (sessionId) {
      this.sessions.delete(hashSessionId(sessionId));
    }
  }

  private tokenMatches(token: string): boolean {
    return (
      safeEqual(token, this.launchToken) ||
      (this.config.adminToken ? safeEqual(token, this.config.adminToken) : false)
    );
  }

  private sessionIsValid(sessionId: string): boolean {
    const now = Date.now();
    const key = hashSessionId(sessionId);
    const session = this.sessions.get(key);
    if (!session) {
      return false;
    }
    if (now - session.lastSeenAt > SESSION_TTL_MS) {
      this.sessions.delete(key);
      return false;
    }
    session.lastSeenAt = now;
    return true;
  }

  private pruneExpired(now: number): void {
    for (const [key, session] of this.sessions) {
      if (now - session.lastSeenAt > SESSION_TTL_MS) {
        this.sessions.delete(key);
      }
    }
  }
}

export function readCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) {
    return null;
  }
  for (const entry of cookieHeader.split(';')) {
    const separator = entry.indexOf('=');
    if (separator <= 0) {
      continue;
    }
    const key = entry.slice(0, separator).trim();
    if (key === name) {
      return decodeURIComponent(entry.slice(separator + 1).trim());
    }
  }
  return null;
}

function safeEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  if (leftBytes.length !== rightBytes.length) {
    return false;
  }
  return timingSafeEqual(leftBytes, rightBytes);
}

function hashSessionId(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('base64url');
}
