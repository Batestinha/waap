import { describe, expect, it, vi } from 'vitest';
import {
  matchPrivateManagedTargets,
  privateManagedTargetSelection,
  PrivateManagedTargetResolver,
  selectPrivateManagedTargetArgs,
  selectPrivateManagedTargetPrefix,
  type PrivateManagedTarget
} from '../src/adminBot/router/privateManagedTargetResolver';
import { instructionTopicAvailable } from '../src/adminBot/router/helpAvailability';
import {
  explainManagedAssistantAccess,
  managedAssistantPermissionInput
} from '../.cache/official-plugin-tests/legacy-assistant/accessPolicy';
import { assistantManifest } from '../.cache/official-plugin-tests/legacy-assistant/manifest';

describe('PrivateManagedTargetResolver', () => {
  it('returns no targets for an actor with zero current managed groups', async () => {
    const resolver = resolverFixture([]).resolver;
    await expect(resolver.list({ actorIdentityId: 'identity-person' })).resolves.toEqual([]);
  });

  it('resolves one target by a multiword group name without a scope ID', async () => {
    const fixture = resolverFixture([
      group('group-family', 'family@g.us', 'Family Dinner', 'scope-family')
    ]);
    const targets = await fixture.resolver.list({ actorIdentityId: 'identity-person' });

    expect(targets).toHaveLength(1);
    expect(fixture.access.managedGroupTargetsForIdentityId).toHaveBeenCalledOnce();
    expect(fixture.access.managedGroupTargetsForIdentityId).toHaveBeenCalledWith('identity-person');
    expect(selectPrivateManagedTargetPrefix(targets, 'Family Dinner: what can I do?')).toMatchObject({
      kind: 'selected',
      target: { displayName: 'Family Dinner' },
      remainingText: 'what can I do?'
    });
    expect(selectPrivateManagedTargetArgs(targets, ['Family', 'Dinner', 'payload'], 0)).toMatchObject({
      kind: 'selected',
      target: { displayName: 'Family Dinner' },
      consumedArgs: 2
    });
  });

  it('collapses community children and accepts community or child display-name aliases', async () => {
    const fixture = resolverFixture([
      group('child-a', 'child-a@g.us', 'Announcements', 'scope-community', 'community@g.us'),
      group('child-b', 'child-b@g.us', 'Planning', 'scope-community', 'community@g.us'),
      group('community', 'community@g.us', 'Neighbourhood', 'scope-community'),
      group('team', 'team@g.us', 'Project Team', 'scope-team')
    ], ['child-a', 'child-b', 'team']);
    const targets = await fixture.resolver.list({
      actorIdentityId: 'identity-person',
      collapseCommunities: true
    });

    expect(targets.map((target) => target.displayName)).toEqual(['Neighbourhood', 'Project Team']);
    expect(matchPrivateManagedTargets(targets, 'Planning')).toMatchObject([
      { displayName: 'Neighbourhood' }
    ]);
    expect(selectPrivateManagedTargetPrefix(targets, 'Neighbourhood, upcoming events')).toMatchObject({
      kind: 'selected',
      target: { displayName: 'Neighbourhood' },
      remainingText: 'upcoming events'
    });
    expect(privateManagedTargetSelection(targets).choices.map((choice) => choice.label)).toEqual([
      'Neighbourhood',
      'Project Team'
    ]);
    expect(privateManagedTargetSelection(targets).choices.map((choice) => choice.label).join(' '))
      .not.toContain('@g.us');
  });

  it('lists every member group of a collapsed community and can prefer its parent as the target', async () => {
    const fixture = resolverFixture([
      group('event', 'event@g.us', "Bloco em 'Setor'", 'scope-community', 'community@g.us'),
      group('main', 'main@g.us', 'Topo & Maré - Principal', 'scope-community', 'community@g.us'),
      group('community', 'community@g.us', 'Topo & Maré', 'scope-community')
    ]);
    // Access lists sort by display name, so an event subgroup comes first.
    const sorted = await fixture.resolver.list({ actorIdentityId: 'identity-person', collapseCommunities: true });
    expect(sorted).toHaveLength(1);
    expect(sorted[0]).toMatchObject({ groupWid: 'event@g.us', displayName: 'Topo & Maré' });
    expect(sorted[0]!.memberGroups).toEqual([
      { groupId: 'event', groupWid: 'event@g.us', displayName: "Bloco em 'Setor'" },
      { groupId: 'main', groupWid: 'main@g.us', displayName: 'Topo & Maré - Principal' },
      { groupId: 'community', groupWid: 'community@g.us', displayName: 'Topo & Maré' }
    ]);
    const preferred = await fixture.resolver.list({ actorIdentityId: 'identity-person', collapseCommunities: true, preferCommunityParent: true });
    expect(preferred[0]).toMatchObject({ id: 'scope-community:community@g.us', groupId: 'community', groupWid: 'community@g.us' });
    expect(preferred[0]!.memberGroups).toHaveLength(3);
  });

  it('keeps exact child targets and qualifies their labels with the community name', async () => {
    const fixture = resolverFixture([
      group('child-a', 'child-a@g.us', 'Announcements', 'scope-community', 'community@g.us'),
      group('child-b', 'child-b@g.us', 'Planning', 'scope-community', 'community@g.us'),
      group('community', 'community@g.us', 'Neighbourhood', 'scope-community')
    ], ['child-a', 'child-b']);

    const targets = await fixture.resolver.list({
      actorIdentityId: 'identity-person',
      collapseCommunities: false,
      qualifyWithCommunity: true
    });

    expect(targets).toMatchObject([
      {
        id: 'scope-community:child-a@g.us',
        groupId: 'child-a',
        groupWid: 'child-a@g.us',
        displayName: 'Announcements — Neighbourhood'
      },
      {
        id: 'scope-community:child-b@g.us',
        groupId: 'child-b',
        groupWid: 'child-b@g.us',
        displayName: 'Planning — Neighbourhood'
      }
    ]);
    expect(privateManagedTargetSelection(targets).choices.map((choice) => choice.label)).toEqual([
      'Announcements — Neighbourhood',
      'Planning — Neighbourhood'
    ]);
  });

  it('keeps distinct effective scopes under one community and qualifies them with human subgroup names', async () => {
    const fixture = resolverFixture([
      group('child-alpha', 'child-alpha@g.us', 'Alpha Group', 'scope-alpha', 'community@g.us'),
      group('child-beta', 'child-beta@g.us', 'Beta Group', 'scope-beta', 'community@g.us'),
      group('community', 'community@g.us', 'Neighbourhood', 'scope-community')
    ], ['child-alpha', 'child-beta']);
    const targets = await fixture.resolver.list({
      actorIdentityId: 'identity-person',
      collapseCommunities: true
    });

    expect(targets.map((candidate) => candidate.id)).toEqual([
      'scope-alpha:community@g.us',
      'scope-beta:community@g.us'
    ]);
    expect(privateManagedTargetSelection(targets).choices).toEqual([
      { id: 'scope-alpha:community@g.us', label: 'Neighbourhood — Alpha Group', scopeId: 'scope-alpha' },
      { id: 'scope-beta:community@g.us', label: 'Neighbourhood — Beta Group', scopeId: 'scope-beta' }
    ]);
    expect(selectPrivateManagedTargetPrefix(targets, 'Neighbourhood — Beta Group: status')).toMatchObject({
      kind: 'selected',
      target: { scopeId: 'scope-beta' },
      remainingText: 'status'
    });
    expect(privateManagedTargetSelection(targets).choices.map((choice) => choice.label).join(' '))
      .not.toMatch(/scope-|@g\.us/);
  });

  it('uses readable scope names when one subgroup resolves to multiple effective scopes', async () => {
    const fixture = resolverFixture([
      group('child', 'child@g.us', 'Announcements', 'scope-alpha', 'community@g.us'),
      group('community', 'community@g.us', 'Neighbourhood', 'scope-community')
    ], ['child'], new Map([
      ['scope-alpha', 'Alpha Team'],
      ['scope-beta', 'Beta Team']
    ]));
    fixture.scopes.resolveGroupScopes.mockResolvedValue([
      {
        scopeId: 'scope-alpha',
        groupId: 'child',
        groupWid: 'child@g.us',
        groupDisplayName: 'Announcements',
        managementMode: 'MANAGE'
      },
      {
        scopeId: 'scope-beta',
        groupId: 'child',
        groupWid: 'child@g.us',
        groupDisplayName: 'Announcements',
        managementMode: 'MANAGE'
      }
    ]);

    const targets = await fixture.resolver.list({
      actorIdentityId: 'identity-person',
      collapseCommunities: true
    });
    expect(privateManagedTargetSelection(targets).choices.map((choice) => choice.label)).toEqual([
      'Neighbourhood — Alpha Team',
      'Neighbourhood — Beta Team'
    ]);
  });

  it('uses readable ordinals rather than raw IDs for duplicate names', () => {
    const targets = [target('scope-a', 'group-a', 'a@g.us', 'Team'), target('scope-b', 'group-b', 'b@g.us', 'Team')];
    expect(privateManagedTargetSelection(targets).choices).toEqual([
      { id: 'scope-a:a@g.us', label: 'Team (1)', scopeId: 'scope-a' },
      { id: 'scope-b:b@g.us', label: 'Team (2)', scopeId: 'scope-b' }
    ]);
    expect(selectPrivateManagedTargetPrefix(targets, 'Team (2): status')).toMatchObject({
      kind: 'selected',
      target: { scopeId: 'scope-b' },
      remainingText: 'status'
    });
  });

  it('filters disabled and unauthorized scope candidates before selection', async () => {
    const fixture = resolverFixture([
      group('alpha', 'alpha@g.us', 'Alpha', 'scope-alpha'),
      group('beta', 'beta@g.us', 'Beta', 'scope-beta')
    ]);
    const available = vi.fn(async (candidate: PrivateManagedTarget) => candidate.scopeId === 'scope-beta');
    const targets = await fixture.resolver.list({
      actorIdentityId: 'identity-person',
      pluginId: 'official.nl-assistant',
      enabledFor: async (_pluginId, scopeId) => scopeId !== 'scope-disabled',
      available
    });
    expect(targets.map((candidate) => candidate.displayName)).toEqual(['Beta']);
  });
});

describe('managed assistant access parity', () => {
  it('does not treat current membership alone as private assistant authorization by default', async () => {
    const explainPermission = vi.fn(async (input: {
      allowCurrentManagedGroupMember?: boolean | undefined;
    }) => ({
      allowed: input.allowCurrentManagedGroupMember === true,
      reasons: []
    }));
    const denied = await explainManagedAssistantAccess({
      actorIdentityId: 'identity-person',
      scopeId: 'scope-family',
      groupId: 'group-family',
      groupWid: 'family@g.us',
      config: { access: { allowScopeMemberMentions: false } },
      explainPermission
    });
    expect(denied.allowed).toBe(false);
    expect(explainPermission).toHaveBeenCalledWith(expect.objectContaining({
      requiresCurrentManagedGroupMembership: true
    }));
    expect(explainPermission).not.toHaveBeenCalledWith(expect.objectContaining({
      allowCurrentManagedGroupMember: true
    }));
  });

  it('uses the same configured member allowance for ingress and help discovery', async () => {
    const explainPermission = vi.fn(async (input: {
      allowCurrentManagedGroupMember?: boolean | undefined;
    }) => ({
      allowed: input.allowCurrentManagedGroupMember === true,
      reasons: []
    }));
    const allowed = await explainManagedAssistantAccess({
      actorIdentityId: 'identity-person',
      scopeId: 'scope-family',
      groupId: 'group-family',
      groupWid: 'family@g.us',
      config: { access: { allowScopeMemberMentions: true } },
      explainPermission
    });
    expect(allowed.allowed).toBe(true);
    expect(managedAssistantPermissionInput({
      actorIdentityId: 'identity-person',
      scopeId: 'scope-family',
      config: { access: { allowScopeMemberMentions: true } }
    })).toMatchObject({
      action: 'assistant.allowed',
      allowCurrentManagedGroupMember: true,
      requiresCurrentManagedGroupMembership: true,
      currentManagedGroupMembershipMode: 'effective_scope'
    });

    const hasCurrentManagedGroupMembership = vi.fn(async () => true);
    const baseAvailability = {
      surface: 'private' as const,
      knownType: 'bot_group' as const,
      accessPlanes: ['group_member' as const],
      actorIdentityId: 'identity-person',
      scopeId: 'scope-family',
      groupId: 'group-family',
      groupWid: 'family@g.us',
      catalog: {
        listManifests: () => [],
        enabledFor: async () => true,
        configFor: async () => ({
          enabled: true,
          access: { allowScopeMemberMentions: true }
        })
      },
      explainPermission,
      hasCurrentManagedGroupMembership
    };
    const askTopic = assistantManifest.help?.topics?.find((topic) => topic.topicId === 'ask-assistant');
    expect(askTopic?.availability).toMatchObject({
      requiresCurrentManagedGroupMembership: true,
      currentManagedGroupMembershipMode: 'effective_scope',
      allowCurrentManagedGroupMemberConfigPath: 'access.allowScopeMemberMentions'
    });
    await expect(instructionTopicAvailable(
      askTopic?.availability,
      'official.nl-assistant',
      baseAvailability
    )).resolves.toBe(true);
    expect(hasCurrentManagedGroupMembership).toHaveBeenCalledWith(expect.objectContaining({
      actorIdentityId: 'identity-person',
      scopeId: 'scope-family',
      mode: 'effective_scope'
    }));
    await expect(instructionTopicAvailable(askTopic?.availability, 'official.nl-assistant', {
      ...baseAvailability,
      catalog: {
        ...baseAvailability.catalog,
        configFor: async () => ({
          enabled: true,
          access: { allowScopeMemberMentions: false }
        })
      }
    })).resolves.toBe(false);
  });

  it('fails closed when the permission service is unavailable', async () => {
    await expect(explainManagedAssistantAccess({
      actorIdentityId: 'identity-person',
      scopeId: 'scope-family',
      config: { access: { allowScopeMemberMentions: true } }
    })).resolves.toEqual({
      allowed: false,
      reasons: ['Permission explanation is unavailable.']
    });
  });
});

interface GroupFixture {
  id: string;
  chatId: string;
  displayName: string;
  scopeId: string;
  linkedParentChatId?: string | undefined;
}

function resolverFixture(
  groups: GroupFixture[],
  accessibleIds = groups.map((candidate) => candidate.id),
  scopeNames = new Map<string, string>()
) {
  const byChatId = new Map(groups.map((candidate) => [candidate.chatId, candidate]));
  const db = {
    unit: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const name = scopeNames.get(where.id);
        return name ? { name } : null;
      })
    },
    groupRegistry: {
      findUnique: vi.fn(async ({ where }: { where: { runtimeBindingId_chatId: { chatId: string } } }) => {
        const candidate = byChatId.get(where.runtimeBindingId_chatId.chatId);
        return candidate ? {
          id: candidate.id,
          chatId: candidate.chatId,
          displayName: candidate.displayName,
          communityMetadata: candidate.linkedParentChatId
            ? { linkedParentChatId: candidate.linkedParentChatId }
            : null
        } : null;
      })
    }
  };
  const access = {
    managedGroupTargetsForIdentityId: vi.fn(async () => groups
      .filter((candidate) => accessibleIds.includes(candidate.id))
      .map((candidate) => ({
        groupId: candidate.id,
        groupWid: candidate.chatId,
        displayName: candidate.displayName
      })))
  };
  const scopes = {
    resolveGroupScopes: vi.fn(async (groupWid: string) => {
      const candidate = byChatId.get(groupWid);
      return candidate ? [{
        scopeId: candidate.scopeId,
        groupId: candidate.id,
        groupWid: candidate.chatId,
        groupDisplayName: candidate.displayName,
        managementMode: 'MANAGE' as const
      }] : [];
    })
  };
  return {
    resolver: new PrivateManagedTargetResolver(db as never, access, scopes, 'runtime-1'),
    db,
    access,
    scopes
  };
}

function group(
  id: string,
  chatId: string,
  displayName: string,
  scopeId: string,
  linkedParentChatId?: string
): GroupFixture {
  return { id, chatId, displayName, scopeId, ...(linkedParentChatId ? { linkedParentChatId } : {}) };
}

function target(scopeId: string, groupId: string, groupWid: string, displayName: string): PrivateManagedTarget {
  return {
    id: `${scopeId}:${groupWid}`,
    scopeId,
    groupId,
    groupWid,
    managementMode: 'MANAGE',
    displayName,
    matchNames: [displayName],
    internalMatchIds: [scopeId, groupId, groupWid]
  };
}
