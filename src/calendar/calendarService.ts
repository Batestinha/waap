import { createHmac, randomBytes } from 'node:crypto';
import { EventStatus, type PrismaClient } from '@prisma/client';
import type { AppConfig } from '../config';
import { prisma } from '../db/prisma';
import { buildIcsFeed } from './icsFeed';

export interface CreatedFeed {
  token: string;
  url: string;
}

export class CalendarService {
  constructor(
    private readonly config: AppConfig,
    private readonly db: PrismaClient = prisma
  ) {}

  async createScopeFeed(scopeId: string): Promise<CreatedFeed> {
    const token = randomBytes(24).toString('base64url');
    await this.db.calendarFeed.create({
      data: {
        scopeId,
        tokenHash: this.hashToken(token)
      }
    });
    return {
      token,
      url: `${this.config.APP_BASE_URL}/calendar/scope/${token}.ics`
    };
  }

  async renderScopeFeed(tokenWithExtension: string): Promise<string | null> {
    const token = stripIcsExtension(tokenWithExtension);
    const feed = await this.db.calendarFeed.findUnique({
      where: { tokenHash: this.hashToken(token) },
      include: { scope: true }
    });
    if (!feed || !feed.enabled || feed.revokedAt) {
      return null;
    }

    const events = await this.db.eventRecord.findMany({
      where: {
        scopeId: feed.scopeId,
        status: { not: EventStatus.CANCELLED }
      },
      orderBy: { startsAt: 'asc' }
    });
    return buildIcsFeed(events, feed.scope.name);
  }

  async renderGroupFeed(tokenWithExtension: string): Promise<string | null> {
    const token = stripIcsExtension(tokenWithExtension);
    const feed = await this.db.calendarFeed.findUnique({
      where: { tokenHash: this.hashToken(token) },
      include: { scope: true }
    });
    if (!feed || !feed.enabled || feed.revokedAt) {
      return null;
    }

    const events = await this.db.eventRecord.findMany({
      where: {
        scopeId: feed.scopeId,
        groupId: { not: null },
        status: { not: EventStatus.CANCELLED }
      },
      orderBy: { startsAt: 'asc' }
    });
    return buildIcsFeed(events, `${feed.scope.name} groups`);
  }

  private hashToken(token: string): string {
    return createHmac('sha256', this.config.CALENDAR_FEED_SECRET_PEPPER).update(token).digest('hex');
  }
}

function stripIcsExtension(token: string): string {
  return token.endsWith('.ics') ? token.slice(0, -4) : token;
}
