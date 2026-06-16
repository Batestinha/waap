import { EnrollmentStatus, type ManagementMode, type PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { resolveBotInstanceId } from '../../tenancy/botInstanceTenant';

export interface ResolvedPluginScope {
  scopeId: string;
  groupId: string;
  groupWid: string;
  managementMode: ManagementMode;
}

export class PluginScopeResolver {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly botInstanceId: string = resolveBotInstanceId()
  ) {}

  async resolveGroupScopes(groupWid: string): Promise<ResolvedPluginScope[]> {
    const group = await this.db.groupRegistry.findUnique({
      where: {
        botInstanceId_chatId: {
          botInstanceId: this.botInstanceId,
          chatId: groupWid
        }
      },
      include: {
        scopes: {
          orderBy: { id: 'asc' }
        }
      }
    });
    if (!group || group.enrollmentStatus !== EnrollmentStatus.ENROLLED) {
      return [];
    }
    return uniqueBy(group.scopes.map((scopeGroup) => ({
      scopeId: scopeGroup.scopeId,
      groupId: group.id,
      groupWid: group.chatId,
      managementMode: group.managementMode
    })), (scope) => scope.scopeId);
  }

  async resolveScope(scopeId: string): Promise<ResolvedPluginScope | undefined> {
    const link = await this.db.scopeGroup.findFirst({
      where: { scopeId, scope: { botInstanceId: this.botInstanceId } },
      orderBy: { id: 'asc' },
      include: {
        group: true
      }
    });
    if (!link || link.group.enrollmentStatus !== EnrollmentStatus.ENROLLED) {
      return undefined;
    }
    return {
      scopeId,
      groupId: link.group.id,
      groupWid: link.group.chatId,
      managementMode: link.group.managementMode
    };
  }
}

function uniqueBy<T>(values: T[], keyOf: (value: T) => string): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const value of values) {
    const key = keyOf(value);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(value);
  }
  return result;
}
