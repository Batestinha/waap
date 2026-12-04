import { describe, expect, it } from 'vitest';
import {
  NATIVE_CONTROL_CATALOG,
  assertNativeControlTargetsExcludeBot,
  implementedNativeControlIds,
  nativeControlById,
  nativeControlAvailability,
  nativeControlRoleSnapshot,
  nativeControlStates,
  nativeControlTargetKind,
  parseNativeControlValue,
  resolveNativeControlIdentitySnapshot
} from '../src/platform/whatsappControls/nativeControls';
import type { GroupCapabilities, GroupMetadataSnapshot, GroupParticipant } from '../src/platform/transport/transportTypes';
import { identityAddressResolution } from './identityAddressTestDouble';

describe('native WhatsApp controls', () => {
  it('catalogs the full group and community surface with implemented controls marked', () => {
    const ids = NATIVE_CONTROL_CATALOG.map((control) => control.id);

    expect(ids).toContain('community.owner.transfer');
    expect(ids).toContain('community.dismantle');
    expect(ids).toContain('community.groupVisibility');
    expect(ids).toContain('group.disappearingMessages');
    expect(ids).toContain('group.advancedChatPrivacy');
    expect(ids).toContain('group.dismantle');
    expect(implementedNativeControlIds()).toEqual(expect.arrayContaining([
      'group.subject',
      'group.members.add',
      'group.sendMessagesPermission',
      'group.memberAddPermission',
      'group.icon',
      'group.inviteLink.view',
      'group.joinApproval',
      'group.messageHistoryOnAdd',
      'group.disappearingMessages',
      'group.sendForAdminReview',
      'community.icon',
      'community.members.add',
      'community.members.remove',
      'community.groupCreatePermission',
      'community.generalChat.admins',
      'community.dismantle'
    ]));
  });

  it('does not default absent hidden visibility to visible or grant a child admin parent powers', () => {
    const identity = {
      botIdentityId: 'bot', contacts: [], ownerIdentityIds: [], resolutionErrors: [],
      participants: [{ identityId: 'bot', wid: 'bot@lid', isBot: true, isAdmin: true, isSuperAdmin: false }]
    };
    const input = {
      targetKind: 'community_child' as const,
      metadata: { chatId: 'child@g.us', linkedParent: 'community@g.us', source: 'whatsmeow.GetGroupInfo' as const, metadataKeys: [], raw: { isIncognito: true } },
      identity
    };
    const current = nativeControlStates(input).controls;
    expect(current.find(state => state.descriptor.id === 'community.groupVisibility')?.currentValue).toBeUndefined();
    expect(current.find(state => state.descriptor.id === 'community.groups.unlink')?.availability.enabled).toBe(false);
    const parentAdmin = nativeControlStates({
      ...input, parentRole: 'admin', metadata: { ...input.metadata, isHidden: true }
    }).controls;
    expect(parentAdmin.find(state => state.descriptor.id === 'community.groupVisibility')?.currentValue).toBe('hidden');
    expect(parentAdmin.find(state => state.descriptor.id === 'community.groups.unlink')?.availability.enabled).toBe(true);
  });

  it('requires confirmation before adding recipients or sharing history', () => {
    for (const id of ['community.members.add', 'group.members.add', 'group.messageHistoryOnAdd']) {
      expect(nativeControlById(id)?.dangerous, id).toBe(true);
    }
  });

  it('does not advertise rejected community member-add permissions as implemented', () => {
    expect(implementedNativeControlIds()).not.toContain('community.memberAddPermission');
    expect(nativeControlById('community.memberAddPermission')?.unsupportedReason).toContain('WhatsApp currently rejects');
    expect(implementedNativeControlIds()).toContain('group.memberAddPermission');
  });

  it('keeps native invite, join-approval and disappearing controls available without Web', () => {
    for (const id of ['community.inviteLink.reset', 'group.inviteLink.reset', 'group.joinApproval',
      'community.generalChat.joinApproval', 'group.disappearingMessages', 'group.sendForAdminReview',
      'community.groupCreatePermission', 'community.memberAddPermission']) {
      expect(nativeControlById(id)?.privateProbeId, id).toBeUndefined();
    }
  });

  it('declares member option eligibility for every member-selector control', () => {
    const memberControls = NATIVE_CONTROL_CATALOG
      .filter((control) => control.mutationKind === 'members')
      .filter((control) => control.id !== 'community.groups.attachExisting');

    expect(memberControls.map((control) => control.id)).toEqual(expect.arrayContaining([
      'community.childGroups.create',
      'community.members.add',
      'community.members.remove',
      'community.admins.promote',
      'community.admins.dismiss',
      'community.owner.transfer',
      'community.generalChat.admins',
      'group.members.add',
      'group.members.remove',
      'group.messageHistoryOnAdd',
      'group.admins.promote',
      'group.admins.dismiss'
    ]));
    for (const control of memberControls) {
      expect(control.memberOptionRules?.length, control.id).toBeGreaterThan(0);
    }
    expect(nativeControlById('group.members.add')?.memberOptionRules).toEqual([
      { path: '', eligibility: 'known-non-participants' }
    ]);
    expect(nativeControlById('community.childGroups.create')?.memberOptionRules).toEqual([
      { path: 'creatorParticipantIdentityId', eligibility: 'participants', value: 'identity_id' },
      { path: 'participantWids', eligibility: 'participants' }
    ]);
    expect(nativeControlById('group.members.remove')?.memberOptionRules).toEqual([
      { path: '', eligibility: 'participants' }
    ]);
    expect(nativeControlById('group.admins.promote')?.memberOptionRules).toEqual([
      { path: '', eligibility: 'non-admin-participants' }
    ]);
    expect(nativeControlById('group.admins.dismiss')?.memberOptionRules).toEqual([
      { path: '', eligibility: 'admin-participants' }
    ]);
    expect(nativeControlById('community.generalChat.admins')?.memberOptionRules).toEqual(expect.arrayContaining([
      { path: 'participantWids', eligibility: 'non-admin-participants', when: { path: 'operation', equals: 'promote' } },
      { path: 'participantWids', eligibility: 'admin-participants', when: { path: 'operation', equals: 'dismiss' } }
    ]));
  });

  it('disables owner-only controls for community admins that are not owners', () => {
    const role = nativeControlRoleSnapshot({
      targetKind: 'community',
      identity: identitySnapshot([participant('bot@c.us', true, false)]),
      capabilities: capabilities()
    });
    const descriptor = nativeControlById('community.dismantle');

    expect(descriptor).toBeDefined();
    expect(nativeControlAvailability(descriptor!, {
      targetKind: 'community',
      role,
      capabilities: capabilities()
    })).toMatchObject({
      visible: true,
      enabled: false,
      reason: 'Bot is not the community owner.'
    });
  });

  it('enables owner-only controls when super-admin evidence is present', () => {
    const role = nativeControlRoleSnapshot({
      targetKind: 'community',
      identity: identitySnapshot([participant('bot@c.us', true, true)]),
      capabilities: capabilities()
    });
    const descriptor = nativeControlById('community.dismantle');

    expect(nativeControlAvailability(descriptor!, {
      targetKind: 'community',
      role,
      capabilities: capabilities()
    })).toMatchObject({
      visible: true,
      enabled: true
    });
  });

  it('infers bot membership and community ownership across PN/LID aliases by stable identity', async () => {
    const identities = identityResolver({
      '351999000101@c.us': 'identity:bot',
      '100000000000001@lid': 'identity:bot'
    });
    const identity = await resolveNativeControlIdentitySnapshot({
      botWid: '351999000101@c.us',
      participants: [participant('100000000000001@lid', true, false)],
      metadata: {
        chatId: 'community@g.us',
        isCommunity: true,
        metadataKeys: [],
        source: 'whatsmeow.GetGroupInfo',
        raw: { ownerWid: '100000000000001@lid' }
      },
      identities
    });

    expect(identity.participants).toEqual([
      expect.objectContaining({
        wid: '100000000000001@lid',
        identityId: 'identity:bot',
        isBot: true
      })
    ]);
    expect(nativeControlRoleSnapshot({
      targetKind: 'community',
      identity,
      capabilities: capabilities()
    })).toMatchObject({
      botIdentityId: 'identity:bot',
      botIsMember: true,
      botGroupRole: 'admin',
      botCommunityRole: 'owner'
    });
  });

  it('projects and deduplicates known contacts by stable identity while omitting unresolved contacts', async () => {
    const resolved = identityResolver({
      '351911111111@c.us': 'identity:alex',
      '100000000000001@lid': 'identity:alex'
    });
    const identity = await resolveNativeControlIdentitySnapshot({
      contacts: [
        { wid: '351911111111@c.us', displayName: 'Alex Ramos' },
        { wid: '100000000000001@lid', displayName: 'Alex Ramos' },
        { wid: '351933333333@c.us', displayName: 'Unresolved' }
      ],
      identities: {
        resolveStableIdentity: async (wid: string) => {
          if (wid === '351933333333@c.us') {
            throw new Error('not mapped');
          }
          return resolved.resolveStableIdentity(wid);
        }
      }
    });

    expect(identity.contacts).toEqual([{
      wid: '100000000000001@lid',
      identityId: 'identity:alex',
      displayName: 'Alex Ramos'
    }]);
    expect(identity.resolutionErrors).toContainEqual(
      expect.stringContaining('contact 351933333333@c.us')
    );
  });

  it('rejects destructive targeting of the bot through any authoritative alias', async () => {
    const identities = identityResolver({
      '351999000101@c.us': 'identity:bot',
      '100000000000001@lid': 'identity:bot',
      '351911111111@c.us': 'identity:member'
    });

    await expect(assertNativeControlTargetsExcludeBot({
      targetWids: ['100000000000001@lid'],
      botIdentityId: 'identity:bot',
      identities
    })).rejects.toThrow('Refusing to target the bot account');
    await expect(assertNativeControlTargetsExcludeBot({
      targetWids: ['351911111111@c.us'],
      botIdentityId: 'identity:bot',
      identities
    })).resolves.toBeUndefined();
    await expect(assertNativeControlTargetsExcludeBot({
      targetWids: ['351911111111@c.us'],
      botIdentityId: undefined,
      identities
    })).rejects.toThrow('Authoritative bot identity is unavailable');
  });

  it('fails role inference closed when capabilities claim admin but no stable bot participant exists', () => {
    expect(nativeControlRoleSnapshot({
      targetKind: 'community',
      identity: {
        botIdentityId: 'identity:bot',
        participants: [],
        contacts: [],
        ownerIdentityIds: [],
        resolutionErrors: []
      },
      capabilities: capabilities()
    })).toMatchObject({
      botIsMember: false,
      botGroupRole: 'none',
      botCommunityRole: 'none'
    });
  });

  it('filters controls by target kind and reports unsupported experimental controls', () => {
    const metadata: GroupMetadataSnapshot = {
      chatId: 'group@g.us',
      isCommunity: true,
      metadataKeys: [],
      source: 'chat.groupMetadata'
    };
    const states = nativeControlStates({
      targetKind: 'community',
      metadata,
      identity: identitySnapshot([participant('bot@c.us', true, true)]),
      capabilities: capabilities()
    });

    expect(states.controls.some((state) => state.descriptor.id === 'group.subject')).toBe(false);
    expect(states.controls.find((state) => state.descriptor.id === 'community.owner.transfer')).toMatchObject({
      availability: {
        visible: true,
        enabled: false
      }
    });
  });

  it('gates private-backed controls on probe health', () => {
    const role = nativeControlRoleSnapshot({
      targetKind: 'group',
      identity: identitySnapshot([participant('bot@c.us', true, false)]),
      capabilities: capabilities()
    });
    const descriptor = nativeControlById('group.messageHistoryOnAdd');

    expect(nativeControlAvailability(descriptor!, {
      targetKind: 'group',
      role,
      capabilities: capabilities(),
      targetFeatures: { groupHistoryBundleSend: true },
      privateProbeStatuses: [{
        id: 'group.historyBundle.check',
        risk: 'mutation',
        modules: ['WAWebGroupHistoryGating'],
        fallback: 'unsupported',
        status: 'degraded',
        detail: 'WWebJS.getChat is unavailable.',
        lastCheckedAt: '2026-07-03T00:00:00.000Z'
      }]
    })).toMatchObject({
      visible: true,
      enabled: false,
      reason: 'Private WhatsApp Web probe group.historyBundle.check is degraded: WWebJS.getChat is unavailable.'
    });

    expect(nativeControlAvailability(descriptor!, {
      targetKind: 'group',
      role,
      capabilities: capabilities(),
      targetFeatures: { groupHistoryBundleSend: true },
      privateProbeStatuses: [{
        id: 'group.historyBundle.check',
        risk: 'mutation',
        modules: ['WAWebGroupHistoryGating'],
        fallback: 'unsupported',
        status: 'available',
        lastCheckedAt: '2026-07-03T00:00:00.000Z'
      }]
    })).toMatchObject({
      visible: true,
      enabled: true
    });
  });

  it('disables add-with-history when the target group history sender gate is off', () => {
    const role = nativeControlRoleSnapshot({
      targetKind: 'group',
      identity: identitySnapshot([participant('bot@c.us', true, false)]),
      capabilities: capabilities()
    });
    const descriptor = nativeControlById('group.messageHistoryOnAdd');

    expect(nativeControlAvailability(descriptor!, {
      targetKind: 'group',
      role,
      capabilities: capabilities(),
      targetFeatures: {
        groupHistoryBundleSend: false
      },
      privateProbeStatuses: [{
        id: 'group.historyBundle.check',
        risk: 'mutation',
        modules: ['WAWebSendHistoryBundleAction'],
        fallback: 'unsupported',
        status: 'available',
        lastCheckedAt: '2026-07-03T00:00:00.000Z'
      }]
    })).toMatchObject({
      visible: true,
      enabled: false,
      reason: 'WhatsApp group-history sender is not enabled for this chat.'
    });

    expect(nativeControlAvailability(descriptor!, {
      targetKind: 'group',
      role,
      capabilities: capabilities(),
      privateProbeStatuses: [{
        id: 'group.historyBundle.check',
        risk: 'mutation',
        modules: ['WAWebSendHistoryBundleAction'],
        fallback: 'unsupported',
        status: 'available',
        lastCheckedAt: '2026-07-03T00:00:00.000Z'
      }]
    })).toMatchObject({
      visible: true,
      enabled: false,
      reason: 'WhatsApp group-history sender availability is unavailable for this chat.'
    });
  });

  it('derives current control values from WhatsApp metadata fields', () => {
    const metadata: GroupMetadataSnapshot = {
      chatId: 'group@g.us',
      isCommunity: false,
      metadataKeys: [],
      source: 'chat.groupMetadata',
      raw: {
        announce: true,
        restrict: false,
        memberAddMode: 'admin_add',
        memberLinkMode: 'all_member_link',
        membershipApprovalMode: true,
        ephemeralDuration: 604800,
        reportToAdminMode: false
      }
    };
    const states = nativeControlStates({
      targetKind: 'group',
      metadata,
      identity: identitySnapshot([participant('bot@c.us', true, false)]),
      capabilities: capabilities()
    });
    const values = new Map(states.controls.map((state) => [state.descriptor.id, state.currentValue]));

    expect(values.get('group.sendMessagesPermission')).toBe('admins_only');
    expect(values.get('group.infoEditPermission')).toBe('all_members');
    expect(values.get('group.memberAddPermission')).toBe('admins_only');
    expect(values.get('group.inviteLinkPermission')).toBe('all_members');
    expect(values.get('group.joinApproval')).toBe(true);
    expect(values.get('group.disappearingMessages')).toBe('7d');
    expect(values.get('group.sendForAdminReview')).toBe(false);
  });

  it('reads native metadata without replacing false settings with stale Web values', () => {
    const states = nativeControlStates({
      targetKind: 'group',
      metadata: { chatId: 'group@g.us', metadataKeys: [], source: 'whatsmeow.GetGroupInfo', raw: {
        isAnnounce: false, announce: true, isLocked: true, restrict: false,
        joinApprovalRequired: false, membershipApprovalMode: true,
        disappearingTimer: 86400, ephemeralDuration: 0, description: 'Native description'
      } },
      identity: identitySnapshot([participant('bot@c.us', true, false)]),
      capabilities: capabilities()
    });
    const values = new Map(states.controls.map(state => [state.descriptor.id, state.currentValue]));
    expect(values.get('group.sendMessagesPermission')).toBe('all_members');
    expect(values.get('group.infoEditPermission')).toBe('admins_only');
    expect(values.get('group.joinApproval')).toBe(false);
    expect(values.get('group.disappearingMessages')).toBe('24h');
    expect(values.get('group.description')).toBe('Native description');
  });

  it('classifies general chats before ordinary community children', () => {
    expect(nativeControlTargetKind({
      chatId: 'general@g.us',
      linkedParent: 'community@g.us',
      metadataKeys: [],
      source: 'chat.groupMetadata',
      raw: {
        generalSubgroup: true
      }
    })).toBe('general_chat');
  });

  it('validates native control values from catalog schemas', () => {
    const descriptor = nativeControlById('group.sendMessagesPermission');
    const iconDescriptor = nativeControlById('group.icon');
    const historyDescriptor = nativeControlById('group.messageHistoryOnAdd');

    expect(parseNativeControlValue(descriptor!, 'admins_only')).toBe('admins_only');
    expect(() => parseNativeControlValue(descriptor!, 'owner_only')).toThrow();
    expect(parseNativeControlValue(iconDescriptor!, { imagePath: '/tmp/icon.png', remove: false })).toMatchObject({
      imagePath: '/tmp/icon.png',
      remove: false
    });
    expect(parseNativeControlValue(historyDescriptor!, {
      participantWids: ['user@c.us'],
      selectedMessageCount: '50',
      autoSendInviteV4: true
    })).toMatchObject({
      participantWids: ['user@c.us'],
      selectedMessageCount: '50',
      autoSendInviteV4: true
    });
  });
});

function participant(wid: string, isAdmin: boolean, isSuperAdmin: boolean): GroupParticipant {
  return { wid, isAdmin, isSuperAdmin };
}

function identitySnapshot(participants: GroupParticipant[]) {
  return {
    botIdentityId: 'identity:bot',
    participants: participants.map((entry) => ({
      ...entry,
      identityId: entry.wid === 'bot@c.us' ? 'identity:bot' : `identity:${entry.wid}`,
      isBot: entry.wid === 'bot@c.us'
    })),
    contacts: [],
    ownerIdentityIds: [],
    resolutionErrors: []
  };
}

function identityResolver(identityIds: Record<string, string>) {
  return {
    resolveStableIdentity: async (wid: string) => {
      const identityId = identityIds[wid] ?? `identity:${wid}`;
      const aliases = Object.entries(identityIds)
        .filter(([, identityId]) => identityId === (identityIds[wid] ?? `identity:${wid}`))
        .map(([alias]) => alias);
      return identityAddressResolution(
        wid,
        aliases,
        aliases.find((alias) => alias.endsWith('@lid')) ?? wid,
        undefined,
        identityId
      );
    }
  };
}

function capabilities(): GroupCapabilities {
  return {
    botIsMember: true,
    botIsAdmin: true,
    botIsSuperAdmin: false,
    canSend: true,
    canChangeInfo: true,
    canAddMembers: true,
    canRemoveMembers: true,
    canPromoteDemote: true,
    canDeleteMessages: true,
    canApproveMembers: true,
    canManageInvite: true,
    canSetSubject: true,
    canSetDescription: true
  };
}
