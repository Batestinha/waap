import { EnrollmentStatus, KnownAccessSourceKind, ManagementMode, type PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import {
  assertPiwigoGalleryEligibleIdentity,
  isPiwigoGalleryEligibleIdentity,
  listConfiguredPiwigoGalleryEligibleScopes
} from '../src/plugins/official/piwigo-gallery/eligibility';
import { PIWIGO_GALLERY_PLUGIN_ID } from '../src/plugins/official/piwigo-gallery/manifest';

describe('Piwigo gallery WhatsApp eligibility', () => {
  it('discovers configured scopes from the authoritative identity ID without resolving aliases again', async () => {
    const db = {
      waIdentity: {
        findFirst: vi.fn(() => {
          throw new Error('Configured-scope discovery must not resolve a WID locally.');
        })
      },
      identityAccessRecord: {
        findMany: vi.fn(async () => [])
      }
    };

    await expect(listConfiguredPiwigoGalleryEligibleScopes('identity-1', {
      ...galleryConnectionDefaults(),
      db: db as unknown as PrismaClient,
      whatsAppAccountId: 'bot-1',
      runtimeBindingId: 'runtime-1'
    })).resolves.toEqual([]);

    expect(db.waIdentity.findFirst).not.toHaveBeenCalled();
    expect(db.identityAccessRecord.findMany).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'runtime-1',
        identityId: 'identity-1',
        active: true,
        sourceKind: {
          in: [
            KnownAccessSourceKind.MANAGED_GROUP_ADMIN,
            KnownAccessSourceKind.MANAGED_GROUP_MEMBER
          ]
        },
        group: {
          is: {
            runtimeBindingId: 'runtime-1',
            enrollmentStatus: EnrollmentStatus.ENROLLED
          }
        }
      },
      select: {
        group: {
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
        }
      },
      orderBy: { id: 'asc' }
    });

    await expect(listConfiguredPiwigoGalleryEligibleScopes('   ', {
      ...galleryConnectionDefaults(),
      db: db as unknown as PrismaClient,
      whatsAppAccountId: 'bot-1',
      runtimeBindingId: 'runtime-1'
    })).resolves.toEqual([]);
    expect(db.identityAccessRecord.findMany).toHaveBeenCalledOnce();
  });

  it('allows managed group members when Piwigo is enabled on an ancestor scope', async () => {
    const findScope = vi.fn(async ({ where }: { where: { id: string } }) => {
      if (where.id === 'group-scope') {
        return {
          id: 'group-scope',
          parentScopeId: 'global-scope',
          whatsAppAccountId: 'bot-1'
        };
      }
      if (where.id === 'global-scope') {
        return {
          id: 'global-scope',
          parentScopeId: null,
          whatsAppAccountId: 'bot-1'
        };
      }
      return null;
    });
    const findPlugin = vi.fn(async () => ({ id: 'piwigo-plugin-instance' }));
    const db = {
      waIdentity: {
        findFirst: vi.fn(async () => ({ id: 'identity-1' }))
      },
      identityAccessRecord: {
        findMany: vi.fn(async () => [{
          group: {
            id: 'group-1',
            chatId: 'team@g.us'
          }
        }])
      },
      groupRegistry: {
        findUnique: vi.fn(async ({ where }: { where: { runtimeBindingId_chatId: { chatId: string } } }) =>
          where.runtimeBindingId_chatId.chatId === 'team@g.us'
            ? {
                id: 'group-1',
                chatId: 'team@g.us',
                enrollmentStatus: EnrollmentStatus.ENROLLED,
                managementMode: ManagementMode.ASSIST,
                communityMetadata: null,
                scopes: [{ id: 'scope-group-1', scopeId: 'group-scope' }]
              }
            : null
        )
      },
      scopeGroup: {
        findMany: vi.fn(async () => [])
      },
      scope: {
        findFirst: findScope
      },
      pluginInstance: {
        findFirst: findPlugin
      }
    };

    await expect(isPiwigoGalleryEligibleIdentity(
      'identity-1',
      db as unknown as PrismaClient,
      'bot-1',
      'bot-1'
    )).resolves.toBe(true);
    expect(db.waIdentity.findFirst).not.toHaveBeenCalled();
    expect(db.identityAccessRecord.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        runtimeBindingId: 'bot-1',
        identityId: 'identity-1',
        active: true,
        sourceKind: {
          in: [
            KnownAccessSourceKind.MANAGED_GROUP_ADMIN,
            KnownAccessSourceKind.MANAGED_GROUP_MEMBER
          ]
        },
        group: {
          is: {
            runtimeBindingId: 'bot-1',
            enrollmentStatus: EnrollmentStatus.ENROLLED
          }
        }
      })
    }));
    expect(findScope).toHaveBeenLastCalledWith({
      where: {
        id: 'global-scope',
        whatsAppAccountId: 'bot-1'
      },
      select: {
        id: true,
        parentScopeId: true,
        whatsAppAccountId: true
      }
    });
    expect(findPlugin).toHaveBeenCalledWith({
      where: {
        pluginId: PIWIGO_GALLERY_PLUGIN_ID,
        enabled: true,
        scopeId: { in: ['global-scope', 'group-scope'] },
        scope: { whatsAppAccountId: 'bot-1' }
      },
      select: { id: true }
    });
  });

  it('rejects identities without a Piwigo-enabled managed group', async () => {
    const db = {
      waIdentity: {
        findFirst: vi.fn(async () => ({ id: 'identity-1' }))
      },
      identityAccessRecord: {
        findMany: vi.fn(async () => [{
          group: {
            id: 'group-1',
            chatId: 'team@g.us'
          }
        }])
      },
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'team@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          managementMode: ManagementMode.ASSIST,
          communityMetadata: null,
          scopes: [{ id: 'scope-group-1', scopeId: 'group-scope' }]
        }))
      },
      scopeGroup: {
        findMany: vi.fn(async () => [])
      },
      scope: {
        findFirst: vi.fn(async () => ({
          id: 'group-scope',
          parentScopeId: null,
          whatsAppAccountId: 'bot-1'
        }))
      },
      pluginInstance: {
        findFirst: vi.fn(async () => null)
      }
    };

    await expect(isPiwigoGalleryEligibleIdentity(
      'identity-1',
      db as unknown as PrismaClient,
      'bot-1'
    )).resolves.toBe(false);
    await expect(assertPiwigoGalleryEligibleIdentity(
      'identity-1',
      db as unknown as PrismaClient,
      'bot-1'
    ))
      .rejects.toThrow('WhatsApp identity is not a member of a Piwigo-enabled group.');
  });
});

function galleryConnectionDefaults() {
  return {
    piwigoBaseUrl: 'https://gallery.example',
    topomareOidcIssuer: 'https://id.example/realms/topomare',
    topomareWabpProviderNamespace: 'wabp-production',
    topomarePiwigoProviderNamespace: 'piwigo-production',
    serviceOidcClientId: 'topomare-wabp-gallery-service',
    serviceOidcClientSecret: '0123456789abcdef'
  };
}
