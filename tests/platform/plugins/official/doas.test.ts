import { createHash } from 'node:crypto';
import { EnrollmentStatus } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { planDoasActions } from '../../../../src/plugins/official/doas/actionPlanner';
import { registerDoasAssistantTools } from '../../../../src/plugins/official/doas/assistantTools';
import { DOAS_ACTIONS, DOAS_COMMAND_METADATA } from '../../../../src/plugins/official/doas/commands';
import { parseDoasConfig } from '../../../../src/plugins/official/doas/config';
import { doasPlugin } from '../../../../src/plugins/official/doas';
import { doasManifest } from '../../../../src/plugins/official/doas/manifest';
import {
  publishDoasPrivatePoll,
  publishDoasPoll,
  registerDoasServices
} from '../../../../src/plugins/official/doas/service';
import {
  DOAS_PRIVATE_POLL_PUBLISH_METHOD,
  DOAS_PRIVATE_POLL_PUBLISH_TIMEOUT_MS,
  DOAS_PRIVATE_POLL_RECONCILE_METHOD,
  DOAS_PRIVATE_POLL_RECONCILE_TIMEOUT_MS,
  DOAS_PRIVATE_POLL_RELEASE_METHOD,
  DOAS_PRIVATE_POLL_RELEASE_TIMEOUT_MS,
  DOAS_PRIVATE_POLL_SENDS_PER_MINUTE,
  DOAS_PRIVATE_POLL_SERVICE_ID,
  DOAS_POLL_IDEMPOTENCY_KEY_MAX_BYTES,
  DOAS_POLL_PUBLISH_METHOD,
  DOAS_POLL_PUBLISH_TIMEOUT_MS,
  DOAS_POLL_RECONCILE_METHOD,
  DOAS_POLL_RECONCILE_TIMEOUT_MS,
  doasPollPublishInputSchema,
  doasPrivatePollPublishInputSchema
} from '../../../../src/plugins/official/doas/serviceApi';
import { resolveDoasFanoutTargets } from '../../../../src/plugins/official/doas/targetResolver';
import { validatePluginManifest } from '../../../../src/platform/pluginRuntime/manifest';
import { PluginServiceRegistry } from '../../../../src/platform/pluginRuntime/runtime/pluginServiceRegistry';
import { logger } from '../../../../src/platform/logging/logger';
import { MockTransportAdapter } from '../../../support/transportTypes';
import { commandHarness } from './testUtils';
import { filterAvailableHelpCommands } from '../../../../src/adminBot/router/helpAvailability';
import { IdentityAddressTestDouble, identityAddressResolution } from '../../../identityAddressTestDouble';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';

describe('official.doas', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('validates its manifest and default config', () => {
    expect(() => validatePluginManifest(doasManifest)).not.toThrow();
    expect(doasManifest.version).toBe('0.4.0');
    expect(doasManifest.services?.find(
      (service) => service.serviceId === 'official.doas.poll.v1'
    )?.methods).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'publish', access: 'mutation' }),
      expect.objectContaining({ name: 'reconcilePoll', access: 'read', availability: 'installed' })
    ]));
    expect(doasManifest.services?.find(
      (service) => service.serviceId === DOAS_PRIVATE_POLL_SERVICE_ID
    )?.methods).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'publish', access: 'mutation' }),
      expect.objectContaining({ name: 'reconcilePoll', access: 'read', availability: 'installed' }),
      expect.objectContaining({ name: 'releasePoll', access: 'mutation' })
    ]));
    expect(parseDoasConfig({})).toMatchObject({
      enabled: false,
      requireConfirmForHighRisk: true,
      fanout: {
        enabled: false,
        requireExplicitFlag: true,
        maxTargets: 25,
        includeParentByDefault: false
      }
    });
  });

  it('keeps declared and registered poll service deadlines aligned', () => {
    const declared = doasManifest.services
      ?.find((service) => service.serviceId === 'official.doas.poll.v1')
      ?.methods;
    const registrations = registerDoasServices({
      platform: { transport: new MockTransportAdapter() },
      audit: { record: vi.fn().mockResolvedValue(undefined) },
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({ enabled: true }),
      coveredGroupsForScope: vi.fn().mockResolvedValue([])
    } as never);
    const registered = registrations[0]?.methods;
    const registeredPrivate = registrations[1]?.methods;

    expect(declared).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: DOAS_POLL_PUBLISH_METHOD,
        timeoutMs: DOAS_POLL_PUBLISH_TIMEOUT_MS
      }),
      expect.objectContaining({
        name: DOAS_POLL_RECONCILE_METHOD,
        timeoutMs: DOAS_POLL_RECONCILE_TIMEOUT_MS
      })
    ]));
    expect(registered).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: DOAS_POLL_PUBLISH_METHOD,
        timeoutMs: DOAS_POLL_PUBLISH_TIMEOUT_MS
      }),
      expect.objectContaining({
        name: DOAS_POLL_RECONCILE_METHOD,
        timeoutMs: DOAS_POLL_RECONCILE_TIMEOUT_MS
      })
    ]));
    expect(registeredPrivate).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: DOAS_PRIVATE_POLL_PUBLISH_METHOD,
        timeoutMs: DOAS_PRIVATE_POLL_PUBLISH_TIMEOUT_MS
      }),
      expect.objectContaining({
        name: DOAS_PRIVATE_POLL_RECONCILE_METHOD,
        timeoutMs: DOAS_PRIVATE_POLL_RECONCILE_TIMEOUT_MS
      }),
      expect.objectContaining({
        name: DOAS_PRIVATE_POLL_RELEASE_METHOD,
        timeoutMs: DOAS_PRIVATE_POLL_RELEASE_TIMEOUT_MS
      })
    ]));
  });

  it('normalizes and bounds poll publish idempotency keys by UTF-8 bytes', () => {
    const input = {
      groupWid: 'group@g.us',
      question: 'Climbing?',
      options: ['Yes', 'No']
    };

    expect(doasPollPublishInputSchema.parse({
      ...input,
      idempotencyKey: '  poll-assistant:publish:poll-1:round:1  '
    }).idempotencyKey).toBe('poll-assistant:publish:poll-1:round:1');
    expect(doasPollPublishInputSchema.safeParse({
      ...input,
      idempotencyKey: 'x'.repeat(DOAS_POLL_IDEMPOTENCY_KEY_MAX_BYTES)
    }).success).toBe(true);
    expect(doasPollPublishInputSchema.safeParse({
      ...input,
      idempotencyKey: 'é'.repeat((DOAS_POLL_IDEMPOTENCY_KEY_MAX_BYTES / 2) + 1)
    }).success).toBe(false);
    expect(doasPollPublishInputSchema.safeParse({
      ...input,
      idempotencyKey: '   '
    }).success).toBe(false);
    expect(doasPollPublishInputSchema.safeParse({
      ...input,
      sourcePluginId: 'official.poll-assistant',
      historyHoldOwner: 'official.poll-assistant'
    }).success).toBe(false);
    expect(doasPollPublishInputSchema.safeParse({
      ...input,
      idempotencyKey: 'poll-assistant:publish:poll-1:round:1',
      sourcePluginId: 'official.somewhere-else',
      historyHoldOwner: 'official.poll-assistant'
    }).success).toBe(false);
  });

  it('requires a durable identity-bound idempotency key for private polls', () => {
    const input = {
      groupWid: 'group@g.us',
      recipientIdentityId: 'identity-recipient',
      recipientDeliveryChatId: 'recipient@lid',
      question: 'When?',
      options: ['Morning', 'Afternoon']
    };

    expect(doasPrivatePollPublishInputSchema.safeParse(input).success).toBe(false);
    expect(doasPrivatePollPublishInputSchema.parse({
      ...input,
      idempotencyKey: '  poll-assistant:private:poll-1:recipient-1  '
    }).idempotencyKey).toBe('poll-assistant:private:poll-1:recipient-1');
    expect(doasPrivatePollPublishInputSchema.safeParse({
      ...input,
      idempotencyKey: 'poll-assistant:private:poll-1:recipient-1',
      recipientWid: 'forged@lid'
    }).success).toBe(false);
  });

  it('registers distinct per-route help metadata without the legacy action union', async () => {
    const harness = commandHarness(doasPlugin, { enabled: true });
    const routes = harness.router.listCommands().filter((command) => command.namespace === 'doas');
    const routeNames = ['status', ...DOAS_ACTIONS];
    const usages = routes.map((command) => command.metadata.help?.usage);

    expect(Object.keys(DOAS_COMMAND_METADATA)).toEqual(routeNames);
    expect(routes.map((command) => command.subcommand)).toEqual(routeNames);
    expect(usages.every((usage): usage is string => Boolean(usage))).toBe(true);
    expect(new Set(usages).size).toBe(routes.length);

    for (const route of routes) {
      const commandName = route.subcommand as keyof typeof DOAS_COMMAND_METADATA;
      expect(route.metadata.help).toMatchObject({
        usage: DOAS_COMMAND_METADATA[commandName].usage,
        descriptionKey: DOAS_COMMAND_METADATA[commandName].descriptionKey
      });
      expect(doasManifest.defaultMessages[DOAS_COMMAND_METADATA[commandName].descriptionKey]).toBeTruthy();
      expect(doasManifest.defaultMessages[DOAS_COMMAND_METADATA[commandName].exampleKey]).toBeTruthy();
    }

    expect(DOAS_COMMAND_METADATA.remove.usage).toContain('/doas remove @person');
    expect(DOAS_COMMAND_METADATA.remove.usage).not.toContain('status|lock|unlock');
    expect(usages.join('\n')).not.toContain('/doas status|lock|unlock');
    expect(routes.find((route) => route.subcommand === 'remove')?.metadata.requiredBotCapabilities)
      .toEqual(['botIsAdmin', 'canRemoveMembers']);
    expect(routes.find((route) => route.subcommand === 'send')?.metadata.requiredBotCapabilities)
      .toEqual(['botIsMember', 'canSend']);

    const invalid = await harness.run('/doas remove --fanout unsupported');
    expect(invalid.text).toContain('Usage: /doas remove @person');
    expect(invalid.text).not.toContain('status|lock|unlock');
  });

  it('keeps status discoverable but hides mutations when Do As is disabled', async () => {
    const harness = commandHarness(doasPlugin, { enabled: false });
    const routes = harness.router.listCommands().filter((command) => command.namespace === 'doas');
    const visible = await filterAvailableHelpCommands(routes, {
      surface: 'group',
      knownType: 'bot_group',
      accessPlanes: ['group_admin'],
      actorIdentityId: 'identity-admin',
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      catalog: {
        listManifests: () => [doasManifest],
        enabledFor: async () => true,
        configFor: async () => ({ enabled: false })
      },
      botCapabilities: {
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
      },
      explainPermission: async () => ({ allowed: true, reasons: [] }),
      hasCurrentManagedGroupMembership: async () => true
    });

    expect(visible.map((command) => command.subcommand)).toEqual(['status']);
  });

  it('plans group locks through command actions', async () => {
    const harness = commandHarness(doasPlugin, { enabled: true });

    const result = await harness.run('/doas lock maintenance window');

    expect(result.text).toBe('Queued lock for 1 group(s).');
    expect(result.pluginActions).toEqual([
      expect.objectContaining({
        type: 'group.lockMessages',
        groupWid: 'group@g.us',
        reason: 'maintenance window'
      })
    ]);
  });

  it('plans community unlink through command actions', async () => {
    const harness = commandHarness(doasPlugin, { enabled: true });

    const rejected = await harness.run('/doas unlink-community');
    const accepted = await harness.run('/doas unlink-community --confirm');

    expect(rejected.text).toBe('Add --confirm to run this high-risk action.');
    expect(accepted.text).toBe('Queued unlink-community for 1 group(s).');
    expect(accepted.pluginActions).toEqual([
      expect.objectContaining({
        type: 'community.unlinkGroup',
        groupWid: 'group@g.us',
        parentCommunityWid: 'community@g.us',
        reason: 'doas unlink-community'
      })
    ]);
  });

  it('plans group and community lifecycle actions through command actions', async () => {
    const harness = commandHarness(doasPlugin, { enabled: true });

    await expect(harness.run('/doas leave')).resolves.toMatchObject({
      text: 'Add --confirm to run this high-risk action.'
    });
    await expect(harness.run('/doas leave --confirm')).resolves.toMatchObject({
      text: 'Queued leave for 1 group(s).',
      pluginActions: [expect.objectContaining({ type: 'group.leave', groupWid: 'group@g.us' })]
    });
    await expect(harness.run('/doas dismantle-group --confirm')).resolves.toMatchObject({
      text: 'Queued dismantle-group for 1 group(s).',
      pluginActions: [expect.objectContaining({ type: 'group.dismantle', groupWid: 'group@g.us' })]
    });
    await expect(harness.run('/doas dismantle-community --confirm')).resolves.toMatchObject({
      text: 'Queued dismantle-community for 1 group(s).',
      pluginActions: [expect.objectContaining({ type: 'community.dismantle', groupWid: 'group@g.us' })]
    });
  });

  it('requires confirmation for high-risk admin actions', async () => {
    const harness = commandHarness(doasPlugin, { enabled: true });

    const rejected = await harness.run('/doas promote user@c.us');
    const accepted = await harness.run('/doas promote user@c.us --confirm');

    expect(rejected.text).toBe('Add --confirm to run this high-risk action.');
    expect(rejected.pluginActions).toBeUndefined();
    expect(accepted.pluginActions).toEqual([
      expect.objectContaining({
        type: 'group.promoteParticipant',
        groupWid: 'group@g.us',
        userWid: 'user@c.us'
      })
    ]);
  });

  it('requires a quoted message for delete', async () => {
    const harness = commandHarness(doasPlugin, { enabled: true });

    const result = await harness.run('/doas delete');

    expect(result.text).toBe('Reply to a message with /doas delete.');
    expect(result.pluginActions).toBeUndefined();
  });

  it('plans message pinning and history add actions', async () => {
    const harness = commandHarness(doasPlugin, { enabled: true });

    await expect(harness.run('/doas send Announcement text --confirm')).resolves.toMatchObject({
      pluginActions: [{
        type: 'message.sendText',
        chatId: 'group@g.us',
        text: 'Announcement text'
      }]
    });
    await expect(harness.run('/doas send-media /tmp/photo.jpg Caption text --confirm')).resolves.toMatchObject({
      pluginActions: [{
        type: 'message.sendMedia',
        chatId: 'group@g.us',
        file: { filename: 'photo.jpg', mimeType: 'image/jpeg', path: '/tmp/photo.jpg' },
        caption: 'Caption text'
      }]
    });
    await expect(harness.run('/doas send-document /tmp/notice.pdf --confirm')).resolves.toMatchObject({
      pluginActions: [{
        type: 'message.sendDocument',
        chatId: 'group@g.us',
        file: { filename: 'notice.pdf', mimeType: 'application/pdf', path: '/tmp/notice.pdf' }
      }]
    });
    await expect(harness.run('/doas pin 24h important', { replyTo: { messageId: 'quoted-1' } })).resolves.toMatchObject({
      pluginActions: [{
        type: 'message.pin',
        messageId: 'quoted-1',
        durationSeconds: 86400,
        reason: 'important'
      }]
    });
    await expect(harness.run('/doas unpin', { replyTo: { messageId: 'quoted-1' } })).resolves.toMatchObject({
      pluginActions: [{
        type: 'message.unpin',
        messageId: 'quoted-1',
        reason: 'doas unpin'
      }]
    });
    await expect(harness.run('/doas add-history --members user@c.us other@c.us --history 50 --invite --comment welcome --confirm'))
      .resolves.toMatchObject({
        pluginActions: [{
          type: 'group.addParticipantsWithHistory',
          groupWid: 'group@g.us',
          userWids: ['user@c.us', 'other@c.us'],
          selectedMessageCount: 50,
          autoSendInviteV4: true,
          comment: 'welcome'
        }]
      });
  });

  it('plans group setting, picture, and invite-link actions', async () => {
    const harness = commandHarness(doasPlugin, { enabled: true });

    await expect(harness.run('/doas member-add admins')).resolves.toMatchObject({
      pluginActions: [expect.objectContaining({ type: 'group.setAddMembersAdminsOnly', enabled: true })]
    });
    await expect(harness.run('/doas join-approval on')).resolves.toMatchObject({
      pluginActions: [expect.objectContaining({ type: 'group.setMembershipApprovalMode', enabled: true })]
    });
    await expect(harness.run('/doas disappearing 7d')).resolves.toMatchObject({
      pluginActions: [expect.objectContaining({ type: 'group.setDisappearingMessages', durationSeconds: 604800 })]
    });
    await expect(harness.run('/doas report-to-admin off')).resolves.toMatchObject({
      pluginActions: [expect.objectContaining({ type: 'group.setReportToAdminMode', enabled: false })]
    });
    await expect(harness.run('/doas picture /tmp/group.png --confirm')).resolves.toMatchObject({
      pluginActions: [expect.objectContaining({
        type: 'group.setPicture',
        file: { filename: 'group.png', mimeType: 'image/png', path: '/tmp/group.png' }
      })]
    });
    await expect(harness.run('/doas picture-clear --confirm')).resolves.toMatchObject({
      pluginActions: [expect.objectContaining({ type: 'group.deletePicture' })]
    });
    await expect(harness.run('/doas invite-link')).resolves.toMatchObject({
      text: 'Invite link: https://chat.whatsapp.com/mock-invite-code'
    });
  });

  it('plans group and community creation and delete-chat actions', async () => {
    const harness = commandHarness(doasPlugin, { enabled: true });

    await expect(harness.run('/doas create-group Launch Crew --members user@c.us other@c.us --confirm')).resolves.toMatchObject({
      pluginActions: [{
        type: 'group.create',
        title: 'Launch Crew',
        participantWids: ['user@c.us', 'other@c.us'],
        reason: 'doas create-group'
      }]
    });
    await expect(harness.run('/doas create-community Launch Community --description Coordination --confirm')).resolves.toMatchObject({
      pluginActions: [{
        type: 'community.create',
        title: 'Launch Community',
        description: 'Coordination',
        reason: 'doas create-community'
      }]
    });
    await expect(harness.run('/doas create-child-group Child Crew --members child@c.us --confirm')).resolves.toMatchObject({
      pluginActions: [{
        type: 'community.createChildGroup',
        parentCommunityWid: 'group@g.us',
        title: 'Child Crew',
        participantWids: ['child@c.us'],
        reason: 'doas create-child-group'
      }]
    });
    await expect(harness.run('/doas community-group-create everyone --confirm')).resolves.toMatchObject({
      pluginActions: [{
        type: 'community.setGroupCreateEveryoneAllowed',
        communityWid: 'group@g.us',
        enabled: true,
        reason: 'doas community-group-create'
      }]
    });
    await expect(harness.run('/doas delete-chat --confirm')).resolves.toMatchObject({
      pluginActions: [{
        type: 'chat.delete',
        chatId: 'group@g.us',
        reason: 'doas delete-chat'
      }]
    });
  });

  it('rejects fan-out when disabled or when the dynamic fan-out permission is unavailable', async () => {
    const disabled = commandHarness(doasPlugin, { enabled: true });
    const missingPermission = commandHarness(doasPlugin, {
      enabled: true,
      fanout: { enabled: true }
    });

    await expect(disabled.run('/doas lock --fanout children --confirm'))
      .resolves.toMatchObject({ text: 'Community fan-out is disabled for this scope.' });
    await expect(missingPermission.run('/doas lock --fanout children --confirm'))
      .resolves.toMatchObject({ text: 'You do not have permission to run community fan-out.' });
  });

  it('keeps high-risk confirmation enforcement in the pure planner', () => {
    expect(planDoasActions({
      actionName: 'remove',
      targets: [{ groupWid: 'group@g.us' }],
      config: parseDoasConfig({ enabled: true }),
      confirmed: false,
      fanout: false,
      userWid: 'user@c.us'
    })).toEqual({ ok: false, reason: 'confirm-required' });
    expect(planDoasActions({
      actionName: 'unlink-community',
      targets: [{ groupWid: 'child@g.us' }],
      config: parseDoasConfig({ enabled: true }),
      confirmed: true,
      fanout: false
    })).toEqual({ ok: false, reason: 'linked-parent-required' });
  });

  it('rejects destructive participant actions against the WhatsApp session', async () => {
    const harness = commandHarness(doasPlugin, { enabled: true });

    await expect(harness.run('/doas reject bot@mock --confirm'))
      .resolves.toMatchObject({ text: 'Refusing to demote, remove, or otherwise destructively target the WhatsApp session.' });
    await expect(harness.run('/doas demote bot@mock --confirm'))
      .resolves.toMatchObject({ text: 'Refusing to demote, remove, or otherwise destructively target the WhatsApp session.' });
    await expect(harness.run('/doas remove bot@mock --confirm'))
      .resolves.toMatchObject({ text: 'Refusing to demote, remove, or otherwise destructively target the WhatsApp session.' });
    expect(planDoasActions({
      actionName: 'reject',
      targets: [{ groupWid: 'group@g.us' }],
      config: parseDoasConfig({ enabled: true }),
      confirmed: true,
      fanout: false,
      userWid: 'bot@mock',
      userIdentityId: 'identity-bot',
      botIdentityId: 'identity-bot'
    })).toEqual({ ok: false, reason: 'bot-target-protected' });
  });

  it('protects the WhatsApp session across authoritative PN and LID aliases', async () => {
    const identities = new IdentityAddressTestDouble([
      {
        wid: '351920121402@c.us',
        aliases: ['351920121402@c.us', '118000720031768@lid'],
        identityId: 'identity-bot'
      }
    ]);
    const harness = commandHarness(doasPlugin, { enabled: true }, {
      getCurrentBotWid: async () => '351920121402@c.us',
      resolveIdentityAddress: (wid) => identities.resolveStableIdentity(wid)
    });

    const result = await harness.run('/doas remove 118000720031768@lid --confirm');
    expect(result).toMatchObject({
      text: 'Refusing to demote, remove, or otherwise destructively target the WhatsApp session.'
    });
    expect(result.pluginActions).toBeUndefined();
    expect(planDoasActions({
      actionName: 'demote',
      targets: [{ groupWid: 'group@g.us' }],
      config: parseDoasConfig({ enabled: true }),
      confirmed: true,
      fanout: false,
      userWid: '118000720031768@lid',
      userIdentityId: 'identity-bot',
      botIdentityId: 'identity-bot'
    })).toEqual({ ok: false, reason: 'bot-target-protected' });
  });

  it('previews assistant participant targets with protected exclusions and rejects bot execution', async () => {
    const tools = registerDoasAssistantTools({
      router: {} as never,
      permissions: {} as never,
      config: { WHATSAPP_ACCOUNT_ID: 'test-bot' } as never,
      flowEngine: {} as never,
      queue: {} as never,
      i18n: {} as never,
      configFor: async () => ({ enabled: true }),
      getGroupParticipants: async () => [
        { wid: 'bot@mock', displayName: 'Bot', isAdmin: true, isSuperAdmin: false },
        { wid: 'admin@c.us', displayName: 'Requester', isAdmin: true, isSuperAdmin: false },
        { wid: 'owner@c.us', displayName: 'Owner', isAdmin: true, isSuperAdmin: false },
        { wid: 'other-admin@c.us', displayName: 'Other Admin', isAdmin: true, isSuperAdmin: false },
        { wid: 'member@c.us', displayName: 'Member', isAdmin: false, isSuperAdmin: false }
      ],
      getCurrentBotWid: async () => 'bot@mock',
      resolveIdentityAddress: async (wid) => identityAddressResolution(
        wid,
        [wid],
        wid,
        undefined,
        wid === 'admin@c.us' ? 'identity-admin' : `identity:${wid}`
      ),
      resolveStableIdentityById: async (identityId) => identityAddressResolution(
        'admin@c.us',
        ['admin@c.us'],
        'admin@c.us',
        undefined,
        identityId
      ),
      protectedWidsForActions: async () => ['owner@c.us'],
      explainPermission: async () => ({ allowed: true, reasons: ['ok'] })
    });
    const preview = tools.find((tool) => tool.descriptor.name === 'official.doas.participants.preview');
    const execute = tools.find((tool) => tool.descriptor.name === 'official.doas.participants.execute');
    if (!preview || !execute) throw new Error('missing doas assistant tools');

    const toolContext = {
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      actor: {
        wid: 'admin@c.us',
        aliases: ['admin@c.us'],
        identityAddress: identityAddressResolution(
          'admin@c.us',
          ['admin@c.us'],
          'admin@c.us',
          undefined,
          'identity-admin'
        ),
        fromMe: false
      },
      message: { context: 'group', chatId: 'group@g.us' }
    } as never;

    await expect(preview.run(toolContext, {
      filter: 'admins',
      fanout: 'none',
      exclude: { bot: true, requester: true, protectedOwners: true, superAdmins: true }
    })).resolves.toMatchObject({
      content: {
        totalSelected: 1,
        totalExcluded: 3,
        groups: [{
          selected: [{ wid: 'other-admin@c.us' }],
          excluded: expect.arrayContaining([
            expect.objectContaining({ wid: 'bot@mock', reason: 'bot' }),
            expect.objectContaining({ wid: 'admin@c.us', reason: 'requester' }),
            expect.objectContaining({ wid: 'owner@c.us', reason: 'protected-owner' })
          ])
        }]
      }
    });

    await expect(execute.run(toolContext, {
      action: 'demote',
      fanout: 'none',
      targets: [{ groupWid: 'group@g.us', userWids: ['bot@mock'] }],
      exclude: { bot: false, requester: false, protectedOwners: false, superAdmins: false }
    })).resolves.toMatchObject({
      content: {
        applied: false,
        actionCount: 0,
        text: 'Refusing to demote the WhatsApp session bot@mock.'
      }
    });

    await expect(execute.run(toolContext, {
      action: 'reject',
      fanout: 'none',
      targets: [{ groupWid: 'group@g.us', userWids: ['bot@mock'] }],
      exclude: { bot: false, requester: false, protectedOwners: false, superAdmins: false }
    })).resolves.toMatchObject({
      content: {
        applied: false,
        actionCount: 0,
        text: 'Refusing to reject the WhatsApp session bot@mock.'
      }
    });

    await expect(execute.run(toolContext, {
      action: 'demote',
      fanout: 'none',
      targets: [{ groupWid: 'group@g.us', userWids: ['other-admin@c.us'] }],
      exclude: { bot: true, requester: true, protectedOwners: true, superAdmins: true }
    })).resolves.toMatchObject({
      content: {
        applied: true,
        actionCount: 1,
        groups: [{ groupWid: 'group@g.us', userWids: ['other-admin@c.us'] }]
      },
      pluginActions: [{
        type: 'group.demoteParticipant',
        groupWid: 'group@g.us',
        userWid: 'other-admin@c.us'
      }]
    });
  });

  it('forwards a stable idempotency key when poll publication is retried', async () => {
    const transport = new MockTransportAdapter();
    const audit = { record: vi.fn().mockResolvedValue(undefined) };
    const idempotencyKey = 'poll-assistant:publish:poll-1:round:1';
    const deps = {
      sender: transport,
      audit,
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({ enabled: true })
    };
    const input = {
      actorWid: 'admin@c.us',
      actorIdentityId: 'identity-admin',
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      question: 'Climbing?',
      options: ['Yes', 'No'],
      sourcePluginId: 'official.poll-assistant',
      historyHoldOwner: 'official.poll-assistant',
      idempotencyKey
    };

    await expect(publishDoasPoll(deps, input))
      .resolves.toEqual({ messageId: 'true_group@g.us_mock-poll-1_bot@mock' });
    await expect(publishDoasPoll(deps, input))
      .resolves.toEqual({ messageId: 'true_group@g.us_mock-poll-2_bot@mock' });

    expect(transport.sentMessages).toEqual(Array.from({ length: 2 }, () => ({
      chatId: 'group@g.us',
      kind: 'poll',
      payload: {
        question: 'Climbing?',
        options: ['1) Yes', '2) No'],
        config: {
          idempotencyKey,
          historyHoldOwner: 'official.poll-assistant',
          requiredProviderId: 'whatsmeow',
          allowMultipleAnswers: false
        }
      }
    })));
    expect(audit.record).toHaveBeenCalledTimes(2);
    expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({
      action: 'doas.poll.published',
      scopeId: 'scope-1',
      groupId: 'group-1',
      metadataJson: expect.objectContaining({
        idempotencyKeyProvided: true,
        historyHoldOwner: 'official.poll-assistant',
        idempotencyKeySha256: createHash('sha256').update(idempotencyKey).digest('hex')
      })
    }));
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(idempotencyKey);
  });

  it('publishes a pinned private poll only to a current non-bot group member', async () => {
    const transport = new MockTransportAdapter();
    const sendPoll = vi.spyOn(transport, 'sendPoll');
    const audit = { record: vi.fn().mockResolvedValue(undefined) };
    const identities = new IdentityAddressTestDouble([
      {
        wid: '351000000001@c.us',
        aliases: ['351000000001@c.us', '10001@lid'],
        deliveryChatId: '10001@lid',
        identityId: 'identity-recipient'
      },
      {
        wid: '351000000999@c.us',
        aliases: ['351000000999@c.us', '10999@lid'],
        deliveryChatId: '10999@lid',
        identityId: 'identity-bot'
      }
    ]);
    const privateService = registerDoasServices({
      platform: { transport },
      audit,
      ephemeralStore: new MemoryPluginEphemeralStore('official.doas.private-test'),
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({ enabled: true }),
      coveredGroupsForScope: vi.fn().mockResolvedValue([{
        scopeId: 'scope-1',
        groupId: 'group-id',
        groupWid: 'event@g.us',
        managementMode: 'MANAGE'
      }]),
      getCurrentBotWid: vi.fn().mockResolvedValue('10999@lid'),
      getGroupParticipants: vi.fn().mockResolvedValue([
        { wid: '10001@lid', isAdmin: false, isSuperAdmin: false },
        { wid: '10999@lid', isAdmin: true, isSuperAdmin: false }
      ]),
      resolveIdentityAddress: (wid: string) => identities.resolveStableIdentity(wid),
      resolveStableIdentityById: (identityId: string) => identities.resolveStableIdentityById(identityId)
    } as never)[1];
    const publish = privateService.methods.find((method) => method.name === DOAS_PRIVATE_POLL_PUBLISH_METHOD)!;

    await expect(publish.handler({
      groupWid: 'event@g.us',
      recipientIdentityId: 'identity-recipient',
      recipientDeliveryChatId: '10001@lid',
      question: 'When?',
      options: ['Morning', 'Afternoon'],
      idempotencyKey: 'poll-assistant:private:poll-1:identity-recipient',
      reason: 'event start-time agreement'
    } as never, {
      callerPluginId: 'official.poll-assistant',
      callerOwnedData: [{ resource: 'transport.poll-history' }],
      providerPluginId: 'official.doas',
      serviceId: DOAS_PRIVATE_POLL_SERVICE_ID,
      method: DOAS_PRIVATE_POLL_PUBLISH_METHOD,
      scopeId: 'scope-1',
      groupWid: 'event@g.us',
      actorIdentityId: 'identity-organizer',
      actorWid: 'organizer@c.us'
    })).resolves.toMatchObject({ messageId: expect.any(String) });

    expect(sendPoll).toHaveBeenCalledWith(
      '10001@lid',
      'When?',
      ['Morning', 'Afternoon'],
      {
        idempotencyKey: 'poll-assistant:private:poll-1:identity-recipient',
        historyHoldOwner: 'official.poll-assistant',
        requiredProviderId: 'whatsmeow',
        requiredRemoteChatId: '10001@lid',
        allowMultipleAnswers: false
      }
    );
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'doas.private_poll.published',
      groupId: 'group-id',
      targetJson: expect.objectContaining({ recipientIdentityId: 'identity-recipient' }),
      metadataJson: expect.objectContaining({
        historyHoldOwner: 'official.poll-assistant',
        idempotencyKeySha256: expect.any(String)
      })
    }));
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain('poll-assistant:private:poll-1:identity-recipient');
  });

  it('rejects non-members, the bot identity, forged groups, and callers without poll-history ownership', async () => {
    const transport = new MockTransportAdapter();
    const identities = new IdentityAddressTestDouble([
      { wid: 'member@lid', deliveryChatId: 'member@lid', identityId: 'identity-member' },
      { wid: 'outsider@lid', deliveryChatId: 'outsider@lid', identityId: 'identity-outsider' },
      { wid: 'bot@lid', deliveryChatId: 'bot@lid', identityId: 'identity-bot' }
    ]);
    const privateService = registerDoasServices({
      platform: { transport },
      audit: { record: vi.fn().mockResolvedValue(undefined) },
      ephemeralStore: new MemoryPluginEphemeralStore('official.doas.private-rejection-test'),
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({ enabled: true }),
      coveredGroupsForScope: vi.fn().mockResolvedValue([{
        scopeId: 'scope-1',
        groupId: 'group-id',
        groupWid: 'event@g.us',
        managementMode: 'MANAGE'
      }]),
      getCurrentBotWid: vi.fn().mockResolvedValue('bot@lid'),
      getGroupParticipants: vi.fn().mockResolvedValue([
        { wid: 'member@lid', isAdmin: false, isSuperAdmin: false },
        { wid: 'bot@lid', isAdmin: true, isSuperAdmin: false }
      ]),
      resolveIdentityAddress: (wid: string) => identities.resolveStableIdentity(wid),
      resolveStableIdentityById: (identityId: string) => identities.resolveStableIdentityById(identityId)
    } as never)[1];
    const publish = privateService.methods[0];
    const baseInput = {
      groupWid: 'event@g.us',
      recipientIdentityId: 'identity-outsider',
      recipientDeliveryChatId: 'outsider@lid',
      question: 'When?',
      options: ['Morning', 'Afternoon'],
      idempotencyKey: 'private-poll-key'
    };
    const baseCall = {
      callerPluginId: 'official.poll-assistant',
      callerOwnedData: [{ resource: 'transport.poll-history' }],
      providerPluginId: 'official.doas',
      serviceId: DOAS_PRIVATE_POLL_SERVICE_ID,
      method: DOAS_PRIVATE_POLL_PUBLISH_METHOD,
      scopeId: 'scope-1',
      groupWid: 'event@g.us',
      actorIdentityId: 'identity-organizer',
      actorWid: 'organizer@c.us'
    };

    await expect(publish.handler(baseInput as never, baseCall as never)).rejects.toMatchObject({
      certainty: 'not_sent',
      code: 'delivery_rejected'
    });
    await expect(publish.handler({
      ...baseInput,
      recipientIdentityId: 'identity-bot',
      recipientDeliveryChatId: 'bot@lid'
    } as never, baseCall as never)).rejects.toMatchObject({ certainty: 'not_sent' });
    await expect(publish.handler({
      ...baseInput,
      groupWid: 'forged@g.us'
    } as never, baseCall as never)).rejects.toMatchObject({ certainty: 'not_sent' });
    await expect(publish.handler(baseInput as never, {
      ...baseCall,
      callerOwnedData: []
    } as never)).rejects.toMatchObject({ certainty: 'not_sent' });
    expect(transport.sentMessages).toEqual([]);
  });

  it('reconciles and releases caller-owned private poll receipts after the recipient leaves', async () => {
    const receiptRead = vi.fn().mockResolvedValue({
      status: 'found',
      providerId: 'whatsmeow',
      messageId: 'private-poll-message',
      remoteChatId: 'recipient@lid',
      acceptedAt: '2026-08-23T12:00:00.000Z'
    });
    const receiptRelease = vi.fn().mockResolvedValue(true);
    const transport = Object.assign(new MockTransportAdapter(), {
      getPollSendReceipt: receiptRead,
      releasePollSendReceipt: receiptRelease
    });
    const identities = new IdentityAddressTestDouble([
      { wid: 'recipient@lid', deliveryChatId: 'recipient@lid', identityId: 'identity-recipient' },
      { wid: 'bot@lid', deliveryChatId: 'bot@lid', identityId: 'identity-bot' }
    ]);
    const getGroupParticipants = vi.fn().mockResolvedValue([]);
    const privateService = registerDoasServices({
      platform: { transport },
      audit: { record: vi.fn().mockResolvedValue(undefined) },
      ephemeralStore: new MemoryPluginEphemeralStore('official.doas.private-receipt-test'),
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({ enabled: true }),
      coveredGroupsForScope: vi.fn().mockResolvedValue([{
        scopeId: 'scope-1',
        groupId: 'group-id',
        groupWid: 'event@g.us',
        managementMode: 'MANAGE'
      }]),
      getCurrentBotWid: vi.fn().mockResolvedValue('bot@lid'),
      getGroupParticipants,
      resolveIdentityAddress: (wid: string) => identities.resolveStableIdentity(wid),
      resolveStableIdentityById: (identityId: string) => identities.resolveStableIdentityById(identityId)
    } as never)[1];
    const reconcile = privateService.methods[1];
    const release = privateService.methods[2];
    const input = {
      groupWid: 'event@g.us',
      recipientIdentityId: 'identity-recipient',
      recipientDeliveryChatId: 'recipient@lid',
      idempotencyKey: 'poll-assistant:private:poll-1:identity-recipient'
    };
    const call = {
      callerPluginId: 'official.poll-assistant',
      callerOwnedData: [{ resource: 'transport.poll-history' }],
      providerPluginId: 'official.doas',
      serviceId: DOAS_PRIVATE_POLL_SERVICE_ID,
      scopeId: 'scope-1',
      groupWid: 'event@g.us',
      actorIdentityId: 'identity-organizer',
      actorWid: 'organizer@c.us'
    };

    await expect(reconcile.handler(input, {
      ...call,
      method: DOAS_PRIVATE_POLL_RECONCILE_METHOD
    } as never)).resolves.toMatchObject({ status: 'found', messageId: 'private-poll-message' });
    await expect(release.handler(input, {
      ...call,
      method: DOAS_PRIVATE_POLL_RELEASE_METHOD
    } as never)).resolves.toEqual({ released: true });
    expect(receiptRead).toHaveBeenCalledWith(
      'recipient@lid',
      input.idempotencyKey,
      { requiredProviderId: 'whatsmeow' }
    );
    expect(receiptRelease).toHaveBeenCalledWith(
      'recipient@lid',
      input.idempotencyKey,
      'official.poll-assistant',
      { requiredProviderId: 'whatsmeow' }
    );
    expect(getGroupParticipants).not.toHaveBeenCalled();
  });

  it('rate-limits new private poll issuances without charging idempotent retries twice', async () => {
    const transport = new MockTransportAdapter();
    const rateLimiter = new MemoryPluginEphemeralStore('official.doas.private-rate-test');
    const admissionSpy = vi.spyOn(rateLimiter, 'admitRateLimit');
    const deps = {
      sender: transport,
      audit: { record: vi.fn().mockResolvedValue(undefined) },
      rateLimiter,
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({ enabled: true })
    };
    const input = {
      groupWid: 'event@g.us',
      recipientIdentityId: 'identity-recipient',
      question: 'When?',
      options: ['Morning', 'Afternoon'],
      idempotencyKey: 'private-poll-key-1',
      actorIdentityId: 'identity-organizer',
      actorWid: 'organizer@c.us',
      sourcePluginId: 'official.poll-assistant',
      scopeId: 'scope-1',
      groupId: 'group-id',
      recipientDeliveryChatId: 'recipient@lid',
      deliveryChatId: 'recipient@lid'
    };

    await publishDoasPrivatePoll(deps, input);
    await publishDoasPrivatePoll(deps, input);
    for (let index = 2; index <= DOAS_PRIVATE_POLL_SENDS_PER_MINUTE; index += 1) {
      await publishDoasPrivatePoll(deps, {
        ...input,
        idempotencyKey: `private-poll-key-${index}`
      });
    }
    await expect(publishDoasPrivatePoll(deps, {
      ...input,
      idempotencyKey: `private-poll-key-${DOAS_PRIVATE_POLL_SENDS_PER_MINUTE + 1}`
    })).rejects.toMatchObject({
      code: 'rate_overlimit',
      source: 'local_cooldown',
      outcome: 'not_attempted'
    });
    expect(transport.sentMessages).toHaveLength(DOAS_PRIVATE_POLL_SENDS_PER_MINUTE + 1);
    expect(admissionSpy).toHaveBeenCalledWith(expect.objectContaining({
      dimensions: [
        { key: 'private-poll:sends:runtime', limit: DOAS_PRIVATE_POLL_SENDS_PER_MINUTE },
        { key: 'private-poll:sends:scope-1', limit: DOAS_PRIVATE_POLL_SENDS_PER_MINUTE }
      ]
    }));
  });

  it('returns an accepted private receipt even when the immediate audit sink is unavailable', async () => {
    const transport = new MockTransportAdapter();
    const onAuditFailure = vi.fn();
    const sent = await publishDoasPrivatePoll({
      sender: transport,
      audit: { record: vi.fn().mockRejectedValue(new Error('audit database unavailable')) },
      onAuditFailure,
      rateLimiter: new MemoryPluginEphemeralStore('official.doas.private-audit-test'),
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({ enabled: true })
    }, {
      groupWid: 'event@g.us',
      recipientIdentityId: 'identity-recipient',
      recipientDeliveryChatId: 'recipient@lid',
      deliveryChatId: 'recipient@lid',
      question: 'When?',
      options: ['Morning', 'Afternoon'],
      idempotencyKey: 'private-poll-audit-outbox',
      actorIdentityId: 'identity-organizer',
      actorWid: 'organizer@c.us',
      sourcePluginId: 'official.poll-assistant',
      scopeId: 'scope-1',
      groupId: 'group-id'
    });

    expect(sent.messageId).toBeTruthy();
    expect(onAuditFailure).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'audit database unavailable' }),
      'doas.private_poll.published'
    );
  });

  it('marks pre-send poll publication rejections as definitely not delivered', async () => {
    const transport = new MockTransportAdapter();
    await expect(publishDoasPoll({
      sender: transport,
      audit: { record: vi.fn().mockResolvedValue(undefined) },
      enabledFor: vi.fn().mockResolvedValue(false),
      configFor: vi.fn().mockResolvedValue({ enabled: true })
    }, {
      actorWid: 'admin@c.us',
      actorIdentityId: 'identity-admin',
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      question: 'Climbing?',
      options: ['Yes', 'No'],
      sourcePluginId: 'official.poll-assistant'
    })).rejects.toMatchObject({
      certainty: 'not_sent',
      code: 'delivery_rejected'
    });
    expect(transport.sentMessages).toEqual([]);
  });

  it('classifies a failed capability preflight as definitely not delivered', async () => {
    const transport = new MockTransportAdapter();
    const sendPoll = vi.spyOn(transport, 'sendPoll');
    vi.spyOn(transport, 'getGroupCapabilities').mockRejectedValue(
      new Error('capability provider is temporarily unavailable')
    );

    await expect(publishDoasPoll({
      sender: transport,
      audit: { record: vi.fn().mockResolvedValue(undefined) },
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({ enabled: true })
    }, {
      actorWid: 'admin@c.us',
      actorIdentityId: 'identity-admin',
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      question: 'Climbing?',
      options: ['Yes', 'No'],
      sourcePluginId: 'official.poll-assistant'
    })).rejects.toMatchObject({
      certainty: 'not_sent',
      code: 'delivery_rejected',
      cause: expect.any(Error)
    });
    expect(sendPoll).not.toHaveBeenCalled();
  });

  it('rejects forged poll history ownership before invoking the transport', async () => {
    const transport = new MockTransportAdapter();
    const registration = registerDoasServices({
      platform: { transport },
      audit: { record: vi.fn().mockResolvedValue(undefined) },
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({ enabled: true }),
      coveredGroupsForScope: vi.fn().mockResolvedValue([{
        scopeId: 'scope-1',
        groupId: 'group-id',
        groupWid: 'group@g.us',
        managementMode: 'MANAGE'
      }])
    } as never)[0];
    const publish = registration?.methods.find((method) => method.name === 'publish');
    expect(publish).toBeDefined();
    const publishHandler = publish!.handler as (
      input: unknown,
      call: unknown
    ) => Promise<unknown>;

    await expect(Promise.resolve().then(() => publishHandler({
      groupWid: 'group@g.us',
      question: 'Climbing?',
      options: ['Yes', 'No'],
      idempotencyKey: 'poll-assistant:publish:poll-1:round:1',
      sourcePluginId: 'official.poll-assistant',
      historyHoldOwner: 'official.poll-assistant'
    } as never, {
      callerPluginId: 'official.somewhere-else',
      providerPluginId: 'official.doas',
      serviceId: 'official.doas.poll.v1',
      method: 'publish',
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      actorIdentityId: 'identity-admin',
      actorWid: 'admin@c.us'
    } as never))).rejects.toMatchObject({
      certainty: 'not_sent',
      code: 'delivery_rejected'
    });
    expect(transport.sentMessages).toEqual([]);
  });

  it('requires the authoritative caller to declare ownership of retained poll history', async () => {
    const transport = new MockTransportAdapter();
    const registration = registerDoasServices({
      platform: { transport },
      audit: { record: vi.fn().mockResolvedValue(undefined) },
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({ enabled: true }),
      coveredGroupsForScope: vi.fn().mockResolvedValue([{
        scopeId: 'scope-1',
        groupId: 'group-id',
        groupWid: 'group@g.us',
        managementMode: 'MANAGE'
      }])
    } as never)[0];
    const publish = registration?.methods.find((method) => method.name === 'publish');
    expect(publish).toBeDefined();
    const input = {
      groupWid: 'group@g.us',
      question: 'Climbing?',
      options: ['Yes', 'No'],
      idempotencyKey: 'poll-assistant:publish:poll-1:round:1',
      sourcePluginId: 'official.poll-assistant',
      historyHoldOwner: 'official.poll-assistant'
    };
    const call = {
      callerPluginId: 'official.poll-assistant',
      providerPluginId: 'official.doas',
      serviceId: 'official.doas.poll.v1',
      method: 'publish',
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      actorIdentityId: 'identity-admin',
      actorWid: 'admin@c.us'
    };

    await expect(Promise.resolve().then(() => publish!.handler(input as never, call)))
      .rejects.toMatchObject({ certainty: 'not_sent', code: 'delivery_rejected' });
    expect(transport.sentMessages).toEqual([]);

    await expect(publish!.handler(input as never, {
      ...call,
      callerOwnedData: [{ resource: 'transport.poll-history' }]
    })).resolves.toMatchObject({ messageId: expect.any(String) });
  });

  it('binds poll publication and receipt reads to the authoritative service-call group', async () => {
    const receiptRead = vi.fn();
    const transport = Object.assign(new MockTransportAdapter(), {
      getPollSendReceipt: receiptRead
    });
    const coveredGroupsForScope = vi.fn().mockResolvedValue([{
      scopeId: 'scope-1',
      groupId: 'authorized-group-id',
      groupWid: 'authorized@g.us',
      managementMode: 'MANAGE'
    }]);
    const registration = registerDoasServices({
      platform: { transport },
      audit: { record: vi.fn().mockResolvedValue(undefined) },
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({ enabled: true }),
      coveredGroupsForScope
    } as never)[0];
    const publish = registration!.methods.find((method) => method.name === 'publish')!;
    const reconcile = registration!.methods.find((method) => method.name === 'reconcilePoll')!;
    const call = {
      callerPluginId: 'official.poll-assistant',
      callerOwnedData: [{ resource: 'transport.poll-history' }],
      providerPluginId: 'official.doas',
      serviceId: 'official.doas.poll.v1',
      scopeId: 'scope-1',
      groupWid: 'authorized@g.us',
      actorIdentityId: 'identity-admin',
      actorWid: 'admin@c.us'
    };

    await expect(Promise.resolve().then(() => publish.handler({
      groupWid: 'other@g.us',
      question: 'Climbing?',
      options: ['Yes', 'No'],
      idempotencyKey: 'poll-assistant:publish:poll-1:round:1',
      sourcePluginId: 'official.poll-assistant',
      historyHoldOwner: 'official.poll-assistant'
    } as never, { ...call, method: 'publish' } as never))).rejects.toMatchObject({
      certainty: 'not_sent',
      code: 'delivery_rejected'
    });
    await expect(Promise.resolve().then(() => reconcile.handler({
      groupWid: 'other@g.us',
      idempotencyKey: 'poll-assistant:publish:poll-1:round:1'
    } as never, { ...call, method: 'reconcilePoll' } as never))).rejects.toMatchObject({
      certainty: 'not_sent',
      code: 'delivery_rejected'
    });
    expect(transport.sentMessages).toEqual([]);
    expect(receiptRead).not.toHaveBeenCalled();

    await expect(Promise.resolve().then(() => publish.handler({
      groupWid: 'other@g.us',
      question: 'Climbing?',
      options: ['Yes', 'No']
    } as never, {
      ...call,
      method: 'publish',
      groupWid: 'other@g.us'
    } as never))).rejects.toMatchObject({
      certainty: 'not_sent',
      code: 'delivery_rejected'
    });
    expect(transport.sentMessages).toEqual([]);

    coveredGroupsForScope.mockResolvedValueOnce([{
      scopeId: 'scope-1',
      groupId: 'authorized-group-id',
      groupWid: 'authorized@g.us',
      managementMode: 'OBSERVE'
    }]);
    await expect(Promise.resolve().then(() => publish.handler({
      groupWid: 'authorized@g.us',
      question: 'Climbing?',
      options: ['Yes', 'No']
    } as never, { ...call, method: 'publish' } as never))).rejects.toMatchObject({
      certainty: 'not_sent',
      code: 'delivery_rejected'
    });
    expect(transport.sentMessages).toEqual([]);

    coveredGroupsForScope.mockRejectedValueOnce(new Error('scope registry unavailable'));
    await expect(Promise.resolve().then(() => publish.handler({
      groupWid: 'authorized@g.us',
      question: 'Climbing?',
      options: ['Yes', 'No']
    } as never, { ...call, method: 'publish' } as never))).rejects.toMatchObject({
      certainty: 'not_sent',
      code: 'delivery_rejected',
      cause: expect.any(Error)
    });
    expect(transport.sentMessages).toEqual([]);
  });

  it('rejects a poll when asynchronous preflight crosses the immutable send cutoff', async () => {
    const transport = new MockTransportAdapter();
    let now = new Date('2026-08-10T09:59:59.000Z');
    const sendPoll = vi.spyOn(transport, 'sendPoll');
    vi.spyOn(transport, 'getGroupCapabilities').mockImplementation(async () => {
      now = new Date('2026-08-10T10:00:00.000Z');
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
    });

    await expect(publishDoasPoll({
      sender: transport,
      audit: { record: vi.fn().mockResolvedValue(undefined) },
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({ enabled: true }),
      now: () => now
    }, {
      actorWid: 'admin@c.us',
      actorIdentityId: 'identity-admin',
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      question: 'Climbing?',
      options: ['Yes', 'No'],
      idempotencyKey: 'poll-assistant:publish:poll-1:round:1',
      notAfter: '2026-08-10T10:00:00.000Z'
    })).rejects.toMatchObject({
      certainty: 'not_sent',
      code: 'send_constraint_expired'
    });
    expect(sendPoll).not.toHaveBeenCalled();
  });

  it('allows poll capability preflight to exceed the registry default deadline', async () => {
    vi.useFakeTimers();
    const transport = new MockTransportAdapter();
    const originalGetGroupCapabilities = transport.getGroupCapabilities.bind(transport);
    let markCapabilityEntered!: () => void;
    const capabilityEntered = new Promise<void>((resolve) => {
      markCapabilityEntered = resolve;
    });
    const getGroupCapabilities = vi.spyOn(transport, 'getGroupCapabilities').mockImplementation(async () => {
      markCapabilityEntered();
      await new Promise<void>((resolve) => setTimeout(resolve, 10_001));
      return originalGetGroupCapabilities();
    });
    const sendPoll = vi.spyOn(transport, 'sendPoll');
    const audit = { record: vi.fn().mockResolvedValue(undefined) };
    const registrations = registerDoasServices({
      platform: { transport },
      audit,
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({ enabled: true }),
      coveredGroupsForScope: vi.fn().mockResolvedValue([{
        scopeId: 'scope-1',
        groupId: 'group-id',
        groupWid: 'group@g.us',
        managementMode: 'MANAGE'
      }])
    } as never);
    const registry = new PluginServiceRegistry({
      pluginManager: { isEnabled: vi.fn().mockResolvedValue(true) },
      identityAddresses: {
        resolveStableIdentityById: vi.fn(async (identityId: string) =>
          identityAddressResolution(
            'admin@c.us',
            ['admin@c.us'],
            undefined,
            undefined,
            identityId
          ))
      },
      audit,
      logger,
      defaultTimeoutMs: 10_000
    });
    registry.register({ manifest: doasManifest }, registrations);

    const call = registry.forPlugin('official.poll-assistant').call({
      serviceId: 'official.doas.poll.v1',
      method: DOAS_POLL_PUBLISH_METHOD,
      scopeId: 'scope-1',
      actorIdentityId: 'identity-admin',
      groupId: 'group-id',
      groupWid: 'group@g.us',
      input: {
        groupWid: 'group@g.us',
        question: 'Climbing?',
        options: ['Yes', 'No']
      }
    });

    await capabilityEntered;
    await vi.advanceTimersByTimeAsync(10_001);
    await expect(call).resolves.toMatchObject({ messageId: expect.any(String) });
    expect(getGroupCapabilities).toHaveBeenCalledTimes(1);
    expect(sendPoll).toHaveBeenCalledTimes(1);
  });

  it('allows poll receipt reconciliation to exceed the registry default deadline', async () => {
    vi.useFakeTimers();
    let markReceiptReadEntered!: () => void;
    const receiptReadEntered = new Promise<void>((resolve) => {
      markReceiptReadEntered = resolve;
    });
    const getPollSendReceipt = vi.fn(async () => {
      markReceiptReadEntered();
      await new Promise<void>((resolve) => setTimeout(resolve, 10_001));
      return { status: 'absent' as const, providerId: 'whatsmeow' };
    });
    const transport = Object.assign(new MockTransportAdapter(), { getPollSendReceipt });
    const audit = { record: vi.fn().mockResolvedValue(undefined) };
    const registrations = registerDoasServices({
      platform: { transport },
      audit,
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({ enabled: true }),
      coveredGroupsForScope: vi.fn().mockResolvedValue([{
        scopeId: 'scope-1',
        groupId: 'group-id',
        groupWid: 'group@g.us',
        managementMode: 'MANAGE'
      }])
    } as never);
    const registry = new PluginServiceRegistry({
      pluginManager: { isEnabled: vi.fn().mockResolvedValue(true) },
      identityAddresses: {
        resolveStableIdentityById: vi.fn(async (identityId: string) =>
          identityAddressResolution(
            'admin@c.us',
            ['admin@c.us'],
            undefined,
            undefined,
            identityId
          ))
      },
      audit,
      logger,
      defaultTimeoutMs: 10_000
    });
    registry.register({ manifest: doasManifest }, registrations);

    const call = registry.forPlugin('official.poll-assistant').call({
      serviceId: 'official.doas.poll.v1',
      method: DOAS_POLL_RECONCILE_METHOD,
      scopeId: 'scope-1',
      actorIdentityId: 'identity-admin',
      groupId: 'group-id',
      groupWid: 'group@g.us',
      input: {
        groupWid: 'group@g.us',
        idempotencyKey: 'poll-assistant:publish:poll-1:round:1'
      }
    });

    await receiptReadEntered;
    await vi.advanceTimersByTimeAsync(10_001);
    await expect(call).resolves.toEqual({ status: 'absent', providerId: 'whatsmeow' });
    expect(getPollSendReceipt).toHaveBeenCalledTimes(1);
  });

  it('quiesces a timed-out deferred authorization preflight before poll delivery', async () => {
    let releaseGroupLookup!: () => void;
    const groupLookup = new Promise<void>((resolve) => {
      releaseGroupLookup = resolve;
    });
    let observedAbort!: () => void;
    const handlerAborted = new Promise<void>((resolve) => {
      observedAbort = resolve;
    });
    const transport = new MockTransportAdapter();
    const sendPoll = vi.spyOn(transport, 'sendPoll');
    const audit = { record: vi.fn().mockResolvedValue(undefined) };
    const registrations = registerDoasServices({
      platform: { transport },
      audit,
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({ enabled: true }),
      coveredGroupsForScope: vi.fn(async () => {
        await groupLookup;
        return [{
          scopeId: 'scope-1',
          groupId: 'group-id',
          groupWid: 'group@g.us',
          managementMode: 'MANAGE'
        }];
      })
    } as never);
    const publish = registrations[0]!.methods.find((method) => method.name === 'publish')!;
    // Test-only override: production Doas methods no longer inherit the registry default.
    (publish as { timeoutMs: number }).timeoutMs = 5;
    const originalPublish = publish.handler;
    publish.handler = async (input, call) => {
      call.signal?.addEventListener('abort', observedAbort, { once: true });
      return originalPublish(input, call);
    };
    const registry = new PluginServiceRegistry({
      pluginManager: { isEnabled: vi.fn().mockResolvedValue(true) },
      identityAddresses: {
        resolveStableIdentityById: vi.fn(async (identityId: string) =>
          identityAddressResolution(
            'admin@c.us',
            ['admin@c.us'],
            undefined,
            undefined,
            identityId
          ))
      },
      audit,
      logger,
      defaultTimeoutMs: 60_000
    });
    registry.register({ manifest: doasManifest }, registrations);

    const call = registry.forPlugin('official.poll-assistant').call({
      serviceId: 'official.doas.poll.v1',
      method: 'publish',
      scopeId: 'scope-1',
      actorIdentityId: 'identity-admin',
      groupId: 'group-id',
      groupWid: 'group@g.us',
      input: {
        groupWid: 'group@g.us',
        question: 'Climbing?',
        options: ['Yes', 'No']
      }
    });

    await handlerAborted;
    expect(sendPoll).not.toHaveBeenCalled();
    releaseGroupLookup();
    await expect(call).rejects.toMatchObject({
      certainty: 'not_sent',
      code: 'delivery_rejected'
    });
    expect(sendPoll).not.toHaveBeenCalled();
  });

  it('resolves enrolled community child groups for fan-out', async () => {
    const db = {
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'community-group',
          chatId: 'community@g.us',
          displayName: 'Community',
          communityMetadata: null
        })),
        findMany: vi.fn(async () => [
          {
            id: 'child-a',
            chatId: 'child-a@g.us',
            displayName: 'Child A',
            communityMetadata: { linkedParentChatId: 'community@g.us' }
          },
          {
            id: 'child-b',
            chatId: 'child-b@g.us',
            displayName: 'Child B',
            communityMetadata: { linkedParentChatId: 'community@g.us' }
          }
        ])
      }
    };

    await expect(resolveDoasFanoutTargets({
      rootGroupWid: 'community@g.us',
      mode: 'children',
      includeParentByDefault: false,
      db: db as never,
      whatsAppAccountId: 'test-bot',
      runtimeBindingId: 'test-bot'
    })).resolves.toEqual([
      { groupId: 'child-a', groupWid: 'child-a@g.us', label: 'Child A' },
      { groupId: 'child-b', groupWid: 'child-b@g.us', label: 'Child B' }
    ]);
    expect(db.groupRegistry.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        runtimeBindingId: 'test-bot',
        enrollmentStatus: EnrollmentStatus.ENROLLED,
        communityMetadata: { is: { linkedParentChatId: 'community@g.us' } }
      })
    }));
  });
});
