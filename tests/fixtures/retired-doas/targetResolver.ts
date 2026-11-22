import { EnrollmentStatus, type PrismaClient } from '@prisma/client';
import { prisma } from '../../../src/platform/db/prisma';
import { resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../../../src/platform/tenancy/accountTenant';
import type { DoasExecutionTarget } from './actionPlanner';

export type DoasFanoutMode = 'children' | 'all';

export interface ResolveDoasFanoutInput {
  rootGroupWid: string;
  mode: DoasFanoutMode;
  includeParentByDefault: boolean;
  db?: PrismaClient | undefined;
  whatsAppAccountId?: string | undefined;
  runtimeBindingId?: string | undefined;
}

interface DoasGroupRecord {
  id: string;
  chatId: string;
  displayName: string | null;
  communityMetadata?: {
    linkedParentChatId: string | null;
  } | null | undefined;
}

export async function resolveDoasFanoutTargets(input: ResolveDoasFanoutInput): Promise<DoasExecutionTarget[]> {
  const db = input.db ?? prisma;
  const whatsAppAccountId = input.whatsAppAccountId ?? resolveWhatsAppAccountId();
  const runtimeBindingId = resolveRuntimeBindingId(input.runtimeBindingId, whatsAppAccountId);
  const root = await db.groupRegistry.findUnique({
    where: {
      runtimeBindingId_chatId: {
        runtimeBindingId,
        chatId: input.rootGroupWid
      }
    },
    select: {
      id: true,
      chatId: true,
      displayName: true,
      communityMetadata: {
        select: {
          linkedParentChatId: true
        }
      }
    }
  });
  if (!root) {
    return [];
  }

  const parentChatId = root.communityMetadata?.linkedParentChatId && root.communityMetadata.linkedParentChatId !== root.chatId
    ? root.communityMetadata.linkedParentChatId
    : root.chatId;
  const children = await db.groupRegistry.findMany({
    where: {
      runtimeBindingId,
      enrollmentStatus: EnrollmentStatus.ENROLLED,
      communityMetadata: {
        is: {
          linkedParentChatId: parentChatId
        }
      }
    },
    select: {
      id: true,
      chatId: true,
      displayName: true,
      communityMetadata: {
        select: {
          linkedParentChatId: true
        }
      }
    },
    orderBy: [
      { displayName: 'asc' },
      { chatId: 'asc' }
    ]
  });

  const includeParent = input.mode === 'all' || input.includeParentByDefault;
  return uniqueTargets([
    ...(includeParent ? [toTarget(root)] : []),
    ...children.map(toTarget)
  ]);
}

function toTarget(group: DoasGroupRecord): DoasExecutionTarget {
  return {
    groupId: group.id,
    groupWid: group.chatId,
    label: group.displayName ?? group.chatId
  };
}

function uniqueTargets(targets: DoasExecutionTarget[]): DoasExecutionTarget[] {
  const seen = new Set<string>();
  const result: DoasExecutionTarget[] = [];
  for (const target of targets) {
    if (seen.has(target.groupWid)) {
      continue;
    }
    seen.add(target.groupWid);
    result.push(target);
  }
  return result;
}
