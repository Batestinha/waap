import { createHash } from 'node:crypto';
import { HOST_CONTRACTS, LEGACY_PROVIDERS, type HostContractManifest } from '../../pluginRuntime/hostContracts';
import { moveScopeArchivePolicy, restoreScopeArchivePolicy, type ArchivePolicyTransferReceipt } from '../../chatArchive/archivePolicyTransfer';
import { EnrollmentStatus, ManagementMode, Prisma, type PrismaClient } from '@prisma/client';

/**
 * Moves a scope (a community or a standalone group) to another bot account, keeping its ID so every
 * link to it keeps working: platform allowlists, plugin data keyed by scope, calendar feeds.
 *
 * Host rows keyed by the scope follow the new owner on their own. Rows keyed by the account or the
 * runtime binding are re-keyed here; the scope's groups are mapped by WhatsApp chat ID to the target
 * binding's group registry. Archived history stays where it was observed: moving a link makes the
 * archive triggers close the source binding's scope link and open the target's. Plugin databases move
 * through the plugins themselves (`onScopeTransfer`), not here.
 *
 * `plan` only reads. `apply` re-checks the plan, writes in one transaction and records a receipt that
 * `rollback` reverses.
 */

export interface ScopeTransferEndpoint {
  accountId: string;
  bindingId: string;
}

export interface ScopeTransferGroupPlan {
  chatId: string;
  displayName: string;
  sourceGroupId: string;
  /** Existing target registry row, or undefined when the transfer creates it. */
  targetGroupId?: string | undefined;
  enrollmentStatus: string;
  managementMode: string;
  directlyAttached: boolean;
  inheritedFromChatId?: string | undefined;
  derivedByPluginId?: string | undefined;
  /** Latest capability snapshot of the target bot in this group; null when never observed. */
  targetAdmin: boolean | null;
  /** The source group is linked to another scope of the source account and keeps its mode. */
  sharedOnSource: boolean;
}

export interface ScopeTransferPlan {
  schemaVersion: 1;
  scopeId: string;
  scopeName: string;
  from: ScopeTransferEndpoint;
  to: ScopeTransferEndpoint;
  groups: ScopeTransferGroupPlan[];
  coverageGrants: Array<{ rootChatId: string; pluginId: string; enabled: boolean; targetExists: boolean }>;
  /** Plugins enabled for the scope: they follow it and act through the target bot after apply. */
  enabledPlugins: string[];
  rekeyed: Record<string, number>;
  /** Rebuilt by the target's participant sync. */
  dropped: { identityAccessRecords: number };
  /** Left on the source and reported: they reference the source bot's own chats and messages. */
  leftOnSource: { activeFlowSessions: number; activeWorkflowRuns: number };
  archive: { openSourceLinks: number };
  /** Anything that must be resolved before apply. */
  blockers: string[];
  /** Applied with a stated resolution; listed so the operator sees them. */
  notes: string[];
  fingerprint: string;
}

export interface ScopeTransferReceipt {
  transferId: string;
  appliedAt: string;
  createdTargetGroupIds: string[];
  /** Source group id → target group id, for steps that follow (plugin jobs). */
  groupMap: Record<string, string>;
  updatedTargetGroups: Array<{ id: string; enrollmentStatus: string; managementMode: string }>;
  observedSourceGroups: Array<{ id: string; managementMode: string }>;
  scopeGroupMoves: Array<{ id: string; groupId: string; inheritedFromCommunityGroupId: string | null }>;
  createdGrantIds: string[];
  disabledSourceGrantIds: string[];
  /** Target grants that already existed and took the source grant's state (previous value kept for rollback; 12-01). */
  updatedTargetGrants?: Array<{ id: string; enabled: boolean }> | undefined;
  rekeyedIds: Record<string, string[]>;
  remappedGroupIdFields: Array<{ table: 'AccessRestriction'; id: string; previous: unknown }>;
  personality?: { id: string; botIdentityId: string } | undefined;
  voiceAssignment?: { botIdentityId: string; scopeId: string; voiceId: string; assignedAt: string } | undefined;
  droppedAccessRecords: number;
  /** Plugins enabled for the scope at apply: from now on they act through the target bot. */
  enabledPlugins: string[];
  /** The scope's archive settings (chatArchive.policy entry) carried to the target account; absent before 12-01. */
  archivePolicy?: ArchivePolicyTransferReceipt | undefined;
}

type Db = PrismaClient;

/** A scope where a workspace-registration owner (declared host contract, else the legacy owners) is enabled. */
async function isRegistrationScope(db: Db, scopeId: string): Promise<boolean> {
  const installations = await db.pluginInstallation.findMany({ where: { status: 'INSTALLED' }, select: { pluginId: true, packageManifestJson: true } });
  const manifests = installations.map((row) => ({ pluginId: row.pluginId,
    hostContracts: ((row.packageManifestJson as { hostContracts?: unknown } | null)?.hostContracts ?? []) as HostContractManifest['hostContracts'] }));
  const declared = manifests.filter((manifest) => (manifest.hostContracts ?? []).some((entry) => entry.contract === HOST_CONTRACTS.workspaceRegistration));
  const owners = declared.length ? declared.map((manifest) => manifest.pluginId) : LEGACY_PROVIDERS.workspaceRegistration.map((entry) => entry.pluginId);
  return (await db.pluginInstance.count({ where: { botProfileId: scopeId, pluginId: { in: owners }, enabled: true } })) > 0;
}

async function endpointFor(db: Db, bindingId: string): Promise<ScopeTransferEndpoint & { desiredRunning: boolean; botIdentityId: string | null }> {
  const binding = await db.runtimeBinding.findUnique({
    where: { id: bindingId },
    select: { id: true, whatsAppAccountId: true, desiredRunning: true, account: { select: { identityId: true } } }
  });
  if (!binding) throw new Error(`Unknown runtime binding: ${bindingId}`);
  return { accountId: binding.whatsAppAccountId, bindingId: binding.id, desiredRunning: binding.desiredRunning, botIdentityId: binding.account?.identityId ?? null };
}

/**
 * Roles a bot holds through its host configuration (env file and binding row), not its database. A scope these
 * roles name cannot simply leave: 12-01 the T&M move left the source with an archive website listing a scope it no
 * longer owned (startup refused) and a login-code/registration sender with no registration scope (logins down).
 */
export interface ScopeTransferHostRoles {
  /** Scopes the bot's members' archive website serves (active mode only). */
  chatArchiveScopeIds: string[];
  /** The bot is the login-code (MFA) and workspace-registration sender. */
  registrationSender: boolean;
}

export async function planScopeAccountTransfer(db: Db, input: {
  scopeId: string; toBindingId: string;
  /** The console's view of each binding's host roles; absent in tools without access to the env files. */
  hostRoles?: ((bindingId: string) => Promise<ScopeTransferHostRoles | undefined>) | undefined;
}): Promise<ScopeTransferPlan> {
  const scope = await db.botProfile.findUnique({ where: { id: input.scopeId }, select: { id: true, name: true, whatsAppAccountId: true } });
  if (!scope) throw new Error(`Bot Profile not found: ${input.scopeId}`);
  const sourceBinding = await db.runtimeBinding.findUnique({ where: { whatsAppAccountId: scope.whatsAppAccountId }, select: { id: true } });
  if (!sourceBinding) throw new Error(`This Bot Profile belongs to account ${scope.whatsAppAccountId}, which has no runtime binding.`);
  const from = await endpointFor(db, sourceBinding.id);
  const to = await endpointFor(db, input.toBindingId);
  const blockers: string[] = [];
  const notes: string[] = [];
  if (from.bindingId === to.bindingId) blockers.push('This Bot Profile already belongs to the target account.');
  if (from.desiredRunning) blockers.push(`Stop the source runtime ${from.bindingId} first: its bot must stop using this Bot Profile while it moves.`);
  if (!to.botIdentityId) blockers.push(`The target account ${to.accountId} has no linked bot identity.`);
  if (input.hostRoles && from.bindingId !== to.bindingId) {
    const roles = await input.hostRoles(from.bindingId).catch(() => undefined);
    if (!roles) {
      notes.push(`The source's host roles could not be read; check its archive website and login-code sender settings before applying.`);
    } else {
      if (roles.chatArchiveScopeIds.includes(scope.id)) {
        blockers.push(`The source bot’s member archive site serves this Bot Profile. Move the website role to the target first so the source bot can start after the move.`);
      }
      if (roles.registrationSender && await isRegistrationScope(db, scope.id)) {
        blockers.push(`The source bot handles login codes and registration for this Bot Profile. Move the login-code sender, Workspace connector and registration provisioner roles to the target first to keep both services working.`);
      }
    }
  }

  const links = await db.chatProfile.findMany({
    where: { botProfileId: scope.id },
    select: {
      id: true, directlyAttached: true, derivedByPluginId: true,
      inheritedFromCommunityGroup: { select: { chatId: true } },
      group: { select: { id: true, chatId: true, displayName: true, enrollmentStatus: true, managementMode: true, runtimeBindingId: true } }
    },
    orderBy: { id: 'asc' }
  });
  const foreign = links.filter((link) => link.group.runtimeBindingId !== from.bindingId);
  if (foreign.length) blockers.push(`${foreign.length} group links in this Bot Profile are outside the source runtime.`);
  const chatIds = links.map((link) => link.group.chatId);
  const targets = await db.groupRegistry.findMany({
    where: { runtimeBindingId: to.bindingId, chatId: { in: chatIds } },
    select: { id: true, chatId: true, capabilitySnapshots: { orderBy: { checkedAt: 'desc' }, take: 1, select: { botIsAdmin: true } } }
  });
  const targetByChat = new Map(targets.map((row) => [row.chatId, row]));
  const shared = await db.chatProfile.findMany({
    where: { groupId: { in: links.map((link) => link.group.id) }, botProfileId: { not: scope.id } },
    select: { groupId: true }
  });
  const sharedIds = new Set(shared.map((row) => row.groupId));
  const groups: ScopeTransferGroupPlan[] = links.map((link) => {
    const target = targetByChat.get(link.group.chatId);
    return {
      chatId: link.group.chatId,
      displayName: link.group.displayName,
      sourceGroupId: link.group.id,
      ...(target ? { targetGroupId: target.id } : {}),
      enrollmentStatus: link.group.enrollmentStatus,
      managementMode: link.group.managementMode,
      directlyAttached: link.directlyAttached,
      ...(link.inheritedFromCommunityGroup ? { inheritedFromChatId: link.inheritedFromCommunityGroup.chatId } : {}),
      ...(link.derivedByPluginId ? { derivedByPluginId: link.derivedByPluginId } : {}),
      targetAdmin: target?.capabilitySnapshots[0]?.botIsAdmin ?? null,
      sharedOnSource: sharedIds.has(link.group.id)
    };
  });
  const notAdmin = groups.filter((group) => group.enrollmentStatus === 'ENROLLED' && group.targetAdmin !== true);
  if (notAdmin.length) notes.push(`The target bot is not a known admin of ${notAdmin.length} managed group(s): ${notAdmin.map((group) => group.displayName).join(', ')}. Their links move; the bot acts there once it is admin.`);
  const targetScopeLinks = await db.chatProfile.count({ where: { botProfileId: scope.id, group: { runtimeBindingId: to.bindingId } } });
  if (targetScopeLinks) blockers.push(`This Bot Profile already has ${targetScopeLinks} group link(s) on the target binding.`);

  const rootGroupIds = links.filter((link) => link.directlyAttached).map((link) => link.group.id);
  const grants = await db.topologyCoverageGrant.findMany({
    where: { runtimeBindingId: from.bindingId, rootGroupId: { in: rootGroupIds } },
    select: { pluginId: true, enabled: true, rootGroup: { select: { chatId: true } } }
  });
  const targetGrants = await db.topologyCoverageGrant.findMany({
    where: { runtimeBindingId: to.bindingId, rootGroup: { chatId: { in: grants.map((grant) => grant.rootGroup.chatId) } } },
    select: { pluginId: true, enabled: true, rootGroup: { select: { chatId: true } } }
  });
  const coverageGrants = grants.map((grant) => ({
    rootChatId: grant.rootGroup.chatId, pluginId: grant.pluginId, enabled: grant.enabled,
    targetExists: targetGrants.some((row) => row.pluginId === grant.pluginId && row.rootGroup.chatId === grant.rootGroup.chatId)
  }));
  for (const grant of coverageGrants.filter((row) => row.targetExists)) {
    const target = targetGrants.find((row) => row.pluginId === grant.pluginId && row.rootGroup.chatId === grant.rootChatId);
    notes.push(target && target.enabled !== grant.enabled
      ? `The target's ${grant.pluginId} coverage grant for ${grant.rootChatId} is ${target.enabled ? 'enabled' : 'disabled'}; it takes the source's state (${grant.enabled ? 'enabled' : 'disabled'}).`
      : `The target already has a ${grant.pluginId} coverage grant for ${grant.rootChatId}; it is kept as it is.`);
  }

  // Coverage must be plugin-owned: a link derived without a deciding plugin cannot be re-created on
  // the target by anyone. Convert the source's coverage to its plugin first.
  const legacyDerived = links.filter((link) => link.inheritedFromCommunityGroup && !link.derivedByPluginId).length;
  if (legacyDerived) blockers.push(`${legacyDerived} inherited link(s) were derived by the host, not a plugin: convert the source's topology coverage to its plugin first.`);
  const outboxInFlight = await db.outboxMessage.count({ where: { runtimeBindingId: from.bindingId, chatId: { in: chatIds }, status: { in: ['PENDING', 'RETRYING'] } } });
  if (outboxInFlight) blockers.push(`${outboxInFlight} outgoing messages to chats covered by this Bot Profile are pending on the source. Let them finish or cancel them first.`);
  notes.push('After the move, start the target runtime before opening this Bot Profile in the console. The console sends page and plugin requests through the bot that owns it.');
  notes.push("WhatsApp sees the target bot as a new sender. Its private-message guard starts empty: someone who runs a command becomes a requester for a few hours and only waits behind the hourly new-chat budget, but unsolicited private messages (newcomer welcomes, private reminders, nudges) to people who never wrote to the target bot are capped as first contacts per day. Contacts are not copied: that would bypass the guard.");
  notes.push("Plugin jobs and plugin databases move in their own steps (jobs: stop the source first; databases: each plugin's onScopeTransfer).");

  const sourceScoped = { runtimeBindingId: from.bindingId, scopeId: scope.id };
  const [localeSource, localeTarget, packs, identityConfigs, personality, targetPersonality, restrictions, quota, rateLimits, threads, threadMessages,
    accessRecords, flows, workflows, archiveLinks] = await Promise.all([
    db.localePreference.count({ where: { whatsAppAccountId: from.accountId, subjectKind: 'SCOPE', subjectId: scope.id } }),
    db.localePreference.count({ where: { whatsAppAccountId: to.accountId, subjectKind: 'SCOPE', subjectId: scope.id } }),
    db.languagePackInstallation.count({ where: { whatsAppAccountId: from.accountId, scopeKind: 'SCOPE', scopeId: scope.id } }),
    db.pluginIdentityConfig.count({ where: { whatsAppAccountId: from.accountId, botProfileId: scope.id } }),
    db.assistantVoiceAssignment.count({ where: { scopeId: scope.id, botIdentityId: from.botIdentityId ?? '', voiceId: { not: null } } }),
    db.assistantVoiceAssignment.count({ where: { scopeId: scope.id, botIdentityId: to.botIdentityId ?? '' } }),
    db.accessRestriction.count({ where: sourceScoped }),
    db.pluginQuotaUsage.count({ where: sourceScoped }),
    db.actionRateLimit.count({ where: sourceScoped }),
    db.assistantThread.count({ where: sourceScoped }),
    db.assistantThreadMessage.count({ where: sourceScoped }),
    db.identityAccessRecord.count({ where: sourceScoped }),
    db.flowSession.count({ where: { ...sourceScoped, status: 'ACTIVE' } }),
    db.workflowRun.count({ where: { ...sourceScoped, status: { notIn: ['completed', 'failed', 'cancelled'] } } }),
    db.waChatArchiveScopeLink.count({ where: { runtimeBindingId: from.bindingId, scopeId: scope.id, validUntil: null } })
  ]);
  if (localeSource && localeTarget) blockers.push('Both accounts have a language preference for this Bot Profile.');
  if (personality && targetPersonality) notes.push("The target bot already has an assistant personality for this Bot Profile. The source personality stays with the source bot.");

  const body = {
    schemaVersion: 1 as const,
    scopeId: scope.id,
    scopeName: scope.name,
    from: { accountId: from.accountId, bindingId: from.bindingId },
    to: { accountId: to.accountId, bindingId: to.bindingId },
    groups,
    coverageGrants,
    enabledPlugins: (await db.pluginInstance.findMany({ where: { botProfileId: scope.id, enabled: true }, select: { pluginId: true }, orderBy: { pluginId: 'asc' } }))
      .map((row) => row.pluginId),
    rekeyed: {
      localePreference: localeSource, languagePacks: packs, pluginIdentityConfigs: identityConfigs,
      assistantPersonality: targetPersonality ? 0 : personality, accessRestrictions: restrictions,
      pluginQuotaUsage: quota, actionRateLimits: rateLimits, assistantThreads: threads, assistantThreadMessages: threadMessages
    },
    dropped: { identityAccessRecords: accessRecords },
    leftOnSource: { activeFlowSessions: flows, activeWorkflowRuns: workflows },
    archive: { openSourceLinks: archiveLinks },
    blockers,
    notes
  };
  return { ...body, fingerprint: createHash('sha256').update(JSON.stringify(body)).digest('hex') };
}

const remapIds = (value: unknown, map: Map<string, string>): unknown =>
  Array.isArray(value) ? value.map((id) => (typeof id === 'string' ? map.get(id) ?? id : id)) : value;

export async function applyScopeAccountTransfer(db: Db, input: {
  scopeId: string;
  toBindingId: string;
  /** The fingerprint of the plan the operator reviewed. */
  fingerprint: string;
  actor: string;
  reason: string;
  now?: Date | undefined;
  /** The same host-role view the plan used (the fingerprint covers its blockers and notes). */
  hostRoles?: ((bindingId: string) => Promise<ScopeTransferHostRoles | undefined>) | undefined;
}): Promise<ScopeTransferReceipt> {
  const plan = await planScopeAccountTransfer(db, input);
  if (plan.fingerprint !== input.fingerprint) throw new Error('The Bot Profile changed after this transfer was planned. Generate a new plan and review it.');
  if (plan.blockers.length) throw new Error(`Refusing to transfer: ${plan.blockers.join(' ')}`);
  const now = input.now ?? new Date();
  const to = await endpointFor(db, input.toBindingId);
  return db.$transaction(async (tx) => {
    const record = await tx.scopeAccountTransfer.create({
      data: {
        scopeId: plan.scopeId, fromAccountId: plan.from.accountId, toAccountId: plan.to.accountId,
        fromBindingId: plan.from.bindingId, toBindingId: plan.to.bindingId, status: 'applying',
        actor: input.actor, reason: input.reason, planJson: plan as unknown as Prisma.InputJsonValue
      }
    });
    const receipt: ScopeTransferReceipt = {
      transferId: record.id, appliedAt: now.toISOString(), createdTargetGroupIds: [], groupMap: {}, updatedTargetGroups: [], observedSourceGroups: [],
      scopeGroupMoves: [], createdGrantIds: [], disabledSourceGrantIds: [], rekeyedIds: {},
      remappedGroupIdFields: [], droppedAccessRecords: 0, enabledPlugins: plan.enabledPlugins
    };

    // 1. Groups: the target binding's registry row for each chat, with the source's enrollment and mode.
    const groupMap = new Map<string, string>();
    for (const group of plan.groups) {
      const source = await tx.groupRegistry.findUniqueOrThrow({ where: { id: group.sourceGroupId }, include: { communityMetadata: true } });
      let targetId = group.targetGroupId;
      if (!targetId) {
        const created = await tx.groupRegistry.create({
          data: { runtimeBindingId: plan.to.bindingId, chatId: source.chatId, displayName: source.displayName,
            enrollmentStatus: source.enrollmentStatus, managementMode: source.managementMode }
        });
        targetId = created.id;
        receipt.createdTargetGroupIds.push(created.id);
        if (source.communityMetadata) {
          const { id: _id, groupId: _groupId, rawJson, metadataKeysJson, ...metadata } = source.communityMetadata;
          await tx.groupCommunityMetadata.create({ data: { ...metadata, groupId: created.id,
            metadataKeysJson: metadataKeysJson as Prisma.InputJsonValue,
            rawJson: rawJson === null ? Prisma.JsonNull : rawJson as Prisma.InputJsonValue } });
        }
      } else {
        const target = await tx.groupRegistry.findUniqueOrThrow({ where: { id: targetId }, select: { enrollmentStatus: true, managementMode: true } });
        if (target.enrollmentStatus !== source.enrollmentStatus || target.managementMode !== source.managementMode) {
          receipt.updatedTargetGroups.push({ id: targetId, enrollmentStatus: target.enrollmentStatus, managementMode: target.managementMode });
          await tx.groupRegistry.update({ where: { id: targetId }, data: { enrollmentStatus: source.enrollmentStatus, managementMode: source.managementMode } });
        }
      }
      groupMap.set(source.id, targetId);
      receipt.groupMap[source.id] = targetId;
      if (!group.sharedOnSource && source.managementMode !== ManagementMode.OBSERVE) {
        receipt.observedSourceGroups.push({ id: source.id, managementMode: source.managementMode });
        await tx.groupRegistry.update({ where: { id: source.id }, data: { managementMode: ManagementMode.OBSERVE } });
      }
    }
    // 2. Scope links move in place, so rows that point at them (assistant rooms) stay valid.
    const links = await tx.chatProfile.findMany({ where: { botProfileId: plan.scopeId }, select: { id: true, groupId: true, inheritedFromCommunityGroupId: true } });
    for (const link of links) {
      receipt.scopeGroupMoves.push({ id: link.id, groupId: link.groupId, inheritedFromCommunityGroupId: link.inheritedFromCommunityGroupId });
      await tx.chatProfile.update({ where: { id: link.id }, data: {
        groupId: groupMap.get(link.groupId)!,
        inheritedFromCommunityGroupId: link.inheritedFromCommunityGroupId ? groupMap.get(link.inheritedFromCommunityGroupId) ?? null : null
      } });
    }
    // 3. Coverage: the same plugin decides for the target's root; the source's grant stops deciding.
    for (const grant of await tx.topologyCoverageGrant.findMany({ where: { runtimeBindingId: plan.from.bindingId, rootGroupId: { in: [...groupMap.keys()] } } })) {
      const targetRoot = groupMap.get(grant.rootGroupId)!;
      const existing = await tx.topologyCoverageGrant.findUnique({ where: { rootGroupId_pluginId: { rootGroupId: targetRoot, pluginId: grant.pluginId } } });
      if (!existing) {
        const created = await tx.topologyCoverageGrant.create({ data: { runtimeBindingId: plan.to.bindingId, rootGroupId: targetRoot,
          pluginId: grant.pluginId, enabled: grant.enabled, source: 'scope-transfer' } });
        receipt.createdGrantIds.push(created.id);
      } else if (existing.enabled !== grant.enabled) {
        // 12-01: MAG's grant had been disabled by the 11-30 move away; keeping it disabled left no enabled grant
        // anywhere, so the first coverage pass withdrew derived links and plugins lost the community root.
        (receipt.updatedTargetGrants ??= []).push({ id: existing.id, enabled: existing.enabled });
        await tx.topologyCoverageGrant.update({ where: { id: existing.id }, data: { enabled: grant.enabled } });
      }
      if (grant.enabled) {
        await tx.topologyCoverageGrant.update({ where: { id: grant.id }, data: { enabled: false } });
        receipt.disabledSourceGrantIds.push(grant.id);
      }
    }
    // 4. Ownership and the rows keyed by account or binding.
    await tx.botProfile.update({ where: { id: plan.scopeId }, data: { whatsAppAccountId: plan.to.accountId } });
    const ids = async (name: string, rows: Promise<Array<{ id: string }>>) => { receipt.rekeyedIds[name] = (await rows).map((row) => row.id); return receipt.rekeyedIds[name]!; };
    const accountScoped = { whatsAppAccountId: plan.from.accountId };
    await tx.localePreference.updateMany({ where: { id: { in: await ids('LocalePreference', tx.localePreference.findMany({ where: { ...accountScoped, subjectKind: 'SCOPE', subjectId: plan.scopeId }, select: { id: true } })) } }, data: { whatsAppAccountId: plan.to.accountId } });
    await tx.languagePackInstallation.updateMany({ where: { id: { in: await ids('LanguagePackInstallation', tx.languagePackInstallation.findMany({ where: { ...accountScoped, scopeKind: 'SCOPE', scopeId: plan.scopeId }, select: { id: true } })) } }, data: { whatsAppAccountId: plan.to.accountId } });
    await tx.pluginIdentityConfig.updateMany({ where: { id: { in: await ids('PluginIdentityConfig', tx.pluginIdentityConfig.findMany({ where: { ...accountScoped, botProfileId: plan.scopeId }, select: { id: true } })) } }, data: { whatsAppAccountId: plan.to.accountId } });
    if (plan.rekeyed.assistantPersonality && to.botIdentityId) {
      const source = await tx.assistantVoiceAssignment.findFirst({ where: { scopeId: plan.scopeId,
        bot: { whatsAppAccount: { id: plan.from.accountId } } }, select: { voiceId: true } });
      if (source?.voiceId) {
        const assignment = { botIdentityId: to.botIdentityId, scopeId: plan.scopeId, voiceId: source.voiceId };
        const written = await tx.assistantVoiceAssignment.createMany({ data: [{ ...assignment, assignedAt: now }], skipDuplicates: true });
        if (written.count) receipt.voiceAssignment = { ...assignment, assignedAt: now.toISOString() };
      }
    }
    const bindingScoped = { runtimeBindingId: plan.from.bindingId, scopeId: plan.scopeId };
    for (const row of await tx.accessRestriction.findMany({ where: bindingScoped, select: { id: true, allowedGroupIds: true } })) {
      receipt.remappedGroupIdFields.push({ table: 'AccessRestriction', id: row.id, previous: row.allowedGroupIds });
      await tx.accessRestriction.update({ where: { id: row.id }, data: { runtimeBindingId: plan.to.bindingId,
        allowedGroupIds: remapIds(row.allowedGroupIds, groupMap) as Prisma.InputJsonValue } });
    }
    const rebind = { runtimeBindingId: plan.to.bindingId };
    await tx.pluginQuotaUsage.updateMany({ where: { id: { in: await ids('PluginQuotaUsage', tx.pluginQuotaUsage.findMany({ where: bindingScoped, select: { id: true } })) } }, data: rebind });
    await tx.actionRateLimit.updateMany({ where: { id: { in: await ids('ActionRateLimit', tx.actionRateLimit.findMany({ where: bindingScoped, select: { id: true } })) } }, data: rebind });
    await tx.assistantThread.updateMany({ where: { id: { in: await ids('AssistantThread', tx.assistantThread.findMany({ where: bindingScoped, select: { id: true } })) } }, data: rebind });
    await tx.assistantThreadMessage.updateMany({ where: { id: { in: await ids('AssistantThreadMessage', tx.assistantThreadMessage.findMany({ where: bindingScoped, select: { id: true } })) } }, data: rebind });
    receipt.droppedAccessRecords = (await tx.identityAccessRecord.deleteMany({ where: bindingScoped })).count;
    // The scope's archive settings (bot messages, commands, member access, website notice) go with it.
    receipt.archivePolicy = await moveScopeArchivePolicy(tx, { scopeId: plan.scopeId, fromAccountId: plan.from.accountId, toAccountId: plan.to.accountId });
    // 5. Archive: the ScopeGroup triggers closed the source's archive links and opened the target's
    // as the links moved (wabp_archive_scope_group_lifecycle); history stays where it was observed.
    await tx.scopeAccountTransfer.update({ where: { id: record.id }, data: {
      status: 'applied', appliedAt: now, receiptJson: receipt as unknown as Prisma.InputJsonValue
    } });
    await tx.auditLog.create({ data: { action: 'scope.account_transfer.applied', scopeId: plan.scopeId,
      targetJson: { transferId: record.id, from: plan.from, to: plan.to } as unknown as Prisma.InputJsonValue,
      metadataJson: { actor: input.actor, reason: input.reason, fingerprint: plan.fingerprint } } });
    return receipt;
  }, { timeout: 60_000 });
}

/**
 * Reverses an applied transfer from its receipt: the scope, its links and the re-keyed rows go back to
 * the source. Target groups it
 * changed get their previous state back; groups it created are left observed. Moving the links back
 * closes the target's archive links and opens new ones for the source (archive triggers).
 */
export async function rollbackScopeAccountTransfer(db: Db, input: { transferId: string; actor: string; reason: string; now?: Date | undefined }): Promise<{ transferId: string; rolledBackAt: string }> {
  const now = input.now ?? new Date();
  return db.$transaction(async (tx) => {
    const record = await tx.scopeAccountTransfer.findUniqueOrThrow({ where: { id: input.transferId } });
    if (record.status !== 'applied' || !record.receiptJson) throw new Error(`Transfer ${record.id} is ${record.status}; only an applied transfer can be rolled back.`);
    const receipt = record.receiptJson as unknown as ScopeTransferReceipt;
    const scope = await tx.botProfile.findUniqueOrThrow({ where: { id: record.scopeId }, select: { whatsAppAccountId: true } });
    if (scope.whatsAppAccountId !== record.toAccountId) throw new Error('The Bot Profile no longer belongs to the transfer target.');
    const fromBinding = await tx.runtimeBinding.findUniqueOrThrow({ where: { id: record.fromBindingId }, select: { account: { select: { identityId: true } } } });

    await tx.botProfile.update({ where: { id: record.scopeId }, data: { whatsAppAccountId: record.fromAccountId } });
    for (const move of receipt.scopeGroupMoves) {
      await tx.chatProfile.update({ where: { id: move.id }, data: { groupId: move.groupId, inheritedFromCommunityGroupId: move.inheritedFromCommunityGroupId } });
    }
    for (const group of receipt.observedSourceGroups) {
      await tx.groupRegistry.update({ where: { id: group.id }, data: { managementMode: group.managementMode as ManagementMode } });
    }
    for (const group of receipt.updatedTargetGroups) {
      await tx.groupRegistry.update({ where: { id: group.id }, data: {
        enrollmentStatus: group.enrollmentStatus as EnrollmentStatus,
        managementMode: group.managementMode as ManagementMode } });
    }
    if (receipt.createdGrantIds.length) await tx.topologyCoverageGrant.deleteMany({ where: { id: { in: receipt.createdGrantIds } } });
    if (receipt.disabledSourceGrantIds.length) await tx.topologyCoverageGrant.updateMany({ where: { id: { in: receipt.disabledSourceGrantIds } }, data: { enabled: true } });
    for (const grant of receipt.updatedTargetGrants ?? []) {
      await tx.topologyCoverageGrant.update({ where: { id: grant.id }, data: { enabled: grant.enabled } });
    }
    const back = { whatsAppAccountId: record.fromAccountId };
    const rebound = { runtimeBindingId: record.fromBindingId };
    const rekeyed = receipt.rekeyedIds;
    if (rekeyed.LocalePreference?.length) await tx.localePreference.updateMany({ where: { id: { in: rekeyed.LocalePreference } }, data: back });
    if (rekeyed.LanguagePackInstallation?.length) await tx.languagePackInstallation.updateMany({ where: { id: { in: rekeyed.LanguagePackInstallation } }, data: back });
    if (rekeyed.PluginIdentityConfig?.length) await tx.pluginIdentityConfig.updateMany({ where: { id: { in: rekeyed.PluginIdentityConfig } }, data: back });
    if (rekeyed.PluginQuotaUsage?.length) await tx.pluginQuotaUsage.updateMany({ where: { id: { in: rekeyed.PluginQuotaUsage } }, data: rebound });
    if (rekeyed.ActionRateLimit?.length) await tx.actionRateLimit.updateMany({ where: { id: { in: rekeyed.ActionRateLimit } }, data: rebound });
    if (rekeyed.AssistantThread?.length) await tx.assistantThread.updateMany({ where: { id: { in: rekeyed.AssistantThread } }, data: rebound });
    if (rekeyed.AssistantThreadMessage?.length) await tx.assistantThreadMessage.updateMany({ where: { id: { in: rekeyed.AssistantThreadMessage } }, data: rebound });
    for (const row of receipt.remappedGroupIdFields) {
      await tx.accessRestriction.update({ where: { id: row.id }, data: { runtimeBindingId: record.fromBindingId, allowedGroupIds: row.previous as Prisma.InputJsonValue } });
    }
    await restoreScopeArchivePolicy(tx, { scopeId: record.scopeId, toAccountId: record.toAccountId, receipt: receipt.archivePolicy });
    if (receipt.voiceAssignment) {
      const { assignedAt, ...key } = receipt.voiceAssignment;
      await tx.assistantVoiceAssignment.deleteMany({ where: { ...key, assignedAt: new Date(assignedAt) } });
    }
    if (receipt.personality && fromBinding.account?.identityId) {
      await tx.assistantScopePersonality.update({ where: { id: receipt.personality.id }, data: { botIdentityId: receipt.personality.botIdentityId } });
    }
    // Target rows the transfer created stay (snapshots and chats may point at them by now); when
    // nothing links them any more, the target bot only observes them.
    for (const id of receipt.createdTargetGroupIds) {
      if (!(await tx.chatProfile.count({ where: { groupId: id } }))) {
        await tx.groupRegistry.update({ where: { id }, data: { managementMode: ManagementMode.OBSERVE } });
      }
    }
    await tx.scopeAccountTransfer.update({ where: { id: record.id }, data: { status: 'rolled-back', rolledBackAt: now } });
    await tx.auditLog.create({ data: { action: 'scope.account_transfer.rolled_back', scopeId: record.scopeId,
      targetJson: { transferId: record.id } as Prisma.InputJsonValue, metadataJson: { actor: input.actor, reason: input.reason } } });
    return { transferId: record.id, rolledBackAt: now.toISOString() };
  }, { timeout: 60_000 });
}
