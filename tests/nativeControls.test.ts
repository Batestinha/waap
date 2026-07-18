import { describe, expect, it } from 'vitest';
import {
  NATIVE_CONTROL_CATALOG,
  implementedNativeControlIds,
  nativeControlById,
  nativeControlAvailability,
  nativeControlRoleSnapshot,
  nativeControlStates,
  nativeControlTargetKind,
  parseNativeControlValue
} from '../src/platform/whatsappControls/nativeControls';
import type { GroupCapabilities, GroupMetadataSnapshot, GroupParticipant } from '../src/platform/transport/transportTypes';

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
      'community.memberAddPermission',
      'community.generalChat.admins',
      'community.dismantle'
    ]));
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
      { path: 'participantWids', eligibility: 'known-non-participants' }
    ]);
    expect(nativeControlById('community.groupCreatePermission')?.privateProbeId).toBe('community.groupCreatePermission.set');
    expect(nativeControlById('community.memberAddPermission')?.privateProbeId).toBe('community.memberAddPermission.set');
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
      botWid: 'bot@c.us',
      participants: [participant('bot@c.us', true, false)],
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
      botWid: 'bot@c.us',
      participants: [participant('bot@c.us', true, true)],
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
      botWid: 'bot@c.us',
      participants: [participant('bot@c.us', true, true)],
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
      botWid: 'bot@c.us',
      participants: [participant('bot@c.us', true, false)],
      capabilities: capabilities()
    });
    const descriptor = nativeControlById('group.joinApproval');

    expect(nativeControlAvailability(descriptor!, {
      targetKind: 'group',
      role,
      capabilities: capabilities(),
      privateProbeStatuses: [{
        id: 'group.property.set',
        risk: 'mutation',
        modules: ['WAWebSetPropertyGroupAction'],
        fallback: 'unsupported',
        status: 'degraded',
        detail: 'WWebJS.getChat is unavailable.',
        lastCheckedAt: '2026-07-03T00:00:00.000Z'
      }]
    })).toMatchObject({
      visible: true,
      enabled: false,
      reason: 'Private WhatsApp Web probe group.property.set is degraded: WWebJS.getChat is unavailable.'
    });

    expect(nativeControlAvailability(descriptor!, {
      targetKind: 'group',
      role,
      capabilities: capabilities(),
      privateProbeStatuses: [{
        id: 'group.property.set',
        risk: 'mutation',
        modules: ['WAWebSetPropertyGroupAction'],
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
      botWid: 'bot@c.us',
      participants: [participant('bot@c.us', true, false)],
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
        id: 'group.historyBundle.send',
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
        membershipApprovalMode: true,
        ephemeralDuration: 604800,
        reportToAdminMode: false
      }
    };
    const states = nativeControlStates({
      targetKind: 'group',
      metadata,
      botWid: 'bot@c.us',
      participants: [participant('bot@c.us', true, false)],
      capabilities: capabilities()
    });
    const values = new Map(states.controls.map((state) => [state.descriptor.id, state.currentValue]));

    expect(values.get('group.sendMessagesPermission')).toBe('admins_only');
    expect(values.get('group.infoEditPermission')).toBe('all_members');
    expect(values.get('group.memberAddPermission')).toBe('admins_only');
    expect(values.get('group.joinApproval')).toBe(true);
    expect(values.get('group.disappearingMessages')).toBe('7d');
    expect(values.get('group.sendForAdminReview')).toBe(false);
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
