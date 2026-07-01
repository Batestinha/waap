import {
  EnrollmentStatus,
  KnownAccessSourceKind,
  type PrismaClient
} from '@prisma/client';
import { prisma } from '../db/prisma';
import { IdentityResolver } from '../identity/identityResolver';
import { IdentityAccessService } from '../governance/authz/accessPlanes';
import { resolveRuntimeBindingId, resolveBotProfileId } from '../tenancy/botProfileTenant';

export type ChatArchiveReadableChatSet =
  | { kind: 'all'; reason: 'bot-admin' }
  | { kind: 'some'; chatIds: string[] };

export interface ChatArchiveAccessPolicy {
  communityMemberAccess?: boolean | undefined;
}

const MANAGED_GROUP_SOURCE_KINDS = [
  KnownAccessSourceKind.MANAGED_GROUP_ADMIN,
  KnownAccessSourceKind.MANAGED_GROUP_MEMBER
];

export class ChatArchiveAccessService {
  private readonly identityResolver: IdentityResolver;
  private readonly access: IdentityAccessService;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly botProfileId: string = resolveBotProfileId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, botProfileId)
  ) {
    this.identityResolver = new IdentityResolver(db);
    this.access = new IdentityAccessService(db, botProfileId, this.runtimeBindingId);
  }

  async readableChatsForActor(
    actorWid: string,
    policy: ChatArchiveAccessPolicy = {}
  ): Promise<ChatArchiveReadableChatSet> {
    if (await this.access.hasPlane({ wid: actorWid, plane: 'bot_admin' })) {
      return { kind: 'all', reason: 'bot-admin' };
    }

    const identity = await this.identityResolver.findByWid(actorWid);
    if (!identity) {
      return { kind: 'some', chatIds: [] };
    }

    const memberships = await this.db.identityAccessRecord.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        identityId: identity.id,
        active: true,
        sourceKind: { in: MANAGED_GROUP_SOURCE_KINDS },
        group: {
          is: {
            runtimeBindingId: this.runtimeBindingId
          }
        }
      },
      include: {
        group: {
          include: {
            communityMetadata: true
          }
        }
      },
      orderBy: { id: 'asc' }
    });

    const directChatIds = memberships
      .map((membership) => membership.group?.chatId ?? '')
      .filter(Boolean);
    const readable = new Set(directChatIds);

    if (policy.communityMemberAccess !== false && directChatIds.length > 0) {
      const communityChildren = await this.db.groupRegistry.findMany({
        where: {
          runtimeBindingId: this.runtimeBindingId,
          enrollmentStatus: { in: [EnrollmentStatus.ENROLLED, EnrollmentStatus.LEFT] },
          communityMetadata: {
            is: {
              linkedParentChatId: { in: directChatIds }
            }
          }
        },
        select: { chatId: true }
      });
      for (const child of communityChildren) {
        readable.add(child.chatId);
      }
    }

    return { kind: 'some', chatIds: [...readable].sort() };
  }

  async canReadChat(actorWid: string, chatId: string, policy: ChatArchiveAccessPolicy = {}): Promise<boolean> {
    const readable = await this.readableChatsForActor(actorWid, policy);
    return readable.kind === 'all' || readable.chatIds.includes(chatId);
  }
}
