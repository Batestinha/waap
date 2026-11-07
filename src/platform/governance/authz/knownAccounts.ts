import type { KnownAccountType } from '../../../../packages/plugin-sdk/src/access-types';
export type { KnownAccountType } from '../../../../packages/plugin-sdk/src/access-types';
import { KnownAccessSourceKind, type PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';
import type { TransportAdapter } from '../../transport/transportTypes';
import { IdentityAddressService } from '../../identity/identityAddressService';
import { IdentityAccessService, type AccessPlane } from './accessPlanes';
import { ContactCacheService } from './contactCache';
import { resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../../tenancy/accountTenant';



export interface KnownAccountClassification {
  known: boolean;
  type?: KnownAccountType | undefined;
  accessPlanes: AccessPlane[];
}

export class KnownAccountService {
  private readonly contacts: ContactCacheService;
  private readonly access: IdentityAccessService;
  private readonly identityAddresses: IdentityAddressService;

  constructor(
    private readonly db: PrismaClient = prisma,
    access?: IdentityAccessService,
    contacts: ContactCacheService | undefined = undefined,
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId)
  ) {
    this.contacts = contacts ?? new ContactCacheService(db,whatsAppAccountId);
    this.access = access ?? new IdentityAccessService(db, whatsAppAccountId, this.runtimeBindingId);
    this.identityAddresses = new IdentityAddressService(db);
  }

  async classify(input: {
    wid: string;
    transport?: TransportAdapter | undefined;
    scopeId?: string | undefined;
    groupId?: string | undefined;
  }): Promise<KnownAccountClassification> {
    const accessPlanes = await this.access.getAccessPlanes({
      wid: input.wid,
      scopeId: input.scopeId,
      groupId: input.groupId
    });

    if (accessPlanes.includes('bot_admin')) {
      return { known: true, type: 'bot_admin', accessPlanes };
    }

    if (accessPlanes.includes('group_admin') || accessPlanes.includes('group_member')) {
      return { known: true, type: 'bot_group', accessPlanes };
    }

    if (await this.hasManagedGroupRecord(input.wid, input.groupId)) {
      return { known: true, type: 'bot_group', accessPlanes };
    }

    const address = await this.identityAddresses.resolve(input.wid);
    if (await this.contacts.isKnownContact(address.addressBookWid, input.transport)) {
      return { known: true, type: 'bot_contact', accessPlanes: [] };
    }

    return { known: false, accessPlanes: [] };
  }

  async classifyIdentity(input: {
    identityId: string;
    transport?: TransportAdapter | undefined;
    scopeId?: string | undefined;
    groupId?: string | undefined;
  }): Promise<KnownAccountClassification> {
    const identityId = input.identityId.trim();
    if (!identityId) {
      return { known: false, accessPlanes: [] };
    }
    let address;
    try {
      address = await this.identityAddresses.resolveStableIdentityById(identityId);
    } catch {
      return { known: false, accessPlanes: [] };
    }
    const accessPlanes = await this.access.getAccessPlanesForIdentity({
      identityId,
      ...(input.scopeId ? { scopeId: input.scopeId } : {}),
      ...(input.groupId ? { groupId: input.groupId } : {})
    });
    if (accessPlanes.includes('bot_admin')) {
      return { known: true, type: 'bot_admin', accessPlanes };
    }
    if (accessPlanes.includes('group_admin') || accessPlanes.includes('group_member')) {
      return { known: true, type: 'bot_group', accessPlanes };
    }
    if (await this.hasManagedGroupRecordForIdentity(identityId, input.groupId)) {
      return { known: true, type: 'bot_group', accessPlanes };
    }
    if (await this.contacts.isKnownContact(address.addressBookWid, input.transport)) {
      return { known: true, type: 'bot_contact', accessPlanes: [] };
    }
    return { known: false, accessPlanes: [] };
  }

  private async hasManagedGroupRecord(wid: string, groupId?: string | undefined): Promise<boolean> {
    const identity = await this.identityAddresses.findByWid(wid);
    if (!identity) {
      return false;
    }

    return Boolean(
      await this.db.identityAccessRecord.findFirst({
        where: {
          runtimeBindingId: this.runtimeBindingId,
          identityId: identity.id,
          active: true,
          sourceKind: {
            in: [KnownAccessSourceKind.MANAGED_GROUP_ADMIN, KnownAccessSourceKind.MANAGED_GROUP_MEMBER]
          },
          ...(groupId ? { groupId } : {})
        }
      })
    );
  }

  private async hasManagedGroupRecordForIdentity(
    identityId: string,
    groupId?: string | undefined
  ): Promise<boolean> {
    return Boolean(await this.db.identityAccessRecord.findFirst({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        identityId,
        active: true,
        sourceKind: {
          in: [KnownAccessSourceKind.MANAGED_GROUP_ADMIN, KnownAccessSourceKind.MANAGED_GROUP_MEMBER]
        },
        ...(groupId ? { groupId } : {})
      }
    }));
  }
}
