import type { GroupInspectionSummary } from '../../platform/governance/groups/groupManager';
import type {
  CommunityLinkedGroup,
  GroupCapabilities,
  GroupControlReadOptions,
  GroupMetadataSnapshot,
  TransportAdapter,
  TransportPrivateProbeHealthReport
} from '../../platform/transport/transportTypes';
import {
  nativeControlRoleSnapshot,
  nativeControlStates,
  nativeControlTargetKind,
  resolveNativeControlIdentitySnapshot,
  type NativeControlIdentityResolver,
  type NativeControlIdentitySnapshot,
  type NativeControlRoleSnapshot
} from '../../platform/whatsappControls/nativeControls';

export const REQUIRED_LIVE_DETAIL_TIMEOUT_MS = 8_000;
export const OPTIONAL_LIVE_DETAIL_TIMEOUT_MS = 2_000;

type GroupLiveDetailTransport = Pick<TransportAdapter,
  | 'getGroupMetadataSnapshot'
  | 'getGroupParticipants'
  | 'getKnownContacts'
  | 'getCurrentBotWid'
  | 'getPrivateProbeStatuses'
  | 'canSendGroupHistoryBundle'
> & Partial<Pick<TransportAdapter, 'getCommunityLinkedGroups' | 'operateNativeGroupSettings'>>;

export interface GroupLiveDetailResult {
  status: GroupInspectionSummary | null;
  linkedGroups?: CommunityLinkedGroup[] | undefined;
  observedAt?: string | undefined;
  metadata?: GroupMetadataSnapshot | undefined;
  participants: NativeControlIdentitySnapshot['participants'];
  capabilities?: GroupCapabilities | undefined;
  contacts: NativeControlIdentitySnapshot['contacts'];
  botIdentityId?: string | undefined;
  nativeControls?: ReturnType<typeof nativeControlStates> | undefined;
  privateProbes?: TransportPrivateProbeHealthReport | undefined;
  liveWarnings?: string[] | undefined;
  liveError?: string | undefined;
}

export async function groupLiveDetail(input: {
  chatId: string;
  getCachedStatus(): Promise<GroupInspectionSummary | null>;
  transport: GroupLiveDetailTransport;
  identities: NativeControlIdentityResolver;
  includeDirectory?: boolean | undefined;
}): Promise<GroupLiveDetailResult> {
  // Keep optional enrichment from competing with fail-closed role evidence for
  // the stable transport lane or host resources during Web degradation.
  const required = await resolveRequiredEvidence(
    input,
    Date.now() + REQUIRED_LIVE_DETAIL_TIMEOUT_MS
  );
  const optionalDeadline = Date.now() + OPTIONAL_LIVE_DETAIL_TIMEOUT_MS;
  const [optional, relation] = await Promise.all([
    resolveOptionalEvidence(input, optionalDeadline),
    resolveCommunityRelation(input, required.metadata, required.identity?.botIdentityId, optionalDeadline)
  ]);
  const warnings = [...optional.warnings, ...relation.warnings];
  const identity = required.errors.length === 0 ? required.identity : undefined;
  const capabilities = required.metadata && identity
    ? groupCapabilitiesFromRequiredEvidence(required.metadata, identity)
    : undefined;
  const nativeControls = required.metadata && identity
    ? nativeControlStates({
        targetKind: nativeControlTargetKind(required.metadata),
        metadata: required.metadata,
        identity,
        capabilities,
        parentRole: relation.parentRole,
        privateProbeStatuses: optional.privateProbes?.probes,
        targetFeatures: {
          groupHistoryBundleSend: optional.groupHistoryBundleSend,
          socketGroupWorkflow: Boolean(input.transport.operateNativeGroupSettings)
        }
      })
    : undefined;

  return {
    status: optional.status,
    ...(relation.linkedGroups !== undefined ? { linkedGroups: relation.linkedGroups } : {}),
    ...(required.metadata && identity ? { observedAt: new Date().toISOString() } : {}),
    ...(required.metadata ? { metadata: required.metadata } : {}),
    participants: identity?.participants ?? [],
    ...(capabilities ? { capabilities } : {}),
    contacts: optional.contacts,
    ...(identity?.botIdentityId ? { botIdentityId: identity.botIdentityId } : {}),
    ...(nativeControls ? { nativeControls } : {}),
    ...(optional.privateProbes ? { privateProbes: optional.privateProbes } : {}),
    ...(warnings.length ? { liveWarnings: warnings } : {}),
    ...(required.errors.length ? { liveError: requiredLiveDetailError(required.errors) } : {})
  };
}

async function resolveCommunityRelation(
  input: {
    transport: GroupLiveDetailTransport;
    identities: NativeControlIdentityResolver;
    includeDirectory?: boolean | undefined;
  },
  metadata: GroupMetadataSnapshot | undefined,
  botIdentityId: string | undefined,
  deadline: number
): Promise<{
  warnings: string[];
  parentRole?: NativeControlRoleSnapshot['botCommunityRole'] | undefined;
  linkedGroups?: CommunityLinkedGroup[] | undefined;
}> {
  const warnings: string[] = [];
  if (metadata?.isCommunity && input.includeDirectory && input.transport.getCommunityLinkedGroups) {
    const directory = await captureLiveDetailEvidence(
      'linked community groups', input.transport.getCommunityLinkedGroups(metadata.chatId),
      deadline, OPTIONAL_LIVE_DETAIL_TIMEOUT_MS, warnings
    );
    return directory.ok ? { warnings, linkedGroups: directory.value } : { warnings };
  }
  if (!metadata?.linkedParent || !botIdentityId) return { warnings };

  const readDeadline = groupControlReadDeadline(deadline, OPTIONAL_LIVE_DETAIL_TIMEOUT_MS);
  try {
    const parentRole = await captureLiveDetailEvidence('parent community role', (async () => {
      const participants = await input.transport.getGroupParticipants(
        metadata.linkedParent!, interactiveWhatsmeowReadOptions(readDeadline.signal)
      );
      const admins = participants.filter((participant) => !participant.snapshotAt && (participant.isAdmin || participant.isSuperAdmin));
      const resolved = await resolveNativeControlIdentitySnapshot({ participants: admins, identities: input.identities });
      if (resolved.resolutionErrors.length) throw new Error(resolved.resolutionErrors.join(', '));
      const identity = {
        ...resolved,
        botIdentityId,
        participants: resolved.participants.map((participant) => ({ ...participant, isBot: participant.identityId === botIdentityId }))
      };
      return nativeControlRoleSnapshot({ targetKind: 'community', identity }).botCommunityRole;
    })(), deadline, OPTIONAL_LIVE_DETAIL_TIMEOUT_MS, warnings);
    return parentRole.ok ? { warnings, parentRole: parentRole.value } : { warnings };
  } finally {
    readDeadline.clear();
  }
}

async function resolveRequiredEvidence(
  input: {
    chatId: string;
    transport: GroupLiveDetailTransport;
    identities: NativeControlIdentityResolver;
  },
  deadline: number
): Promise<{
  metadata: GroupMetadataSnapshot | undefined;
  identity: NativeControlIdentitySnapshot | undefined;
  errors: string[];
}> {
  const errors: string[] = [];
  const readDeadline = groupControlReadDeadline(deadline, REQUIRED_LIVE_DETAIL_TIMEOUT_MS);
  const readOptions = interactiveWhatsmeowReadOptions(readDeadline.signal);
  const [metadataResult, participantsResult, botWidResult] = await Promise.all([
    captureLiveDetailEvidence(
      'metadata',
      input.transport.getGroupMetadataSnapshot(input.chatId, readOptions),
      deadline,
      REQUIRED_LIVE_DETAIL_TIMEOUT_MS,
      errors
    ),
    captureLiveDetailEvidence(
      'participants',
      input.transport.getGroupParticipants(input.chatId, readOptions),
      deadline,
      REQUIRED_LIVE_DETAIL_TIMEOUT_MS,
      errors
    ),
    captureLiveDetailEvidence(
      'bot identity',
      input.transport.getCurrentBotWid(),
      deadline,
      REQUIRED_LIVE_DETAIL_TIMEOUT_MS,
      errors
    )
  ]).finally(readDeadline.clear);
  const metadata = metadataResult.ok ? metadataResult.value : undefined;
  if (metadata?.source === 'not-found') {
    errors.push(`metadata: WhatsApp did not return authoritative metadata for ${input.chatId}.`);
  }
  const participants = participantsResult.ok ? participantsResult.value : undefined;
  const botWid = botWidResult.ok ? botWidResult.value.trim() : undefined;
  if (botWidResult.ok && !botWid) {
    errors.push('bot identity: the runtime returned an empty WhatsApp identity.');
  }

  let identity: NativeControlIdentitySnapshot | undefined;
  if (metadata && metadata.source !== 'not-found' && participants && botWid && errors.length === 0) {
    const identityResult = await captureLiveDetailEvidence(
      'stable identity',
      resolveNativeControlIdentitySnapshot({
        metadata,
        participants,
        contacts: [],
        botWid,
        identities: input.identities
      }),
      deadline,
      REQUIRED_LIVE_DETAIL_TIMEOUT_MS,
      errors
    );
    if (identityResult.ok) {
      identity = identityResult.value;
      errors.push(...identity.resolutionErrors.map((error) => `stable identity: ${error}`));
      if (!identity.botIdentityId) {
        errors.push('stable identity: authoritative bot identity could not be resolved.');
      }
    }
  }

  return { metadata, identity, errors };
}

async function resolveOptionalEvidence(
  input: {
    chatId: string;
    getCachedStatus(): Promise<GroupInspectionSummary | null>;
    transport: GroupLiveDetailTransport;
    identities: NativeControlIdentityResolver;
  },
  deadline: number
): Promise<{
  status: GroupInspectionSummary | null;
  contacts: NativeControlIdentitySnapshot['contacts'];
  privateProbes: TransportPrivateProbeHealthReport | undefined;
  groupHistoryBundleSend: boolean | undefined;
  warnings: string[];
}> {
  const warnings: string[] = [];
  const contactIdentity = resolveOptionalContactIdentity(input, deadline, warnings);
  const privateProbes = captureLiveDetailEvidence(
    'private probes',
    input.transport.getPrivateProbeStatuses
      ? input.transport.getPrivateProbeStatuses()
      : Promise.reject(new Error('the selected transport does not expose private WhatsApp Web probe status')),
    deadline,
    OPTIONAL_LIVE_DETAIL_TIMEOUT_MS,
    warnings
  );
  const historyGate = resolveOptionalGroupHistoryGate(input, privateProbes, deadline, warnings);
  const [statusResult, contacts, privateProbesResult, groupHistoryBundleSend] = await Promise.all([
    captureLiveDetailEvidence(
      'cached status',
      input.getCachedStatus(),
      deadline,
      OPTIONAL_LIVE_DETAIL_TIMEOUT_MS,
      warnings
    ),
    contactIdentity,
    privateProbes,
    historyGate
  ]);

  return {
    status: statusResult.ok ? statusResult.value : null,
    contacts,
    privateProbes: privateProbesResult.ok ? privateProbesResult.value : undefined,
    groupHistoryBundleSend,
    warnings
  };
}

function groupCapabilitiesFromRequiredEvidence(
  metadata: GroupMetadataSnapshot,
  identity: NativeControlIdentitySnapshot
): GroupCapabilities {
  const bot = identity.participants.find((participant) => participant.isBot);
  const botIsMember = Boolean(bot);
  const botIsSuperAdmin = bot?.isSuperAdmin === true;
  const botIsAdmin = botIsSuperAdmin || bot?.isAdmin === true;
  const raw = metadata.raw && typeof metadata.raw === 'object' && !Array.isArray(metadata.raw)
    ? metadata.raw as Record<string, unknown>
    : {};
  const isAnnounce = metadata.isCommunityAnnounce === true || raw.isAnnounce === true;
  const membersCanAdd = raw.memberAddMode === 'all_member_add';
  const canChangeInfo = botIsAdmin || (botIsMember && raw.isLocked === false);
  return {
    botIsMember,
    botIsAdmin,
    botIsSuperAdmin,
    canSend: botIsMember && (!isAnnounce || botIsAdmin),
    canChangeInfo,
    canAddMembers: botIsAdmin || (botIsMember && membersCanAdd),
    canRemoveMembers: botIsAdmin,
    canPromoteDemote: botIsAdmin,
    canDeleteMessages: botIsAdmin,
    canApproveMembers: botIsAdmin,
    canManageInvite: botIsAdmin,
    canSetSubject: canChangeInfo,
    canSetDescription: canChangeInfo
  };
}

async function resolveOptionalContactIdentity(
  input: Pick<Parameters<typeof resolveOptionalEvidence>[0], 'transport' | 'identities'>,
  deadline: number,
  warnings: string[]
): Promise<NativeControlIdentitySnapshot['contacts']> {
  const contacts = await captureLiveDetailEvidence(
    'contacts',
    input.transport.getKnownContacts(),
    deadline,
    OPTIONAL_LIVE_DETAIL_TIMEOUT_MS,
    warnings
  );
  if (!contacts.ok) {
    return [];
  }
  const identity = await captureLiveDetailEvidence(
    'contact stable identity',
    resolveOptionalStableContacts(contacts.value, input.identities),
    deadline,
    OPTIONAL_LIVE_DETAIL_TIMEOUT_MS,
    warnings
  );
  if (!identity.ok) {
    return [];
  }
  warnings.push(...identity.value.resolutionErrors.map((error) => `contact stable identity: ${error}`));
  return identity.value.contacts;
}

async function resolveOptionalStableContacts(
  contacts: Awaited<ReturnType<GroupLiveDetailTransport['getKnownContacts']>>,
  identities: NativeControlIdentityResolver
): Promise<Pick<NativeControlIdentitySnapshot, 'contacts' | 'resolutionErrors'>> {
  if (!identities.resolvePersistedStableIdentities) {
    return resolveNativeControlIdentitySnapshot({ contacts, identities });
  }
  const matches = await identities.resolvePersistedStableIdentities(
    contacts.map((contact) => contact.wid),
    'web'
  );
  const byWid = new Map<string, (typeof matches)[number]['resolution']>();
  for (const match of matches) {
    byWid.set(match.wid, match.resolution);
  }
  const resolved = contacts.flatMap((contact) => {
    const resolution = byWid.get(contact.wid);
    return resolution
      ? [{
          wid: resolution.deliveryChatId,
          identityId: resolution.identityId,
          ...(contact.displayName ? { displayName: contact.displayName } : {})
        }]
      : [];
  });
  return {
    contacts: [...new Map(resolved.map((contact) => [contact.identityId, contact])).values()],
    resolutionErrors: []
  };
}

async function resolveOptionalGroupHistoryGate(
  input: Pick<Parameters<typeof resolveOptionalEvidence>[0], 'chatId' | 'transport'>,
  privateProbes: Promise<LiveDetailEvidence<TransportPrivateProbeHealthReport>>,
  deadline: number,
  warnings: string[]
): Promise<boolean | undefined> {
  const report = await privateProbes;
  if (!report.ok || !groupHistoryPrivateProbesAvailable(report.value)) {
    return undefined;
  }
  const historyGate = await captureLiveDetailEvidence(
    'group history sender gate',
    input.transport.canSendGroupHistoryBundle(input.chatId),
    deadline,
    OPTIONAL_LIVE_DETAIL_TIMEOUT_MS,
    warnings
  );
  return historyGate.ok ? historyGate.value : undefined;
}

function groupHistoryPrivateProbesAvailable(report: TransportPrivateProbeHealthReport): boolean {
  const available = new Set(
    report.probes
      .filter((probe) => probe.status === 'available')
      .map((probe) => probe.id)
  );
  return available.has('group.historyBundle.check');
}

type LiveDetailEvidence<T> =
  | { ok: true; value: T }
  | { ok: false };

async function captureLiveDetailEvidence<T>(
  label: string,
  promise: Promise<T>,
  deadline: number,
  timeoutMs: number,
  errors: string[]
): Promise<LiveDetailEvidence<T>> {
  try {
    return {
      ok: true,
      value: await withLiveDetailDeadline(promise, deadline, timeoutMs)
    };
  } catch (error) {
    errors.push(`${label}: ${runtimeErrorMessage(error)}`);
    return { ok: false };
  }
}

function withLiveDetailDeadline<T>(promise: Promise<T>, deadline: number, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const remainingMs = Math.max(0, deadline - Date.now());
    const timeout = setTimeout(() => {
      reject(new Error(`live detail evidence timed out after ${timeoutMs}ms`));
    }, remainingMs);
    if (typeof timeout === 'object' && typeof timeout.unref === 'function') {
      timeout.unref();
    }
    promise.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error) => {
        clearTimeout(timeout);
        reject(error);
      }
    );
  });
}

function interactiveWhatsmeowReadOptions(signal: AbortSignal): GroupControlReadOptions {
  return {
    requiredProviderId: 'whatsmeow',
    governorPriority: 'interactive',
    signal
  };
}

function groupControlReadDeadline(
  deadline: number,
  timeoutMs: number
): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const remainingMs = Math.max(0, deadline - Date.now());
  const timeout = setTimeout(() => {
    controller.abort(new Error(`live detail evidence timed out after ${timeoutMs}ms`));
  }, remainingMs);
  if (typeof timeout === 'object' && typeof timeout.unref === 'function') {
    timeout.unref();
  }
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timeout)
  };
}

function requiredLiveDetailError(errors: string[]): string {
  const detail = errors.join('; ');
  if (isWhatsappRuntimeNotReadyError(detail)) {
    return `${detail} Re-link the WhatsApp session or wait for the runtime to become ready, then retry.`;
  }
  return detail;
}

function isWhatsappRuntimeNotReadyError(message: string): boolean {
  return /Cannot read properties of undefined \(reading 'getChat'\)|not ready|not linked|Session closed|Target closed|Protocol error/i.test(message);
}

function runtimeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
