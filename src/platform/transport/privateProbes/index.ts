import type {
  ChatHistoryBundleInspectResult,
  ChatHistoryBundleProcessResult,
  TransportPrivateProbeHealthReport,
  TransportPrivateProbeRisk,
  TransportPrivateProbeStatus,
  TransportPrivateProbeStatusKind
} from '../transportTypes';

export type PrivateProbeId =
  | 'session.webVersion.read'
  | 'session.pairingCode.request'
  | 'poll.votes.read'
  | 'message.quote.inspect'
  | 'message.private.send'
  | 'chat.historySync.request'
  | 'chat.list.read'
  | 'chat.messages.read'
  | 'metadata.chatModel.read'
  | 'metadata.groupCollection.read'
  | 'community.linkedGroups.list'
  | 'community.create'
  | 'community.deactivate'
  | 'community.memberAddPermission.set'
  | 'community.groupCreatePermission.set'
  | 'group.create'
  | 'group.invite.reset'
  | 'group.historyBundle.check'
  | 'group.historyBundle.inspect'
  | 'group.historyBundle.process'
  | 'group.historyBundle.send'
  | 'group.memberTag.set'
  | 'group.participant.add'
  | 'group.participant.inviteV4.send'
  | 'group.picture.set'
  | 'group.property.set';

export interface PrivateProbeDescriptor {
  id: PrivateProbeId;
  risk: TransportPrivateProbeRisk;
  modules: string[];
  fallback: string;
}

export interface PrivateProbePage {
  evaluate<T>(pageFunction: (...args: any[]) => T | Promise<T>, ...args: any[]): Promise<T>;
}

export interface PrivateProbeState {
  lastError?: string | undefined;
  lastVerificationAt?: string | undefined;
}

export type PrivateProbeStateMap = ReadonlyMap<string, PrivateProbeState>;

export interface PrivateProbeCommunityLinkedGroup {
  chatId: string;
  displayName?: string | undefined;
  participantCount?: number | undefined;
  isCommunityAnnounce?: boolean | undefined;
  isDefaultSubgroup?: boolean | undefined;
  isGeneralSubgroup?: boolean | undefined;
}

export interface PrivateProbeCreatedCommunity {
  chatId: string;
  title?: string | undefined;
  description?: string | undefined;
  announcementGroupChatId?: string | undefined;
}

export interface PrivateProbeCreatedGroup {
  chatId: string;
  title?: string | undefined;
  participants?: Record<string, {
    statusCode?: number | undefined;
    message?: string | undefined;
    isGroupCreator: boolean;
    isInviteV4Sent: boolean;
  }> | undefined;
  rateLimitObservation?: {
    code: 'rate_overlimit';
    outcome: 'unknown';
    message?: string | undefined;
  } | undefined;
}

export interface PrivateProbeHistoryBundleResult {
  selectedMessageCount: 25 | 50 | 100;
  requestedParticipantWids: string[];
  historyReceiverCount: number;
  nonHistoryReceiverCount: number;
}

export interface PrivateProbeParticipantAddResult {
  participantWid: string;
  code?: number | undefined;
  message?: string | undefined;
  isInviteV4Sent: false;
  inviteV4?: {
    code: string;
    expiration: number;
  } | undefined;
}

export interface PrivateProbeHistoryBundleCheckResult {
  enabled: boolean | null;
}

export interface PrivateProbeQuoteInspectResult {
  found: boolean;
  canReply: boolean;
  messageId?: string | undefined;
}

export interface PrivateProbePollVote {
  pollWaMsgId: string;
  pollChatId?: string | undefined;
  voterWid: string;
  selectedOptions: Array<{
    id?: string | undefined;
    name?: string | undefined;
    number?: number | undefined;
  }>;
  selectedOptionIds: string[];
  selectedOptionNames: string[];
  selectedOptionNumbers: number[];
  interactedAt?: string | undefined;
}

export interface PrivateProbePollVoteReadback {
  pollFound: boolean;
  votes: PrivateProbePollVote[];
}

export interface PrivateProbeKnownChat {
  chatId: string;
  displayName?: string | undefined;
  isGroup: boolean;
  lastMessageTimestamp?: number | undefined;
}

export interface SerializedPrivateProbeError {
  name?: string | undefined;
  message?: string | undefined;
  string?: string | undefined;
  typeName?: string | undefined;
  typeText?: string | undefined;
  typeCode?: number | string | undefined;
  statusCode?: number | string | undefined;
}

/**
 * Preserves provider status metadata across the browser-page serialization
 * boundary. The transport router can then normalize a numeric 429 without
 * parsing the human-readable error text.
 */
export class PrivateProbeExecutionError extends Error {
  readonly statusCode: number | undefined;

  constructor(error: SerializedPrivateProbeError) {
    super(formatSerializedPrivateProbeError(error));
    this.name = 'PrivateProbeExecutionError';
    this.statusCode = serializedPrivateProbeStatusCode(error);
  }
}

type PrivateProbePageResult<T> = {
  ok: true;
  value: T;
} | {
  ok: false;
  error: SerializedPrivateProbeError;
};

type PrivateProbePageRequest = {
  probeId: PrivateProbeId;
  mode: 'detect' | 'execute';
  input?: unknown;
};

type PrivateProbeDetection = {
  status: TransportPrivateProbeStatusKind;
  detail?: string | undefined;
};

export const PRIVATE_PROBES: PrivateProbeDescriptor[] = [
  {
    id: 'session.webVersion.read',
    risk: 'read-only',
    modules: ['Debug.VERSION', 'Debug.VERSION_STR'],
    fallback: 'Unsupported when WhatsApp Web does not expose a build/version global.'
  },
  {
    id: 'session.pairingCode.request',
    risk: 'mutation',
    modules: ['AuthStore.PairingCodeLinkUtils', 'WAWebAltDeviceLinkingApi'],
    fallback: 'Unsupported when the WhatsApp Web alternate-device linking API is unavailable.'
  },
  {
    id: 'poll.votes.read',
    risk: 'read-only',
    modules: ['WAWebCollections', 'WAWebMsgKey', 'WAWebPollsVotesSchema'],
    fallback: 'whatsapp-web.js Client.getPollVotes is attempted before this feature-gap probe.'
  },
  {
    id: 'message.quote.inspect',
    risk: 'read-only',
    modules: ['WAWebCollections', 'WAWebMsgReply'],
    fallback: 'Required quoted sends fail closed when WhatsApp Web cannot verify quote replyability.'
  },
  {
    id: 'message.private.send',
    risk: 'mutation',
    modules: [
      'WWebJS.getChat',
      'WWebJS.processMediaData',
      'WWebJS.getMessageModel',
      'WAWebWidFactory',
      'WAWebUserPrefsMeUser',
      'WAWebMsgKey',
      'WAWebSendMsgChatAction',
      'WAWebCollections',
      'WAWebGetEphemeralFieldsMsgActionsUtils'
    ],
    fallback: 'Use public whatsapp-web.js sendMessage when private page-level sending is unavailable.'
  },
  {
    id: 'chat.historySync.request',
    risk: 'read-only',
    modules: ['WAWebWidFactory', 'WAWebCollections', 'WAWebSendNonMessageDataRequest'],
    fallback: 'Use already-loaded WhatsApp Web chat messages when peer history sync is unavailable.'
  },
  {
    id: 'chat.list.read',
    risk: 'read-only',
    modules: ['WAWebCollections.Chat'],
    fallback: 'Use whatsapp-web.js Client.getChats when direct ChatStore listing is unavailable.'
  },
  {
    id: 'chat.messages.read',
    risk: 'read-only',
    modules: ['WAWebCollections.Chat', 'WAWebChatLoadMessages', 'WWebJS.getMessageModel'],
    fallback: 'Use whatsapp-web.js Chat.fetchMessages when direct ChatStore message readback is unavailable.'
  },
  {
    id: 'metadata.chatModel.read',
    risk: 'read-only',
    modules: ['WAWebCollections', 'WAWebWidFactory', 'WAWebFindChatAction', 'WWebJS.getChatModel'],
    fallback: 'chat.groupMetadata from the public whatsapp-web.js chat object.'
  },
  {
    id: 'metadata.groupCollection.read',
    risk: 'read-only',
    modules: ['WAWebCollections', 'WAWebWidFactory'],
    fallback: 'chat.groupMetadata and WWebJS chat model metadata readers.'
  },
  {
    id: 'community.linkedGroups.list',
    risk: 'read-only',
    modules: ['WAWap', 'WADeprecatedSendIq', 'WAWebWidFactory', 'WAWebQuerySubGroupAction', 'WAWebCollections.WAWebGroupMetadataCollection', 'WAWebCollections.WAWebUnjoinedSubgroupMetadataCollection'],
    fallback: 'Unsupported when WhatsApp Web community IQ and subgroup metadata modules are unavailable.'
  },
  {
    id: 'community.create',
    risk: 'mutation',
    modules: ['WAWebCommunityCreateJob', 'WAWebCommunityCreateUtils', 'WAWebCommunityCreateStore'],
    fallback: 'Unsupported when WhatsApp Web community creation modules are unavailable.'
  },
  {
    id: 'community.deactivate',
    risk: 'dangerous-mutation',
    modules: ['WAWebCommunityDeactivateJob', 'WAWebGroupCommunityJob', 'WAWebWidFactory'],
    fallback: 'Unsupported when WhatsApp Web does not expose its owner-only community deactivation job.'
  },
  {
    id: 'community.memberAddPermission.set',
    risk: 'mutation',
    modules: ['WWebJS.getChat', 'WAWebSetPropertyGroupAction'],
    fallback: 'Unsupported when WhatsApp Web does not expose the community member-add permission mutation.'
  },
  {
    id: 'community.groupCreatePermission.set',
    risk: 'mutation',
    modules: ['WWebJS.getChat', 'WAWebSetPropertyGroupAction'],
    fallback: 'Unsupported when WhatsApp Web does not expose the community subgroup creation permission mutation.'
  },
  {
    id: 'group.create',
    risk: 'mutation',
    modules: ['WAWebGroupCreateJob', 'WAWebWidFactory', 'WAWebQueryExistsJob'],
    fallback: 'whatsapp-web.js Client.createGroup when private create-group internals are unavailable.'
  },
  {
    id: 'group.invite.reset',
    risk: 'dangerous-mutation',
    modules: ['WAWebWidFactory', 'WAWebGroupInviteJob'],
    fallback: 'Unsupported; fail closed for destructive invite-link reset operations.'
  },
  {
    id: 'group.historyBundle.check',
    risk: 'read-only',
    modules: [
      'WAWebWidFactory',
      'WAWebGroupHistoryGating'
    ],
    fallback: 'Unsupported when WhatsApp Web group-history sender gating modules are unavailable.'
  },
  {
    id: 'group.historyBundle.inspect',
    risk: 'read-only',
    modules: [
      'WAWebWidFactory',
      'WAWebCollections',
      'WAWebMsgGetters',
      'WAWebGroupHistoryUtils'
    ],
    fallback: 'Use already-imported WhatsApp Web messages when group-history bundle inspection is unavailable.'
  },
  {
    id: 'group.historyBundle.process',
    risk: 'mutation',
    modules: [
      'WAWebWidFactory',
      'WAWebCollections',
      'WAWebMsgGetters',
      'WAWebGroupHistoryUtils',
      'WAWebGroupHistoryBundleProcessor'
    ],
    fallback: 'Use already-imported WhatsApp Web messages when group-history bundle processing is unavailable.'
  },
  {
    id: 'group.historyBundle.send',
    risk: 'mutation',
    modules: [
      'WAWebWidFactory',
      'WAWebWidToJid',
      'WAWebGroupHistoryGating',
      'WAWebGroupHistoryRestrictionHelper',
      'WAWebSendHistoryBundleAction'
    ],
    fallback: 'Unsupported when WhatsApp Web group-history sender modules are unavailable.'
  },
  {
    id: 'group.memberTag.set',
    risk: 'mutation',
    modules: [
      'WWebJS.getChat',
      'JSResourceForInteraction',
      'WAWebSendMemberLabelAction.sendMemberLabelMsg',
      'WAWebSendMsgResultAction.SendMsgResult'
    ],
    fallback: 'Unsupported when WhatsApp Web does not expose the per-group member tag mutation.'
  },
  {
    id: 'group.participant.add',
    risk: 'mutation',
    modules: [
      'WWebJS.getChat',
      'WWebJS.getAddParticipantsRpcResult',
      'WAWebWidFactory',
      'WAWebGroupQueryJob',
      'WAWebQueryExistsJob'
    ],
    fallback: 'Unsupported when WhatsApp Web does not expose the direct single-participant add mutation.'
  },
  {
    id: 'group.participant.inviteV4.send',
    risk: 'mutation',
    modules: [
      'WAWebWidFactory',
      'WAWebCollections',
      'WAWebChatSendMessages.sendGroupInviteMessage'
    ],
    fallback: 'Unsupported when WhatsApp Web does not expose direct private group invitations.'
  },
  {
    id: 'group.picture.set',
    risk: 'mutation',
    modules: [
      'WWebJS.cropAndResizeImage',
      'WAWebWidFactory',
      'WAWebCollections.ProfilePicThumb',
      'WAWebContactProfilePicThumbBridge.sendSetPicture'
    ],
    fallback: 'Unsupported when WhatsApp Web does not expose the direct profile-picture mutation.'
  },
  {
    id: 'group.property.set',
    risk: 'mutation',
    modules: ['WWebJS.getChat', 'WAWebSetPropertyGroupAction'],
    fallback: 'Use public whatsapp-web.js group setters when they exist; otherwise unsupported.'
  }
];

export async function detectPrivateProbe(
  page: PrivateProbePage,
  probeId: PrivateProbeId
): Promise<PrivateProbeDetection> {
  const result = await evaluatePrivateProbeRequest(page, {
    probeId,
    mode: 'detect'
  }) as PrivateProbePageResult<PrivateProbeDetection>;
  if (!result.ok) {
    throw new PrivateProbeExecutionError(result.error);
  }
  return result.value;
}

export async function executePrivateProbe<T>(
  page: PrivateProbePage,
  probeId: PrivateProbeId,
  input?: unknown
): Promise<T> {
  const result = await evaluatePrivateProbeRequest(page, {
    probeId,
    mode: 'execute',
    input
  }) as PrivateProbePageResult<T>;
  if (!result.ok) {
    throw new PrivateProbeExecutionError(result.error);
  }
  return result.value;
}

export async function getPrivateProbeHealthReport(input: {
  page?: PrivateProbePage | undefined;
  sessionReadyState: string;
  whatsappWebJsVersion?: string | undefined;
  probeState?: PrivateProbeStateMap | undefined;
}): Promise<TransportPrivateProbeHealthReport> {
  const generatedAt = new Date().toISOString();
  let whatsappWebBuild: string | undefined;
  const probes: TransportPrivateProbeStatus[] = [];

  if (input.page?.evaluate) {
    try {
      const detectedBuild = await executePrivateProbe<string | null>(input.page, 'session.webVersion.read');
      if (detectedBuild) {
        whatsappWebBuild = detectedBuild;
      }
    } catch {
      // The per-probe status below carries the failure detail.
    }
  }

  for (const descriptor of PRIVATE_PROBES) {
    const persisted = input.probeState?.get(descriptor.id);
    if (!input.page?.evaluate) {
      probes.push(statusForDescriptor(descriptor, 'unsupported', generatedAt, 'WhatsApp page runtime is unavailable.', persisted));
      continue;
    }
    try {
      const detected = await detectPrivateProbe(input.page, descriptor.id);
      probes.push(statusForDescriptor(descriptor, detected.status, generatedAt, detected.detail, persisted));
    } catch (error) {
      probes.push(statusForDescriptor(descriptor, 'failed', generatedAt, errorMessage(error), persisted));
    }
  }

  return {
    generatedAt,
    sessionReadyState: input.sessionReadyState,
    ...(input.whatsappWebJsVersion ? { whatsappWebJsVersion: input.whatsappWebJsVersion } : {}),
    ...(whatsappWebBuild ? { whatsappWebBuild } : {}),
    probes
  };
}

export function privateProbeDescriptor(probeId: string): PrivateProbeDescriptor | undefined {
  return PRIVATE_PROBES.find((probe) => probe.id === probeId);
}

export function installedWhatsappWebJsVersion(): string | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pkg = require('whatsapp-web.js/package.json') as { version?: string | undefined };
    return typeof pkg.version === 'string' ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

export function formatSerializedPrivateProbeError(
  error: SerializedPrivateProbeError,
  rejectedMessage = 'WhatsApp rejected private probe request'
): string {
  if (error.statusCode) {
    const detail = [error.message, error.string].find((value) => typeof value === 'string' && value.trim())
      ?? error.name
      ?? 'server rejected request';
    const waitHint = String(error.statusCode) === '429' ? ' Wait before trying again.' : '';
    return `${rejectedMessage}: ${detail} (${String(error.statusCode)}).${waitHint}`;
  }
  if (error.typeText || error.typeCode) {
    const type = error.typeText && error.typeCode
      ? `${error.typeText} (${String(error.typeCode)})`
      : String(error.typeText ?? error.typeCode);
    const waitHint = String(error.typeCode) === '429' ? ' Wait before trying again.' : '';
    return rejectedMessage + ': ' + type + '.' + waitHint;
  }
  const message = error.name === 'Error'
    ? error.message
    : [error.name, error.message].filter(Boolean).join(': ');
  if (message) {
    return message;
  }
  return error.string || 'Unknown WhatsApp private probe error.';
}

function serializedPrivateProbeStatusCode(error: SerializedPrivateProbeError): number | undefined {
  return serializedPrivateProbeNumericCode(error.statusCode)
    ?? serializedPrivateProbeNumericCode(error.typeCode);
}

function serializedPrivateProbeNumericCode(value: number | string | undefined): number | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? value : undefined;
  }
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function statusForDescriptor(
  descriptor: PrivateProbeDescriptor,
  status: TransportPrivateProbeStatusKind,
  checkedAt: string,
  detail: string | undefined,
  persisted: PrivateProbeState | undefined
): TransportPrivateProbeStatus {
  return {
    id: descriptor.id,
    risk: descriptor.risk,
    modules: descriptor.modules,
    fallback: descriptor.fallback,
    status,
    lastCheckedAt: checkedAt,
    ...(detail ? { detail } : {}),
    ...(persisted?.lastError ? { lastError: persisted.lastError } : {}),
    ...(persisted?.lastVerificationAt ? { lastVerificationAt: persisted.lastVerificationAt } : {})
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function privateProbePageBootstrap(
  runnerSource: string,
  request: PrivateProbePageRequest
): Promise<PrivateProbePageResult<unknown>> {
  const runtime = globalThis as Record<string, any>;
  runtime.__name = runtime.__name || function<T>(target: T): T {
    return target;
  };
  const runner = runtime.eval(`(${runnerSource})`) as (
    request: PrivateProbePageRequest
  ) => Promise<PrivateProbePageResult<unknown>>;
  return runner(request);
}

async function evaluatePrivateProbeRequest(
  page: PrivateProbePage,
  request: PrivateProbePageRequest
): Promise<PrivateProbePageResult<unknown>> {
  return page.evaluate(privateProbePageBootstrap, runPrivateProbeInPage.toString(), request);
}

export async function runPrivateProbeInPage(
  request: PrivateProbePageRequest
): Promise<PrivateProbePageResult<unknown>> {
  const serializeError = (error: any): SerializedPrivateProbeError => ({
    name: typeof error?.name === 'string' ? error.name : undefined,
    message: typeof error?.message === 'string' ? error.message : undefined,
    string: String(error),
    typeName: typeof error?.type?.name === 'string' ? error.type.name : undefined,
    typeText: typeof error?.type?.value?.text === 'string' ? error.type.value.text : undefined,
    typeCode: typeof error?.type?.value?.code === 'number' || typeof error?.type?.value?.code === 'string'
      ? error.type.value.code
      : undefined,
    statusCode: typeof error?.statusCode === 'number' || typeof error?.statusCode === 'string'
      ? error.statusCode
      : typeof error?.status === 'number' || typeof error?.status === 'string'
        ? error.status
        : undefined
  });

  try {
    if (request.mode === 'detect') {
      return { ok: true, value: await detectProbe(request.probeId) };
    }
    return { ok: true, value: await executeProbe(request.probeId, request.input) };
  } catch (error) {
    return { ok: false, error: serializeError(error) };
  }

  async function detectProbe(probeId: PrivateProbeId): Promise<PrivateProbeDetection> {
    switch (probeId) {
      case 'session.webVersion.read': {
        const version = readWhatsAppWebBuild();
        return version
          ? { status: 'available', detail: `Detected WhatsApp Web build ${version}.` }
          : { status: 'degraded', detail: 'WhatsApp Web build/version global is unavailable.' };
      }
      case 'session.pairingCode.request':
        return resolvePairingCodeApi()
          ? { status: 'available' }
          : { status: 'unsupported', detail: 'Pairing code API is unavailable.' };
      case 'poll.votes.read':
        return requireMethods([
          ['WAWebCollections', []],
          ['WAWebMsgKey', ['fromString']],
          ['WAWebPollsVotesSchema', ['getTable']]
        ]);
      case 'message.quote.inspect':
        if (!getRequire()) {
          return { status: 'unsupported', detail: 'WhatsApp runtime module loader is unavailable.' };
        }
        return requireOptional('WAWebCollections')?.Msg
          ? { status: 'available' }
          : { status: 'unsupported', detail: 'Missing module: WAWebCollections.Msg.' };
      case 'message.private.send': {
        const runtime = globalThis as Record<string, any>;
        if (
          typeof runtime.WWebJS?.getChat !== 'function' ||
          typeof runtime.WWebJS?.processMediaData !== 'function' ||
          typeof runtime.WWebJS?.getMessageModel !== 'function'
        ) {
          return { status: 'unsupported', detail: 'WWebJS private send helpers are unavailable.' };
        }
        return requireMethods([
          ['WAWebWidFactory', ['createWid']],
          ['WAWebUserPrefsMeUser', ['getMeUserMatchingAddressingModeOrThrow']],
          ['WAWebMsgKey', ['newId']],
          ['WAWebSendMsgChatAction', ['addAndSendMsgToChat']],
          ['WAWebCollections', []],
          ['WAWebGetEphemeralFieldsMsgActionsUtils', ['getEphemeralFields']]
        ]);
      }
      case 'chat.historySync.request':
        return requireMethods([
          ['WAWebWidFactory', ['createWid']],
          ['WAWebCollections', []],
          ['WAWebSendNonMessageDataRequest', ['sendPeerDataOperationRequest']]
        ]);
      case 'chat.list.read':
        return requireChatCollection();
      case 'chat.messages.read': {
        const runtime = globalThis as Record<string, any>;
        if (typeof runtime.WWebJS?.getMessageModel !== 'function') {
          return { status: 'degraded', detail: 'WWebJS.getMessageModel is unavailable.' };
        }
        const collection = requireChatCollection();
        if (collection.status !== 'available') {
          return collection;
        }
        return requireMethods([
          ['WAWebChatLoadMessages', ['loadEarlierMsgs']]
        ]);
      }
      case 'metadata.chatModel.read': {
        const runtime = globalThis as Record<string, any>;
        const requireModule = runtime.require;
        if (typeof requireModule !== 'function') {
          return { status: 'unsupported', detail: 'WhatsApp runtime module loader is unavailable.' };
        }
        if (typeof runtime.WWebJS?.getChatModel !== 'function') {
          return { status: 'degraded', detail: 'WWebJS.getChatModel is unavailable.' };
        }
        return requireAnyModules([
          ['WAWebCollections'],
          ['WAWebWidFactory']
        ]);
      }
      case 'metadata.groupCollection.read':
        return requireAnyModules([
          ['WAWebCollections'],
          ['WAWebWidFactory']
        ]);
      case 'community.linkedGroups.list':
        return requireMethods([
          ['WAWap', ['wap']],
          ['WADeprecatedSendIq', ['deprecatedCastStanza']]
        ]);
      case 'community.create':
        return requireAnyModuleMethod([
          ['WAWebCommunityCreateJob', ['createCommunity', 'create']],
          ['WAWebCommunityCreateUtils', ['createCommunity', 'create']],
          ['WAWebCommunityCreateStore', ['createCommunity', 'create']]
        ]);
      case 'community.deactivate': {
        await ensureCommunityDeactivateJob(1_250);
        const job = resolveCommunityDeactivateJob();
        if (!job) {
          return {
            status: 'unsupported',
            detail: 'WhatsApp owner-only community deactivation job is unavailable after bounded lazy-module loading.'
          };
        }
        const widFactory = requireMethods([['WAWebWidFactory', ['createWid']]]);
        return widFactory.status === 'available'
          ? { status: 'available', detail: `Using ${job.moduleName}.` }
          : widFactory;
      }
      case 'community.memberAddPermission.set':
      case 'community.groupCreatePermission.set': {
        const runtime = globalThis as Record<string, any>;
        if (typeof runtime.WWebJS?.getChat !== 'function') {
          return { status: 'degraded', detail: 'WWebJS.getChat is unavailable.' };
        }
        return requireMethods([
          ['WAWebSetPropertyGroupAction', ['setGroupProperty']]
        ]);
      }
      case 'group.create':
        return requireMethods([
          ['WAWebGroupCreateJob', ['createGroup']],
          ['WAWebWidFactory', ['createWid']],
          ['WAWebQueryExistsJob', ['queryWidExists']]
        ]);
      case 'group.invite.reset':
        return requireMethods([
          ['WAWebWidFactory', ['createWid']],
          ['WAWebGroupInviteJob', ['resetGroupInviteCode']]
        ]);
      case 'group.historyBundle.check':
        return requireMethods([
          ['WAWebWidFactory', ['createWid', 'asGroupWidOrThrow']],
          ['WAWebGroupHistoryGating', ['isGroupHistorySenderEnabled']]
        ]);
      case 'group.historyBundle.inspect':
        return requireGroupHistoryReceiverMethods(false);
      case 'group.historyBundle.process':
        return requireGroupHistoryReceiverMethods(true);
      case 'group.historyBundle.send':
        return requireMethods([
          ['WAWebWidFactory', ['createWid', 'asGroupWidOrThrow']],
          ['WAWebWidToJid', ['widToGroupJid']],
          ['WAWebGroupHistoryGating', ['isGroupHistorySenderEnabled']],
          ['WAWebGroupHistoryRestrictionHelper', ['filterParticipants']],
          ['WAWebSendHistoryBundleAction', ['sendHistoryBundleAction']]
        ]);
      case 'group.memberTag.set': {
        const runtime = globalThis as Record<string, any>;
        if (typeof runtime.WWebJS?.getChat !== 'function') {
          return { status: 'degraded', detail: 'WWebJS.getChat is unavailable.' };
        }
        return detectGroupMemberTagSetter();
      }
      case 'group.participant.add': {
        const runtime = globalThis as Record<string, any>;
        if (
          typeof runtime.WWebJS?.getChat !== 'function'
          || typeof runtime.WWebJS?.getAddParticipantsRpcResult !== 'function'
        ) {
          return { status: 'degraded', detail: 'Direct participant-add helpers are unavailable.' };
        }
        return requireMethods([
          ['WAWebWidFactory', ['createWid']],
          ['WAWebGroupQueryJob', ['queryAndUpdateGroupMetadataById']],
          ['WAWebQueryExistsJob', ['queryWidExists']]
        ]);
      }
      case 'group.participant.inviteV4.send':
        return requireMethods([
          ['WAWebWidFactory', ['createWid']],
          ['WAWebCollections', []],
          ['WAWebChatSendMessages', ['sendGroupInviteMessage']]
        ]);
      case 'group.picture.set': {
        const runtime = globalThis as Record<string, any>;
        if (typeof runtime.WWebJS?.cropAndResizeImage !== 'function') {
          return { status: 'degraded', detail: 'WWebJS.cropAndResizeImage is unavailable.' };
        }
        return requireMethods([
          ['WAWebWidFactory', ['createWid']],
          ['WAWebCollections', []],
          ['WAWebContactProfilePicThumbBridge', ['sendSetPicture']]
        ]);
      }
      case 'group.property.set': {
        const runtime = globalThis as Record<string, any>;
        if (typeof runtime.WWebJS?.getChat !== 'function') {
          return { status: 'degraded', detail: 'WWebJS.getChat is unavailable.' };
        }
        return requireMethods([
          ['WAWebSetPropertyGroupAction', ['setGroupProperty']]
        ]);
      }
      default:
        return { status: 'unsupported', detail: `Unknown private probe: ${String(probeId)}` };
    }
  }

  async function executeProbe(probeId: PrivateProbeId, input: unknown): Promise<unknown> {
    switch (probeId) {
      case 'session.webVersion.read':
        return readWhatsAppWebBuild();
      case 'session.pairingCode.request':
        return requestPairingCode(input);
      case 'poll.votes.read':
        return readPollVotes(input);
      case 'message.quote.inspect':
        return inspectQuotedMessage(input);
      case 'message.private.send':
        return sendPrivateMessage(input);
      case 'chat.historySync.request':
        return requestChatHistorySync(input);
      case 'chat.list.read':
        return readChatList();
      case 'chat.messages.read':
        return readChatMessages(input);
      case 'metadata.chatModel.read':
        return readGroupMetadataFromChatModel(input);
      case 'metadata.groupCollection.read':
        return readGroupMetadataFromCollection(input);
      case 'community.linkedGroups.list':
        return listCommunityLinkedGroups(input);
      case 'community.create':
        return createCommunity(input);
      case 'community.deactivate':
        await deactivateCommunity(input);
        return null;
      case 'community.memberAddPermission.set':
        return setCommunityMemberAddPermission(input);
      case 'community.groupCreatePermission.set':
        return setCommunityGroupCreatePermission(input);
      case 'group.create':
        return createGroup(input);
      case 'group.invite.reset':
        return resetGroupInvite(input);
      case 'group.historyBundle.check':
        return checkGroupHistoryBundle(input);
      case 'group.historyBundle.inspect':
        return inspectGroupHistoryBundles(input);
      case 'group.historyBundle.process':
        return processGroupHistoryBundles(input);
      case 'group.historyBundle.send':
        return sendGroupHistoryBundle(input);
      case 'group.memberTag.set':
        return setGroupMemberTag(input);
      case 'group.participant.add':
        return addSingleGroupParticipant(input);
      case 'group.participant.inviteV4.send':
        return sendSingleGroupParticipantInviteV4(input);
      case 'group.picture.set':
        return setGroupPicture(input);
      case 'group.property.set':
        return setGroupProperty(input);
      default:
        throw new Error(`Unknown private probe: ${String(probeId)}`);
    }
  }

  function getRequire(): ((moduleName: string) => any) | undefined {
    const requireModule = (globalThis as Record<string, any>).require;
    return typeof requireModule === 'function' ? requireModule : undefined;
  }

  function requireOptional(moduleName: string): any {
    const requireModule = getRequire();
    if (!requireModule) {
      return undefined;
    }
    try {
      return requireModule(moduleName);
    } catch {
      return undefined;
    }
  }

  type CommunityDeactivateJob = {
    moduleName: string;
    moduleValue: any;
    methodName: string;
    method: (...args: any[]) => unknown;
    argument: 'wid' | 'parentGroup';
  };

  function resolveCommunityDeactivateJob(): CommunityDeactivateJob | undefined {
    const candidates: Array<{
      moduleName: string;
      methods: Array<[string, CommunityDeactivateJob['argument']]>;
    }> = [
      {
        moduleName: 'WAWebGroupCommunityJob',
        methods: [
          ['sendDeactivateCommunity', 'parentGroup'],
          ['deactivateCommunity', 'wid'],
          ['deleteCommunity', 'wid']
        ]
      },
      {
        moduleName: 'WAWebCommunityDeactivateJob',
        methods: [
          ['sendDeactivateCommunity', 'parentGroup'],
          ['deactivateCommunity', 'wid'],
          ['deactivate', 'wid'],
          ['deleteCommunity', 'wid']
        ]
      }
    ];
    for (const candidate of candidates) {
      const required = requireOptional(candidate.moduleName);
      for (const moduleValue of [required, required?.default]) {
        if (!moduleValue) {
          continue;
        }
        for (const [methodName, argument] of candidate.methods) {
          const method = moduleValue[methodName];
          if (typeof method === 'function') {
            return {
              moduleName: candidate.moduleName,
              moduleValue,
              methodName,
              method,
              argument
            };
          }
        }
      }
    }
    return undefined;
  }

  async function ensureCommunityDeactivateJob(timeoutMs: number): Promise<boolean> {
    if (resolveCommunityDeactivateJob()) {
      return true;
    }
    const requiredBootloader = requireOptional('Bootloader');
    const bootloader = typeof requiredBootloader?.loadModules === 'function'
      ? requiredBootloader
      : requiredBootloader?.default;
    if (typeof bootloader?.loadModules !== 'function') {
      return false;
    }

    // Current Meta-loader builds register WAWebGroupCommunityJob only after a
    // community UI bundle is requested. Keep both the known bundle list and
    // rename fallback bounded so capability reads cannot fan out downloads.
    const preferredComponents = [
      'WAWebDeactivateCommunityDrawer.react',
      'WAWebCommunityFlow.react',
      'WAWebNewGroupFlow.react'
    ];
    const componentMap = bootloader.__debug?.componentMap;
    let components = preferredComponents;
    if (componentMap && typeof componentMap.has === 'function' && typeof componentMap.keys === 'function') {
      components = preferredComponents.filter((component) => componentMap.has(component));
      if (components.length === 0) {
        components = [];
        for (const component of componentMap.keys()) {
          if (components.length >= 8) {
            break;
          }
          if (typeof component === 'string' && /communit/i.test(component)) {
            components.push(component);
          }
        }
      }
    }

    const startedAt = Date.now();
    for (const component of [...new Set(components)]) {
      const remainingMs = timeoutMs - (Date.now() - startedAt);
      if (remainingMs <= 0) {
        break;
      }
      try {
        await bootloadPrivateProbeComponent(bootloader, component, remainingMs);
      } catch {
        continue;
      }
      if (resolveCommunityDeactivateJob()) {
        return true;
      }
    }
    return Boolean(resolveCommunityDeactivateJob());
  }

  function bootloadPrivateProbeComponent(
    bootloader: { loadModules(components: string[], callback: () => void, context: string): unknown },
    component: string,
    timeoutMs: number
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error(`WhatsApp component ${component} did not load before the private-probe deadline.`));
        }
      }, timeoutMs);
      try {
        bootloader.loadModules([component], () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve();
          }
        }, 'WABP');
      } catch (error) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  function requireAnyModules(groups: string[][]): PrivateProbeDetection {
    const requireModule = getRequire();
    if (!requireModule) {
      return { status: 'unsupported', detail: 'WhatsApp runtime module loader is unavailable.' };
    }
    for (const moduleNames of groups) {
      if (!moduleNames.some((moduleName) => Boolean(requireOptional(moduleName)))) {
        return { status: 'unsupported', detail: `Missing module: ${moduleNames.join(' or ')}.` };
      }
    }
    return { status: 'available' };
  }

  function requireMethods(specs: Array<[string, string[]]>): PrivateProbeDetection {
    const requireModule = getRequire();
    if (!requireModule) {
      return { status: 'unsupported', detail: 'WhatsApp runtime module loader is unavailable.' };
    }
    for (const [moduleName, methodNames] of specs) {
      const moduleValue = requireOptional(moduleName);
      if (!moduleValue) {
        return { status: 'unsupported', detail: `Missing module: ${moduleName}.` };
      }
      for (const methodName of methodNames) {
        if (typeof moduleValue?.[methodName] !== 'function') {
          return { status: 'unsupported', detail: `Missing method: ${moduleName}.${methodName}.` };
        }
      }
    }
    return { status: 'available' };
  }

  function requireAnyModuleMethod(specs: Array<[string, string[]]>): PrivateProbeDetection {
    const requireModule = getRequire();
    if (!requireModule) {
      return { status: 'unsupported', detail: 'WhatsApp runtime module loader is unavailable.' };
    }
    const missing: string[] = [];
    for (const [moduleName, methodNames] of specs) {
      const moduleValue = requireOptional(moduleName);
      if (!moduleValue) {
        missing.push(moduleName);
        continue;
      }
      if (methodNames.some((methodName) => typeof moduleValue?.[methodName] === 'function')) {
        return { status: 'available', detail: `Using ${moduleName}.` };
      }
      missing.push(`${moduleName}.${methodNames.join('|')}`);
    }
    return { status: 'unsupported', detail: `No compatible module/method found: ${missing.join(', ')}.` };
  }

  type GroupMemberTagSetter =
    | {
      kind: 'memberLabelSendAction';
      moduleName: string;
      moduleValue: any;
      methodName: 'sendMemberLabelMsg';
      resultModule?: any;
    }
    | {
      kind: 'legacyAction';
      moduleName: string;
      moduleValue: any;
      methodName: string;
    };

  async function detectGroupMemberTagSetter(): Promise<PrivateProbeDetection> {
    const setter = await resolveGroupMemberTagSetter();
    return setter
      ? { status: 'available', detail: `Using ${setter.moduleName}.${setter.methodName}.` }
      : {
          status: 'unsupported',
          detail: 'No compatible group member tag setter module/method was found.'
        };
  }

  function requireGroupHistoryReceiverMethods(requireProcessor: boolean): PrivateProbeDetection {
    const base = requireMethods([
      ['WAWebWidFactory', ['createWid']],
      ['WAWebCollections', []],
      ['WAWebMsgGetters', [
        'getIsMdHistoryMsg',
        'getGroupHistoryBundleMessageKey',
        'getGroupHistoryBundleMetadata',
        'getGroupHistoryIndividualMessageInfo'
      ]],
      ['WAWebGroupHistoryUtils', ['isValidHistoryBundleToProcess']]
    ]);
    if (base.status !== 'available' || !requireProcessor) {
      return base;
    }
    return requireMethods([
      ['WAWebGroupHistoryBundleProcessor', ['processMessageHistoryBundle']]
    ]);
  }

  function readWhatsAppWebBuild(): string | null {
    const runtime = globalThis as Record<string, any>;
    const candidates = [
      runtime.Debug?.VERSION,
      runtime.Debug?.VERSION_STR,
      runtime.Store?.Conn?.waVersion,
      runtime.Store?.Conn?.webVersion,
      runtime.WWebJS?.version
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate.trim();
      }
      if (Array.isArray(candidate) && candidate.length > 0) {
        return candidate.join('.');
      }
    }
    return null;
  }

  async function requestPairingCode(input: unknown): Promise<{ code: string }> {
    const record = isRecord(input) ? input : {};
    const phoneNumber = String(record.phoneNumber ?? '');
    const showNotification = record.showNotification === true;
    const requestedReadinessTimeoutMs = Number(record.readinessTimeoutMs ?? 30000);
    const readinessTimeoutMs = Math.min(
      30000,
      Math.max(1000, Number.isFinite(requestedReadinessTimeoutMs) ? requestedReadinessTimeoutMs : 30000)
    );
    let pairing = resolvePairingCodeApi();
    const startedAt = Date.now();
    while (!pairing && Date.now() - startedAt < readinessTimeoutMs) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      pairing = resolvePairingCodeApi();
    }
    if (!pairing) {
      throw new Error(`WhatsApp pairing API did not become ready within ${Math.ceil(readinessTimeoutMs / 1000)} seconds.`);
    }
    pairing.setPairingType('ALT_DEVICE_LINKING');
    await pairing.initializeAltDeviceLinking();
    const code = await pairing.startAltLinkingFlow(phoneNumber, showNotification);
    return { code: String(code) };
  }

  function resolvePairingCodeApi(): any {
    const runtime = globalThis as Record<string, any>;
    const authStore = runtime.AuthStore as Record<string, any> | undefined;
    return authStore?.PairingCodeLinkUtils ?? requireOptional('WAWebAltDeviceLinkingApi');
  }

  async function readGroupMetadataFromChatModel(input: unknown): Promise<unknown | null> {
    const targetChatId = String(isRecord(input) ? input.chatId ?? '' : '');
    const runtime = globalThis as Record<string, any>;
    const requireModule = getRequire();
    const wwebjs = runtime.WWebJS;
    if (!requireModule || typeof wwebjs?.getChatModel !== 'function') {
      return null;
    }

    const collections = requireModule('WAWebCollections');
    const widFactory = requireModule('WAWebWidFactory');
    const chatWid = typeof widFactory?.createWid === 'function'
      ? widFactory.createWid(targetChatId)
      : targetChatId;
    let chat = collections?.Chat?.get?.(chatWid) ?? collections?.Chat?.get?.(targetChatId);
    if (!chat) {
      const findResult = await requireModule('WAWebFindChatAction')?.findOrCreateLatestChat?.(chatWid);
      chat = findResult?.chat;
    }
    return chat ? wwebjs.getChatModel(chat) : null;
  }

  function readChatList(): PrivateProbeKnownChat[] {
    const chats = chatModelsArray();
    return chats.flatMap((chat) => {
      const chatId = chatIdFromChat(chat);
      if (!chatId) {
        return [];
      }
      const displayName = cleanText(
        chat?.name ??
        chat?.formattedTitle ??
        chat?.contact?.name ??
        chat?.contact?.pushname ??
        chat?.groupMetadata?.subject
      );
      const lastMessageTimestamp = numberValue(
        chat?.timestamp ??
        chat?.t ??
        chat?.lastMessage?.timestamp ??
        chat?.lastReceivedKey?.t
      );
      return [{
        chatId,
        ...(displayName ? { displayName } : {}),
        isGroup: Boolean(chat?.isGroup || chat?.groupMetadata || chatId.endsWith('@g.us')),
        ...(lastMessageTimestamp ? { lastMessageTimestamp } : {})
      }];
    });
  }

  async function readChatMessages(input: unknown): Promise<unknown[]> {
    const targetChatId = String(isRecord(input) ? input.chatId ?? '' : '').trim();
    const limit = positiveInteger(isRecord(input) ? input.limit : undefined);
    const fromMe = typeof (isRecord(input) ? input.fromMe : undefined) === 'boolean'
      ? Boolean((input as Record<string, any>).fromMe)
      : undefined;
    const runtime = globalThis as Record<string, any>;
    const messageModel = runtime.WWebJS?.getMessageModel;
    if (typeof messageModel !== 'function') {
      throw new Error('WWebJS.getMessageModel is unavailable.');
    }
    const chat = findLoadedChat(targetChatId);
    if (!chat?.msgs?.getModelsArray) {
      return [];
    }
    const filter = (message: any) => {
      if (message?.isNotification) {
        return false;
      }
      if (fromMe !== undefined && message?.id?.fromMe !== fromMe) {
        return false;
      }
      return true;
    };
    let messages = chat.msgs.getModelsArray().filter(filter);
    if (limit && messages.length < limit) {
      const loader = getRequire()?.('WAWebChatLoadMessages');
      while (messages.length < limit && typeof loader?.loadEarlierMsgs === 'function') {
        const loadedMessages = await loader.loadEarlierMsgs({ chat });
        if (!Array.isArray(loadedMessages) || loadedMessages.length === 0) {
          break;
        }
        messages = [...loadedMessages.filter(filter), ...messages];
      }
    }
    if (limit && messages.length > limit) {
      messages = messages
        .slice()
        .sort((left: any, right: any) => messageTimestamp(left) - messageTimestamp(right))
        .slice(messages.length - limit);
    }
    return messages.flatMap((message: any) => {
      try {
        const model = messageModel(message);
        return model ? [model] : [];
      } catch {
        return [];
      }
    });
  }

  async function readGroupMetadataFromCollection(input: unknown): Promise<unknown | null> {
    const targetChatId = String(isRecord(input) ? input.chatId ?? '' : '');
    const requireModule = getRequire();
    if (!requireModule) {
      return null;
    }

    const collections = requireModule('WAWebCollections');
    const widFactory = requireModule('WAWebWidFactory');
    const chatWid = typeof widFactory?.createWid === 'function'
      ? widFactory.createWid(targetChatId)
      : targetChatId;
    const collection = collections?.GroupMetadata ?? collections?.WAWebGroupMetadataCollection;
    if (!collection) {
      return null;
    }

    if (typeof collection.update === 'function') {
      await collection.update(chatWid);
    }

    const model = collection.get?.(chatWid) ?? collection.get?.(targetChatId);
    if (!model) {
      return null;
    }

    return typeof model.serialize === 'function' ? model.serialize() : model;
  }

  async function listCommunityLinkedGroups(input: unknown): Promise<PrivateProbeCommunityLinkedGroup[]> {
    const communityJid = String(isRecord(input) ? input.communityJid ?? '' : '');
    const requireModule = getRequire();
    if (!requireModule) {
      throw new Error('WhatsApp runtime module loader is unavailable.');
    }
    const errors: string[] = [];
    const groups: PrivateProbeCommunityLinkedGroup[] = [];

    try {
      const wap = requireModule('WAWap');
      const sendIq = requireModule('WADeprecatedSendIq');
      if (typeof wap?.wap !== 'function' || typeof sendIq?.deprecatedCastStanza !== 'function') {
        throw new Error('WhatsApp community query modules are unavailable.');
      }
      const stanza = wap.wap('iq', {
        id: typeof wap.generateId === 'function' ? wap.generateId() : 'community-' + Date.now(),
        to: communityJid,
        type: 'get',
        xmlns: 'w:g2'
      }, [wap.wap('sub_groups', {})]);
      groups.push(...parseCommunityLinkedGroups(await sendIq.deprecatedCastStanza(stanza), communityJid));
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }

    try {
      groups.push(...(await listUnjoinedCommunitySubgroups(requireModule, communityJid)));
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }

    try {
      groups.push(...listJoinedCommunitySubgroups(requireModule, communityJid));
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }

    const uniqueGroups = uniqueLinkedGroups(groups);
    if (uniqueGroups.length === 0 && errors.length > 0) {
      throw new Error(errors.join(' '));
    }
    return uniqueGroups;
  }

  async function createCommunity(input: unknown): Promise<PrivateProbeCreatedCommunity> {
    const record = isRecord(input) ? input : {};
    const communityTitle = String(record.title ?? '');
    const communityOptions = isRecord(record.options) ? record.options : {};
    const description = typeof communityOptions.description === 'string' ? communityOptions.description : undefined;
    const candidates = [
      { moduleName: 'WAWebCommunityCreateJob', methodNames: ['createCommunity', 'create'] },
      { moduleName: 'WAWebCommunityCreateUtils', methodNames: ['createCommunity', 'create'] },
      { moduleName: 'WAWebCommunityCreateStore', methodNames: ['createCommunity', 'create'] }
    ];
    for (const candidate of candidates) {
      let moduleValue: any;
      try {
        moduleValue = requireOptional(candidate.moduleName);
      } catch {
        continue;
      }
      for (const methodName of candidate.methodNames) {
        const create = moduleValue?.[methodName];
        if (typeof create !== 'function') {
          continue;
        }
        const raw = await create.call(moduleValue, {
          title: communityTitle,
          subject: communityTitle,
          name: communityTitle,
          description: description ?? ''
        });
        const normalized = normalizeCreatedCommunity(raw, communityTitle, description);
        if (!normalized.chatId) {
          throw new Error('WhatsApp private createCommunity returned no community chat id.');
        }
        return normalized;
      }
    }
    throw new Error('WhatsApp Web community creation modules are unavailable.');
  }

  async function createGroup(input: unknown): Promise<PrivateProbeCreatedGroup> {
    const record = isRecord(input) ? input : {};
    const title = String(record.title ?? '').trim();
    if (!title) {
      throw new Error('group.create requires a title.');
    }
    const options = isRecord(record.options) ? record.options : {};
    const requestedParticipantWids = stringArray(record.participantWids);
    const requireModule = getRequire();
    if (!requireModule) {
      throw new Error('WhatsApp runtime module loader is unavailable.');
    }
    const widFactory = requireModule('WAWebWidFactory');
    const queryExists = requireModule('WAWebQueryExistsJob');
    const groupCreate = requireModule('WAWebGroupCreateJob');
    if (
      typeof widFactory?.createWid !== 'function' ||
      typeof queryExists?.queryWidExists !== 'function' ||
      typeof groupCreate?.createGroup !== 'function'
    ) {
      throw new Error('WhatsApp group creation modules are unavailable.');
    }

    const participantData: NonNullable<PrivateProbeCreatedGroup['participants']> = {};
    const participantWidInputs = [];
    const failedParticipantWids: string[] = [];
    const addParticipantResultCodes: Record<string | number, string> = {
      default: 'An unknown error occupied while adding a participant',
      200: 'The participant was added successfully',
      403: 'The participant can be added by sending private invitation only',
      404: 'The phone number is not registered on WhatsApp'
    };

    for (const participantWid of requestedParticipantWids) {
      const pWid = widFactory.createWid(participantWid);
      if ((await queryExists.queryWidExists(pWid))?.wid) {
        participantWidInputs.push({ phoneNumber: pWid });
      } else {
        failedParticipantWids.push(participantWid);
      }
    }

    const explicitAddressingMode = typeof options.addressingModeOverride === 'string'
      ? options.addressingModeOverride.trim()
      : '';
    const addressingModeOverride = explicitAddressingMode
      || (requestedParticipantWids.length === 0
        ? ''
        : requestedParticipantWids.every((participantWid) => participantWid.endsWith('@c.us'))
          ? 'pn'
          : 'lid');
    const messageTimer = Number(options.messageTimer ?? 0);
    const createOptions = {
      ...(addressingModeOverride ? { addressingModeOverride } : {}),
      memberAddMode: options.memberAddMode ?? false,
      membershipApprovalMode: options.membershipApprovalMode ?? false,
      announce: options.isAnnounce ?? options.announce ?? false,
      restrict: options.isRestrict !== undefined ? !options.isRestrict : false,
      ephemeralDuration: Number.isFinite(messageTimer) ? messageTimer : 0,
      title
    };

    const createGroupResult = await withProbeTimeout<any>(
      groupCreate.createGroup(createOptions, participantWidInputs),
      30_000,
      `WhatsApp group creation timed out for title length ${String(title.length)}.`
    );

    const createParticipants = Array.isArray(createGroupResult?.participants)
      ? createGroupResult.participants
      : [];
    // If create itself returned a throttled participant row, do not issue any
    // secondary invite mutation while that throttle is active.
    let inviteRateLimited = createParticipants.some(
      (participant: any) => participant?.error === 429
    );
    let inviteRateLimitObservation: PrivateProbeCreatedGroup['rateLimitObservation'];
    for (const participant of createParticipants) {
      let participantWid = participant?.wid;
      if (participantWid?.server === 'lid') {
        const apiContact = requireOptional('WAWebApiContact');
        if (typeof apiContact?.getPhoneNumber === 'function') {
          participantWid = apiContact.getPhoneNumber(participantWid);
        }
      }
      const participantId = normalizeWid(participantWid);
      let statusCode = typeof participant?.error === 'number' ? participant.error : 200;
      let statusMessage = addParticipantResultCodes[statusCode] || addParticipantResultCodes.default;
      let isInviteV4Sent = false;
      if (options.autoSendInviteV4 !== false && statusCode === 403 && !inviteRateLimited) {
        const invite = await sendCreateGroupInviteV4(
          createGroupResult,
          participant,
          String(options.comment ?? '')
        );
        isInviteV4Sent = invite.sent;
        if (invite.statusCode !== undefined) {
          statusCode = invite.statusCode;
          statusMessage = invite.message || `WhatsApp rejected the private group invitation with status ${String(invite.statusCode)}.`;
          if (invite.statusCode === 429) {
            inviteRateLimited = true;
            inviteRateLimitObservation = {
              code: 'rate_overlimit',
              outcome: 'unknown',
              ...(invite.message ? { message: invite.message } : {})
            };
          }
        }
      }
      participantData[participantId || String(participant?.wid ?? 'unknown')] = {
        statusCode,
        message: statusMessage,
        isGroupCreator: participant?.type === 'superadmin',
        isInviteV4Sent
      };
    }

    for (const failedParticipantWid of failedParticipantWids) {
      participantData[failedParticipantWid] = {
        statusCode: 404,
        message: addParticipantResultCodes[404],
        isGroupCreator: false,
        isInviteV4Sent: false
      };
    }

    const chatId = normalizeWid(createGroupResult?.wid ?? createGroupResult?.gid);
    if (!chatId) {
      throw new Error('WhatsApp private createGroup returned no group chat id.');
    }
    return {
      chatId,
      title: typeof createGroupResult?.subject === 'string' ? createGroupResult.subject : title,
      participants: participantData,
      ...(inviteRateLimitObservation ? { rateLimitObservation: inviteRateLimitObservation } : {})
    };
  }

  async function sendCreateGroupInviteV4(
    createGroupResult: any,
    participant: any,
    comment: string
  ): Promise<{ sent: boolean; statusCode?: number; message?: string }> {
    try {
      const collections = requireOptional('WAWebCollections');
      const chatSendMessages = requireOptional('WAWebChatSendMessages');
      const runtime = globalThis as Record<string, any>;
      if (
        typeof collections?.Contact?.gadd !== 'function' ||
        typeof collections?.Chat?.get !== 'function' ||
        typeof collections?.Chat?.find !== 'function' ||
        typeof chatSendMessages?.sendGroupInviteMessage !== 'function' ||
        typeof runtime.WWebJS?.getProfilePicThumbToBase64 !== 'function'
      ) {
        return { sent: false };
      }
      collections.Contact.gadd(participant.wid, { silent: true });
      const userChat = collections.Chat.get(participant.wid) || (await collections.Chat.find(participant.wid));
      const addParticipantResult = await chatSendMessages.sendGroupInviteMessage(
        userChat,
        createGroupResult.wid._serialized,
        createGroupResult.subject,
        participant.invite_code,
        participant.invite_code_exp,
        comment,
        await runtime.WWebJS.getProfilePicThumbToBase64(createGroupResult.wid)
      );
      if (addParticipantResult?.messageSendResult === 'OK') {
        return { sent: true };
      }
      const statusCode = numericPrivateProbeStatusCode(addParticipantResult?.ackErrorCode);
      return {
        sent: false,
        ...(statusCode !== undefined ? { statusCode } : {})
      };
    } catch (error: any) {
      const statusCode = numericPrivateProbeStatusCode(error?.statusCode ?? error?.status);
      return {
        sent: false,
        ...(statusCode !== undefined ? { statusCode } : {}),
        ...(typeof error?.message === 'string' && error.message ? { message: error.message } : {})
      };
    }
  }

  function numericPrivateProbeStatusCode(value: unknown): number | undefined {
    if (typeof value === 'number') {
      return Number.isSafeInteger(value) ? value : undefined;
    }
    if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) {
      return undefined;
    }
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }

  async function deactivateCommunity(input: unknown): Promise<void> {
    const record = isRecord(input) ? input : {};
    const communityJid = String(record.communityJid ?? '');
    if (!communityJid) {
      throw new Error('community.deactivate requires communityJid.');
    }
    if (await deactivateCommunityWithCurrentJob(communityJid)) {
      return;
    }
    throw new Error('WhatsApp owner-only community deactivation job is unavailable.');
  }

  async function deactivateCommunityWithCurrentJob(communityJid: string): Promise<boolean> {
    await ensureCommunityDeactivateJob(15_000);
    const widFactory = requireOptional('WAWebWidFactory');
    if (typeof widFactory?.createWid !== 'function') {
      return false;
    }
    const communityWid = widFactory.createWid(communityJid);
    const job = resolveCommunityDeactivateJob();
    if (!job) {
      return false;
    }
    const argument = job.argument === 'parentGroup'
      ? { parentGroupId: communityWid }
      : communityWid;
    const result = await job.method.call(job.moduleValue, argument);
    if (result === false) {
      throw new Error('WhatsApp community deactivate operation was rejected.');
    }
    return true;
  }

  async function setCommunityMemberAddPermission(input: unknown): Promise<boolean> {
    return setCommunityProperty(input, 'member_add_mode', (record) => record.enabled === true ? 'all_member_add' : 'admin_add');
  }

  async function setCommunityGroupCreatePermission(input: unknown): Promise<boolean> {
    return setCommunityProperty(input, 'allow_non_admin_sub_group_creation', (record) => record.enabled === true);
  }

  async function setCommunityProperty(
    input: unknown,
    propertyName: string,
    propertyValue: (record: Record<string, any>) => string | number | boolean
  ): Promise<boolean> {
    const record = isRecord(input) ? input : {};
    const communityJid = String(record.communityJid ?? '');
    if (!communityJid) {
      throw new Error(propertyName + ' requires communityJid.');
    }
    if (typeof record.enabled !== 'boolean') {
      throw new Error(propertyName + ' requires boolean enabled.');
    }
    return setGroupProperty({
      groupId: communityJid,
      propertyName,
      propertyValue: propertyValue(record)
    });
  }

  async function resetGroupInvite(input: unknown): Promise<string | null> {
    const groupId = String(isRecord(input) ? input.groupId ?? '' : '');
    const requireModule = getRequire();
    if (!requireModule) {
      throw new Error('WhatsApp runtime module loader is unavailable.');
    }
    const widFactory = requireModule('WAWebWidFactory');
    const inviteJob = requireModule('WAWebGroupInviteJob');
    if (typeof widFactory?.createWid !== 'function' || typeof inviteJob?.resetGroupInviteCode !== 'function') {
      throw new Error('WhatsApp group invite reset modules are unavailable.');
    }
    const codeResult = await inviteJob.resetGroupInviteCode(widFactory.createWid(groupId));
    const inviteCode = typeof codeResult === 'string' ? codeResult : codeResult?.code;
    return typeof inviteCode === 'string' && inviteCode.trim() ? inviteCode : null;
  }

  async function sendGroupHistoryBundle(input: unknown): Promise<PrivateProbeHistoryBundleResult> {
    const record = isRecord(input) ? input : {};
    const groupId = String(record.groupId ?? '');
    const selectedMessageCount = historyMessageCount(record.selectedMessageCount);
    const participantWids = stringArray(record.participantWids);
    if (!groupId || participantWids.length === 0) {
      throw new Error('group.historyBundle.send requires groupId and participantWids.');
    }
    const requireModule = getRequire();
    if (!requireModule) {
      throw new Error('WhatsApp runtime module loader is unavailable.');
    }
    const widFactory = requireModule('WAWebWidFactory');
    const widToJid = requireModule('WAWebWidToJid');
    const gating = requireModule('WAWebGroupHistoryGating');
    const restriction = requireModule('WAWebGroupHistoryRestrictionHelper');
    const sender = requireModule('WAWebSendHistoryBundleAction');
    if (
      typeof widFactory?.createWid !== 'function' ||
      typeof widFactory?.asGroupWidOrThrow !== 'function' ||
      typeof widToJid?.widToGroupJid !== 'function' ||
      typeof gating?.isGroupHistorySenderEnabled !== 'function' ||
      typeof restriction?.filterParticipants !== 'function' ||
      typeof sender?.sendHistoryBundleAction !== 'function'
    ) {
      throw new Error('WhatsApp group-history sender modules are unavailable.');
    }

    const groupWid = widFactory.asGroupWidOrThrow(widFactory.createWid(groupId));
    if (gating.isGroupHistorySenderEnabled(groupWid) !== true) {
      throw new Error('WhatsApp group-history sender is not enabled for this group.');
    }
    const participantWidObjects = participantWids.map((participantWid) => widFactory.createWid(participantWid));
    const filtered = restriction.filterParticipants(participantWidObjects);
    const historyReceivers = Array.isArray(filtered?.historyReceivers) ? filtered.historyReceivers : participantWidObjects;
    const nonHistoryReceivers = Array.isArray(filtered?.nonHistoryReceivers) ? filtered.nonHistoryReceivers : [];
    if (historyReceivers.length === 0) {
      return {
        selectedMessageCount,
        requestedParticipantWids: participantWids,
        historyReceiverCount: 0,
        nonHistoryReceiverCount: nonHistoryReceivers.length
      };
    }
    await sender.sendHistoryBundleAction(
      widToJid.widToGroupJid(groupWid),
      historyReceivers,
      nonHistoryReceivers,
      selectedMessageCount,
      Date.now()
    );
    return {
      selectedMessageCount,
      requestedParticipantWids: participantWids,
      historyReceiverCount: historyReceivers.length,
      nonHistoryReceiverCount: nonHistoryReceivers.length
    };
  }

  function checkGroupHistoryBundle(input: unknown): PrivateProbeHistoryBundleCheckResult {
    const record = isRecord(input) ? input : {};
    const groupId = String(record.groupId ?? '');
    if (!groupId) {
      throw new Error('group.historyBundle.check requires groupId.');
    }
    const requireModule = getRequire();
    if (!requireModule) {
      throw new Error('WhatsApp runtime module loader is unavailable.');
    }
    const widFactory = requireModule('WAWebWidFactory');
    const gating = requireModule('WAWebGroupHistoryGating');
    if (
      typeof widFactory?.createWid !== 'function' ||
      typeof widFactory?.asGroupWidOrThrow !== 'function' ||
      typeof gating?.isGroupHistorySenderEnabled !== 'function'
    ) {
      throw new Error('WhatsApp group-history sender gating modules are unavailable.');
    }
    const groupWid = widFactory.asGroupWidOrThrow(widFactory.createWid(groupId));
    const enabled: unknown = gating.isGroupHistorySenderEnabled(groupWid);
    return { enabled: typeof enabled === 'boolean' ? enabled : null };
  }

  async function inspectGroupHistoryBundles(input: unknown): Promise<ChatHistoryBundleInspectResult> {
    const context = await groupHistoryReceiverContext(input);
    return summarizeGroupHistoryBundles(context.chatId, context.messages, context.getters, context.utils);
  }

  async function processGroupHistoryBundles(input: unknown): Promise<ChatHistoryBundleProcessResult> {
    const context = await groupHistoryReceiverContext(input);
    const processor = context.requireModule('WAWebGroupHistoryBundleProcessor');
    if (typeof processor?.processMessageHistoryBundle !== 'function') {
      throw new Error('WhatsApp group-history bundle processor is unavailable.');
    }

    const before = summarizeGroupHistoryBundles(context.chatId, context.messages, context.getters, context.utils);
    let processedBundleMessages = 0;
    let failedBundleMessages = 0;
    const errors: string[] = [];

    for (const message of context.messages) {
      const candidate = groupHistoryBundleCandidate(message, context.getters, context.utils);
      if (!candidate.valid || !candidate.bundleMessageKey) {
        continue;
      }
      try {
        await processor.processMessageHistoryBundle(message, candidate.bundleMessageKey, candidate.bundleMetadata);
        processedBundleMessages += 1;
      } catch (error) {
        failedBundleMessages += 1;
        if (errors.length < 5) {
          errors.push(error instanceof Error ? error.message : String(error));
        }
      }
    }

    const refreshed = await groupHistoryReceiverContext(input);
    const after = summarizeGroupHistoryBundles(refreshed.chatId, refreshed.messages, refreshed.getters, refreshed.utils);
    return {
      ...after,
      validBundleMessages: before.validBundleMessages,
      invalidBundleMessages: before.invalidBundleMessages,
      processedBundleMessages,
      failedBundleMessages,
      errors
    };
  }

  async function groupHistoryReceiverContext(input: unknown): Promise<{
    chatId: string;
    requireModule: (moduleName: string) => any;
    messages: any[];
    getters: any;
    utils: any;
  }> {
    const record = isRecord(input) ? input : {};
    const chatId = String(record.chatId ?? record.groupId ?? '');
    if (!chatId) {
      throw new Error('group.historyBundle requires chatId.');
    }
    const requireModule = getRequire();
    if (!requireModule) {
      throw new Error('WhatsApp runtime module loader is unavailable.');
    }
    const widFactory = requireModule('WAWebWidFactory');
    const collections = requireModule('WAWebCollections');
    const getters = requireModule('WAWebMsgGetters');
    const utils = requireModule('WAWebGroupHistoryUtils');
    if (
      typeof widFactory?.createWid !== 'function' ||
      !collections ||
      typeof getters?.getIsMdHistoryMsg !== 'function' ||
      typeof getters?.getGroupHistoryBundleMessageKey !== 'function' ||
      typeof getters?.getGroupHistoryBundleMetadata !== 'function' ||
      typeof getters?.getGroupHistoryIndividualMessageInfo !== 'function' ||
      typeof utils?.isValidHistoryBundleToProcess !== 'function'
    ) {
      throw new Error('WhatsApp group-history receiver modules are unavailable.');
    }

    const chatWid = widFactory.createWid(chatId);
    const chat = collections?.Chat?.get?.(chatWid) ??
      collections?.Chat?.get?.(chatId) ??
      await collections?.Chat?.find?.(chatWid);
    return {
      chatId,
      requireModule,
      messages: chatMessagesForHistoryInspection(chat, collections, chatId),
      getters,
      utils
    };
  }

  function summarizeGroupHistoryBundles(
    chatId: string,
    messages: any[],
    getters: any,
    utils: any
  ): ChatHistoryBundleInspectResult {
    let validBundleMessages = 0;
    let invalidBundleMessages = 0;
    let importedHistoryMessages = 0;

    for (const message of messages) {
      if (safeBooleanGetter(getters.getIsMdHistoryMsg, message)) {
        importedHistoryMessages += 1;
      }
      const candidate = groupHistoryBundleCandidate(message, getters, utils);
      if (!candidate.candidate) {
        continue;
      }
      if (candidate.valid) {
        validBundleMessages += 1;
      } else {
        invalidBundleMessages += 1;
      }
    }

    return {
      chatId,
      scanned: messages.length,
      validBundleMessages,
      invalidBundleMessages,
      importedHistoryMessages
    };
  }

  function groupHistoryBundleCandidate(message: any, getters: any, utils: any): {
    candidate: boolean;
    valid: boolean;
    bundleMessageKey: any;
    bundleMetadata: any;
  } {
    const bundleMessageKey = safeGetter(getters.getGroupHistoryBundleMessageKey, message);
    const bundleMetadata = safeGetter(getters.getGroupHistoryBundleMetadata, message);
    const individualInfo = safeGetter(getters.getGroupHistoryIndividualMessageInfo, message);
    const candidate = Boolean(bundleMessageKey || bundleMetadata || individualInfo);
    if (!candidate) {
      return {
        candidate: false,
        valid: false,
        bundleMessageKey,
        bundleMetadata
      };
    }
    let valid = false;
    try {
      valid = Boolean(utils.isValidHistoryBundleToProcess(message, bundleMessageKey));
    } catch {
      valid = false;
    }
    return {
      candidate,
      valid,
      bundleMessageKey,
      bundleMetadata
    };
  }

  function chatMessagesForHistoryInspection(chat: any, collections: any, chatId: string): any[] {
    const chatMessages = getModelsArray(chat?.msgs);
    if (chatMessages.length > 0) {
      return chatMessages;
    }
    const collectionMessages = getModelsArray(collections?.Msg);
    return collectionMessages.filter((message) => messageChatId(message) === chatId);
  }

  function getModelsArray(value: any): any[] {
    if (!value) {
      return [];
    }
    if (typeof value.getModelsArray === 'function') {
      const models = value.getModelsArray();
      return Array.isArray(models) ? models : [];
    }
    if (Array.isArray(value.models)) {
      return value.models;
    }
    if (Array.isArray(value._models)) {
      return value._models;
    }
    if (typeof value.toArray === 'function') {
      const models = value.toArray();
      return Array.isArray(models) ? models : [];
    }
    return [];
  }

  function messageChatId(message: any): string {
    const remote = message?.id?.remote;
    if (typeof remote === 'string') {
      return remote;
    }
    if (typeof remote?._serialized === 'string') {
      return remote._serialized;
    }
    return '';
  }

  function safeGetter(getter: unknown, message: any): any {
    if (typeof getter !== 'function') {
      return undefined;
    }
    try {
      return getter(message);
    } catch {
      return undefined;
    }
  }

  function safeBooleanGetter(getter: unknown, message: any): boolean {
    return Boolean(safeGetter(getter, message));
  }

  async function requestChatHistorySync(input: unknown): Promise<boolean> {
    const record = isRecord(input) ? input : {};
    const chatId = String(record.chatId ?? '');
    if (!chatId) {
      throw new Error('chat.historySync.request requires chatId.');
    }
    const requireModule = getRequire();
    if (!requireModule) {
      throw new Error('WhatsApp runtime module loader is unavailable.');
    }
    const widFactory = requireModule('WAWebWidFactory');
    const collections = requireModule('WAWebCollections');
    const dataRequest = requireModule('WAWebSendNonMessageDataRequest');
    if (
      typeof widFactory?.createWid !== 'function' ||
      typeof dataRequest?.sendPeerDataOperationRequest !== 'function'
    ) {
      throw new Error('WhatsApp peer history sync modules are unavailable.');
    }
    const chatWid = widFactory.createWid(chatId);
    const chat = collections?.Chat?.get?.(chatWid) ?? await collections?.Chat?.find?.(chatWid);
    if (!chat?.id) {
      return false;
    }
    await dataRequest.sendPeerDataOperationRequest(3, { chatId: chat.id });
    return true;
  }

  async function sendPrivateMessage(input: unknown): Promise<unknown> {
    const record = isRecord(input) ? input : {};
    const targetChatId = String(record.targetChatId ?? '');
    const content = String(record.content ?? '');
    if (!isPrivateUserWidString(targetChatId)) {
      throw new Error(`message.private.send requires a private user JID, got ${targetChatId}.`);
    }
    const runtime = globalThis as Record<string, any>;
    const wwebjs = runtime.WWebJS;
    const requireModule = getRequire();
    if (!wwebjs || !requireModule) {
      throw new Error('WhatsApp Web send helpers are not available.');
    }
    const options = { ...(isRecord(record.options) ? record.options : {}) } as Record<string, any>;
    const widFactory = requireModule('WAWebWidFactory');
    const targetWid = widFactory.createWid(targetChatId);
    if (!targetWid || typeof targetWid.isUser !== 'function' || !targetWid.isUser()) {
      throw new Error(`message.private.send requires a private user JID, got ${targetChatId}.`);
    }
    const chat = await wwebjs.getChat(targetChatId, { getAsModel: false });
    if (!chat) {
      return null;
    }
    try {
      await wwebjs.sendSeen(targetChatId);
    } catch {
      // Sending the outbound message is the important operation here.
    }

    let body: string | undefined = content;
    let mediaOptions: Record<string, any> = {};
    const { getIsNewsletter, getIsBroadcast } = requireModule('WAWebChatGetters');
    const isChannel = getIsNewsletter(chat);
    const isStatus = getIsBroadcast(chat);
    if (options.media) {
      mediaOptions = await wwebjs.processMediaData(options.media, {
        forceSticker: false,
        forceGif: false,
        forceVoice: false,
        forceDocument: Boolean(options.sendMediaAsDocument),
        forceMediaHd: false,
        sendToChannel: isChannel,
        sendToStatus: isStatus
      });
      mediaOptions.caption = options.caption;
      body = mediaOptions.preview;
      mediaOptions.isViewOnce = options.isViewOnce;
      delete options.media;
      delete options.caption;
      delete options.sendMediaAsDocument;
      delete options.isViewOnce;
    }

    let quotedMsgOptions: Record<string, any> = {};
    if (options.quotedMessageId) {
      const quotedMessage = await resolveQuotedMessage(options.quotedMessageId);
      if (quotedMessage) {
        const canReply = canReplyToMessage(quotedMessage);
        if (canReply) {
          quotedMsgOptions = quotedMessage.msgContextInfo(chat);
        } else if (!options.ignoreQuoteErrors) {
          throw new Error(`Quoted message cannot be used as a reply context: ${options.quotedMessageId}`);
        }
      } else if (!options.ignoreQuoteErrors) {
        throw new Error('Could not get the quoted message.');
      }
      delete options.quotedMessageId;
      delete options.ignoreQuoteErrors;
    }

    if (options.mentionedJidList) {
      options.mentionedJidList = options.mentionedJidList
        .map((id: string) => widFactory.createWid(id))
        .filter(Boolean);
    }

    if (options.linkPreview && typeof body === 'string') {
      delete options.linkPreview;
      const { findLink } = requireModule('WALinkify');
      const link = findLink(body);
      if (link) {
        let preview = await requireModule('WAWebLinkPreviewChatAction').getLinkPreview(link);
        if (preview?.data) {
          preview = preview.data;
          preview.preview = true;
          preview.subtype = 'url';
          Object.assign(options, preview);
        }
      }
    } else {
      delete options.linkPreview;
    }

    const { getMeUserMatchingAddressingModeOrThrow } = requireModule('WAWebUserPrefsMeUser');
    const from = getMeUserMatchingAddressingModeOrThrow(targetWid);
    const newId = await requireModule('WAWebMsgKey').newId();
    const newMsgKey = new (requireModule('WAWebMsgKey'))({
      from,
      to: targetWid,
      id: newId,
      selfDir: 'out'
    });
    const extraOptions = options.extraOptions || {};
    delete options.extraOptions;
    const ephemeralFields = requireModule('WAWebGetEphemeralFieldsMsgActionsUtils').getEphemeralFields(chat);
    const message = {
      ...options,
      id: newMsgKey,
      ack: 0,
      body,
      from,
      to: targetWid,
      local: true,
      self: 'out',
      t: parseInt(String(new Date().getTime() / 1000), 10),
      isNewMsg: true,
      type: 'chat',
      ...ephemeralFields,
      ...mediaOptions,
      ...(mediaOptions.toJSON ? mediaOptions.toJSON() : {}),
      ...quotedMsgOptions,
      ...extraOptions
    };
    const [msgPromise, sendMsgResultPromise] = requireModule('WAWebSendMsgChatAction').addAndSendMsgToChat(chat, message);
    await msgPromise;
    if (options.waitUntilMsgSent) {
      const sendResult = await sendMsgResultPromise;
      assertSendResultOk(sendResult);
    }
    const msg = requireModule('WAWebCollections').Msg.get(newMsgKey._serialized);
    return msg ? wwebjs.getMessageModel(msg) : undefined;
  }

  async function readPollVotes(input: unknown): Promise<PrivateProbePollVoteReadback> {
    const record = isRecord(input) ? input : {};
    const pollWaMsgIds = stringArray(record.pollWaMsgIds);
    const singlePollWaMsgId = typeof record.pollWaMsgId === 'string' && record.pollWaMsgId.trim()
      ? [record.pollWaMsgId.trim()]
      : [];
    const candidatePollWaMsgIds = pollWaMsgIds.length > 0 ? pollWaMsgIds : singlePollWaMsgId;
    if (candidatePollWaMsgIds.length === 0) {
      throw new Error('poll.votes.read requires pollWaMsgId or pollWaMsgIds.');
    }
    const requireModule = getRequire();
    if (!requireModule) {
      throw new Error('WhatsApp runtime module loader is unavailable.');
    }
    const collections = requireModule('WAWebCollections');
    const msgKeyModule = requireModule('WAWebMsgKey');
    const voteSchema = requireModule('WAWebPollsVotesSchema');
    if (
      !collections?.Msg ||
      typeof msgKeyModule?.fromString !== 'function' ||
      typeof voteSchema?.getTable !== 'function'
    ) {
      throw new Error('WhatsApp poll vote table modules are unavailable.');
    }

    const votesByVoter = new Map<string, PrivateProbePollVote>();
    let pollFound = false;
    for (const pollWaMsgId of candidatePollWaMsgIds) {
      const message = await findMessageById(collections, pollWaMsgId);
      pollFound = pollFound || Boolean(message);
      const pollOptions = pollOptionsForMessage(message);
      const pollChatId = pollChatIdForMessageId(pollWaMsgId);
      const rows = await voteSchema.getTable().equals(['parentMsgKey'], msgKeyModule.fromString(pollWaMsgId).toString());
      pollFound = pollFound || (Array.isArray(rows) && rows.length > 0);
      for (const row of Array.isArray(rows) ? rows : []) {
        const voterWid = normalizeWid(row?.sender);
        if (!voterWid) {
          continue;
        }
        const selectedOptionLocalIds = optionLocalIds(row?.selectedOptionLocalIds);
        const selectedOptions = selectedOptionLocalIds.map((localId) => {
          const name = pollOptions.find((option) => option.localId === localId)?.name;
          return {
            id: String(localId),
            ...(name ? { name } : {}),
            number: name ? parsePollOptionNumber(name) ?? localId + 1 : localId + 1
          };
        });
        votesByVoter.set(voterWid, {
          pollWaMsgId,
          ...(pollChatId ? { pollChatId } : {}),
          voterWid,
          selectedOptions,
          selectedOptionIds: selectedOptions.flatMap((option) => option.id ? [option.id] : []),
          selectedOptionNames: selectedOptions.flatMap((option) => option.name ? [option.name] : []),
          selectedOptionNumbers: selectedOptions.flatMap((option) => typeof option.number === 'number' ? [option.number] : []),
          ...(row?.senderTimestampMs ? { interactedAt: new Date(Number(row.senderTimestampMs)).toISOString() } : {})
        });
      }
    }
    return {
      pollFound,
      votes: [...votesByVoter.values()]
    };
  }

  async function findMessageById(collections: any, messageId: string): Promise<any | undefined> {
    const cached = collections?.Msg?.get?.(messageId);
    if (cached) {
      return cached;
    }
    const messagesObject = await collections?.Msg?.getMessagesById?.([messageId]);
    return messagesObject?.messages?.[0];
  }

  function pollOptionsForMessage(message: any): Array<{ localId: number; name: string }> {
    let model: any;
    try {
      model = message && typeof (globalThis as Record<string, any>).WWebJS?.getMessageModel === 'function'
        ? (globalThis as Record<string, any>).WWebJS.getMessageModel(message)
        : undefined;
    } catch {
      model = undefined;
    }
    return (Array.isArray(model?.pollOptions) ? model.pollOptions : Array.isArray(message?.pollOptions) ? message.pollOptions : [])
      .flatMap((option: any) => {
        const localId = Number(option?.localId);
        const name = typeof option?.name === 'string' ? option.name : undefined;
        return Number.isSafeInteger(localId) && localId >= 0 && name ? [{ localId, name }] : [];
      });
  }

  function optionLocalIds(value: unknown): number[] {
    if (value instanceof ArrayBuffer) {
      return [...new Uint8Array(value)];
    }
    if (ArrayBuffer.isView(value)) {
      return [...new Uint8Array(value.buffer, value.byteOffset, value.byteLength)];
    }
    if (Array.isArray(value)) {
      return value.flatMap((entry) => {
        const parsed = Number(entry);
        return Number.isSafeInteger(parsed) && parsed >= 0 ? [parsed] : [];
      });
    }
    return [];
  }

  function pollChatIdForMessageId(messageId: string): string | undefined {
    const parts = messageId.split('_');
    return parts.length >= 3 && parts[1] ? parts[1] : undefined;
  }

  function parsePollOptionNumber(name: string): number | undefined {
    const match = name.trim().match(/^(\d+)[).:-]\s+/);
    const parsed = match?.[1] ? Number(match[1]) : NaN;
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }

  async function inspectQuotedMessage(input: unknown): Promise<PrivateProbeQuoteInspectResult> {
    const record = isRecord(input) ? input : {};
    const quotedMessageId = String(record.quotedMessageId ?? '').trim();
    if (!quotedMessageId) {
      throw new Error('message.quote.inspect requires quotedMessageId.');
    }
    const quotedMessage = await resolveQuotedMessage(quotedMessageId);
    if (!quotedMessage) {
      return { found: false, canReply: false };
    }
    const serialized = typeof quotedMessage.id?._serialized === 'string'
      ? quotedMessage.id._serialized
      : undefined;
    return {
      found: true,
      canReply: canReplyToMessage(quotedMessage),
      ...(serialized ? { messageId: serialized } : {})
    };
  }

  async function resolveQuotedMessage(quotedMessageId: string): Promise<any | undefined> {
    const requireModule = getRequire();
    if (!requireModule) {
      throw new Error('WhatsApp runtime module loader is unavailable.');
    }
    let quotedMessage = requireModule('WAWebCollections')?.Msg?.get?.(quotedMessageId);
    if (!quotedMessage) {
      quotedMessage = (await requireModule('WAWebCollections')?.Msg?.getMessagesById?.([quotedMessageId]))?.messages?.[0];
    }
    return quotedMessage;
  }

  function canReplyToMessage(message: any): boolean {
    const replyUtils = requireOptional('WAWebMsgReply');
    return Boolean(replyUtils ? replyUtils.canReplyMsg(message.unsafe()) : message.canReply?.());
  }

  async function addSingleGroupParticipant(input: unknown): Promise<PrivateProbeParticipantAddResult> {
    const record = isRecord(input) ? input : {};
    const groupId = String(record.groupId ?? '').trim();
    const participantWid = String(record.participantWid ?? '').trim();
    if (!groupId || !participantWid) {
      throw new Error('group.participant.add requires groupId and participantWid.');
    }
    const runtime = globalThis as Record<string, any>;
    const widFactory = requireOptional('WAWebWidFactory');
    const groupQuery = requireOptional('WAWebGroupQueryJob');
    const queryExists = requireOptional('WAWebQueryExistsJob');
    if (
      typeof runtime.WWebJS?.getChat !== 'function'
      || typeof runtime.WWebJS?.getAddParticipantsRpcResult !== 'function'
      || typeof widFactory?.createWid !== 'function'
      || typeof groupQuery?.queryAndUpdateGroupMetadataById !== 'function'
      || typeof queryExists?.queryWidExists !== 'function'
    ) {
      throw new Error('WhatsApp direct participant-add modules are unavailable.');
    }
    const groupWid = widFactory.createWid(groupId);
    const group = await runtime.WWebJS.getChat(groupId, { getAsModel: false });
    await groupQuery.queryAndUpdateGroupMetadataById({ id: groupId });
    const groupParticipants = group?.groupMetadata?.participants?.serialize?.();
    if (!Array.isArray(groupParticipants)) {
      throw new Error('WhatsApp group participant metadata is unavailable.');
    }
    if (!group?.iAmAdmin?.()) {
      throw new Error('The connected WhatsApp account is not a group admin.');
    }
    const requestedWid = widFactory.createWid(participantWid);
    const providerWid = requestedWid?.server === 'lid'
      ? requireOptional('WAWebApiContact')?.getPhoneNumber?.(requestedWid) ?? requestedWid
      : requestedWid;
    if (groupParticipants.some((participant: any) => (
      normalizeWid(participant?.id ?? participant) === participantWid
      || normalizeWid(participant?.id ?? participant) === normalizeWid(providerWid)
    ))) {
      return {
        participantWid,
        code: 409,
        message: 'The participant is already a group member.',
        isInviteV4Sent: false
      };
    }
    if (!(await queryExists.queryWidExists(providerWid))?.wid) {
      return {
        participantWid,
        code: 404,
        message: 'The phone number is not registered on WhatsApp.',
        isInviteV4Sent: false
      };
    }
    // This is the sole native mutation in this probe. Invitation delivery is
    // deliberately exposed as a separate paced probe below.
    const rpcResult = await runtime.WWebJS.getAddParticipantsRpcResult(groupWid, providerWid);
    const code = Number(rpcResult?.code);
    if (!Number.isSafeInteger(code)) {
      throw new Error('WhatsApp participant-add RPC returned no numeric status.');
    }
    const inviteExpiration = Number(rpcResult?.inviteV4CodeExp);
    const inviteCode = typeof rpcResult?.inviteV4Code === 'string'
      ? rpcResult.inviteV4Code
      : '';
    return {
      participantWid,
      code,
      message: code === 200
        ? 'The participant was added successfully.'
        : code === 403
          ? 'The participant can be added by sending a private invitation only.'
          : `WhatsApp rejected the participant update with status ${String(code)}.`,
      isInviteV4Sent: false,
      ...(code === 403
        && rpcResult?.name === 'ParticipantRequestCodeCanBeSent'
        && inviteCode
        && Number.isSafeInteger(inviteExpiration)
        ? { inviteV4: { code: inviteCode, expiration: inviteExpiration } }
        : {})
    };
  }

  async function sendSingleGroupParticipantInviteV4(input: unknown): Promise<boolean> {
    const record = isRecord(input) ? input : {};
    const groupId = String(record.groupId ?? '').trim();
    const participantWid = String(record.participantWid ?? '').trim();
    const inviteCode = String(record.inviteCode ?? '').trim();
    const inviteExpiration = Number(record.inviteExpiration);
    const comment = String(record.comment ?? '');
    if (!groupId || !participantWid || !inviteCode || !Number.isSafeInteger(inviteExpiration)) {
      throw new Error('group.participant.inviteV4.send requires valid group, participant, and invitation evidence.');
    }
    const runtime = globalThis as Record<string, any>;
    const widFactory = requireOptional('WAWebWidFactory');
    const collections = requireOptional('WAWebCollections');
    const chatSendMessages = requireOptional('WAWebChatSendMessages');
    if (
      typeof widFactory?.createWid !== 'function'
      || typeof collections?.Contact?.gadd !== 'function'
      || typeof collections?.Chat?.get !== 'function'
      || typeof collections?.Chat?.find !== 'function'
      || typeof chatSendMessages?.sendGroupInviteMessage !== 'function'
    ) {
      throw new Error('WhatsApp direct private invitation modules are unavailable.');
    }
    const groupWid = widFactory.createWid(groupId);
    const requestedWid = widFactory.createWid(participantWid);
    const providerWid = requestedWid?.server === 'lid'
      ? requireOptional('WAWebApiContact')?.getPhoneNumber?.(requestedWid) ?? requestedWid
      : requestedWid;
    collections.Contact.gadd(providerWid, { silent: true });
    const userChat = collections.Chat.get(providerWid) || await collections.Chat.find(providerWid);
    const group = collections.Chat.get(groupWid) || await collections.Chat.find(groupWid);
    const response = await chatSendMessages.sendGroupInviteMessage(
      userChat,
      groupId,
      group?.formattedTitle || group?.name || groupId,
      inviteCode,
      inviteExpiration,
      comment,
      typeof runtime.WWebJS?.getProfilePicThumbToBase64 === 'function'
        ? await runtime.WWebJS.getProfilePicThumbToBase64(groupWid)
        : ''
    );
    return response?.messageSendResult === 'OK';
  }

  async function setGroupPicture(input: unknown): Promise<boolean> {
    const record = isRecord(input) ? input : {};
    const groupId = String(record.groupId ?? '').trim();
    const media = record.media;
    if (!groupId || !isRecord(media)) {
      throw new Error('group.picture.set requires groupId and media.');
    }
    const runtime = globalThis as Record<string, any>;
    if (typeof runtime.WWebJS?.cropAndResizeImage !== 'function') {
      throw new Error('WhatsApp image preparation helper is unavailable.');
    }
    const thumbnail = await runtime.WWebJS.cropAndResizeImage(media, {
      asDataUrl: true,
      mimetype: 'image/jpeg',
      size: 96
    });
    const profilePicture = await runtime.WWebJS.cropAndResizeImage(media, {
      asDataUrl: true,
      mimetype: 'image/jpeg',
      size: 640
    });
    const widFactory = requireOptional('WAWebWidFactory');
    const collections = requireOptional('WAWebCollections');
    const pictureBridge = requireOptional('WAWebContactProfilePicThumbBridge');
    if (
      typeof widFactory?.createWid !== 'function'
      || typeof collections?.ProfilePicThumb?.get !== 'function'
      || typeof pictureBridge?.sendSetPicture !== 'function'
    ) {
      throw new Error('WhatsApp direct profile-picture modules are unavailable.');
    }
    const collection = collections.ProfilePicThumb.get(groupId)
      || await collections.ProfilePicThumb.find?.(groupId);
    if (!collection?.canSet?.()) {
      return false;
    }
    // Intentionally do not catch ServerStatusCodeError here: its numeric
    // status must cross the probe boundary for structured 429 normalization.
    const response = await pictureBridge.sendSetPicture(
      widFactory.createWid(groupId),
      thumbnail,
      profilePicture
    );
    return response?.status === 200;
  }

  async function setGroupProperty(input: unknown): Promise<boolean> {
    const record = isRecord(input) ? input : {};
    const groupId = String(record.groupId ?? '');
    const propertyName = String(record.propertyName ?? '');
    const propertyValue = record.propertyValue as string | number | boolean;
    const runtime = globalThis as Record<string, any>;
    const chat = await runtime.WWebJS.getChat(groupId, { getAsModel: false });
    try {
      await runtime
        .require('WAWebSetPropertyGroupAction')
        .setGroupProperty(chat, propertyName, propertyValue);
      return true;
    } catch (err: any) {
      if (err?.name === 'ServerStatusCodeError' && !Number.isFinite(err?.statusCode)) {
        return false;
      }
      throw err;
    }
  }

  async function setGroupMemberTag(input: unknown): Promise<boolean> {
    const record = isRecord(input) ? input : {};
    const groupId = String(record.groupId ?? '');
    const tag = String(record.tag ?? '').trim();
    if (!groupId) {
      throw new Error('group.memberTag.set requires groupId.');
    }
    if (tag.length > 30) {
      throw new Error('group.memberTag.set tag must be 30 characters or fewer.');
    }
    const runtime = globalThis as Record<string, any>;
    const setter = await resolveGroupMemberTagSetter();
    if (!setter) {
      throw new Error('WhatsApp group member tag setter modules are unavailable.');
    }
    const chat = await runtime.WWebJS.getChat(groupId, { getAsModel: false });
    const widFactory = requireOptional('WAWebWidFactory');
    const groupWid = typeof widFactory?.createWid === 'function' ? widFactory.createWid(groupId) : groupId;
    try {
      const ok = await invokeGroupMemberTagSetter(setter, {
        chat,
        groupWid,
        groupId,
        tag
      });
      return ok !== false;
    } catch (err: any) {
      if (err?.name === 'ServerStatusCodeError' && !Number.isFinite(err?.statusCode)) {
        return false;
      }
      throw err;
    }
  }

  async function resolveGroupMemberTagSetter(): Promise<GroupMemberTagSetter | undefined> {
    const memberLabelSender = await resolveMemberLabelSendAction();
    if (memberLabelSender) {
      return memberLabelSender;
    }

    const candidates: Array<[string, string[]]> = [
      ['WAWebSetGroupMemberTagAction', [
        'setGroupMemberTag',
        'setMemberTag',
        'setMyGroupMemberTag',
        'setParticipantTag',
        'setGroupParticipantTag'
      ]],
      ['WAWebGroupMemberTagAction', [
        'setGroupMemberTag',
        'setMemberTag',
        'setMyGroupMemberTag',
        'setParticipantTag',
        'setGroupParticipantTag'
      ]],
      ['WAWebGroupParticipantTagAction', [
        'setGroupMemberTag',
        'setMemberTag',
        'setMyGroupMemberTag',
        'setParticipantTag',
        'setGroupParticipantTag'
      ]],
      ['WAWebGroupMemberProfileAction', [
        'setGroupMemberTag',
        'setMemberTag',
        'setMyGroupMemberTag',
        'setParticipantTag',
        'setGroupParticipantTag'
      ]]
    ];
    for (const [moduleName, methodNames] of candidates) {
      const moduleValue = requireOptional(moduleName);
      if (!moduleValue) {
        continue;
      }
      for (const methodName of methodNames) {
        if (typeof moduleValue?.[methodName] === 'function') {
          return { kind: 'legacyAction', moduleName, moduleValue, methodName };
        }
      }
    }
    return undefined;
  }

  async function resolveMemberLabelSendAction(): Promise<GroupMemberTagSetter | undefined> {
    let moduleValue = requireOptional('WAWebSendMemberLabelAction');
    if (typeof moduleValue?.sendMemberLabelMsg !== 'function') {
      await loadLazyWhatsAppModule('WAWebMemberLabelCreateUpdateModal.react');
      moduleValue = requireOptional('WAWebSendMemberLabelAction');
    }
    if (typeof moduleValue?.sendMemberLabelMsg !== 'function') {
      return undefined;
    }
    return {
      kind: 'memberLabelSendAction',
      moduleName: 'WAWebSendMemberLabelAction',
      moduleValue,
      methodName: 'sendMemberLabelMsg',
      resultModule: requireOptional('WAWebSendMsgResultAction')
    };
  }

  async function loadLazyWhatsAppModule(moduleName: string): Promise<void> {
    const jsResourceForInteraction = requireOptional('JSResourceForInteraction');
    if (typeof jsResourceForInteraction !== 'function') {
      return;
    }
    try {
      const resource = jsResourceForInteraction(moduleName);
      const referencedResource = typeof resource?.__setRef === 'function'
        ? resource.__setRef('group.memberTag.set')
        : resource;
      if (typeof referencedResource?.load === 'function') {
        await withProbeTimeout(
          Promise.resolve(referencedResource.load()),
          10_000,
          `WhatsApp module ${moduleName} did not finish loading.`
        );
      }
    } catch {
      // Some modules are not JS resources; callers retry the normal module loader.
    }
  }

  async function invokeGroupMemberTagSetter(
    setter: GroupMemberTagSetter,
    input: { chat: any; groupWid: any; groupId: string; tag: string }
  ): Promise<unknown> {
    if (setter.kind === 'memberLabelSendAction') {
      const result = await withProbeTimeout<any>(
        setter.moduleValue.sendMemberLabelMsg(input.chat, input.tag),
        15_000,
        `WhatsApp group member tag update timed out for ${input.groupId}.`
      );
      const okValue = setter.resultModule?.SendMsgResult?.OK ?? 'OK';
      if (result?.messageSendResult === okValue) {
        return true;
      }
      const resultReason = result?.messageSendResult ? String(result.messageSendResult) : 'missing send result';
      const ackErrorCode = result?.ackErrorCode == null ? '' : ` (ack ${String(result.ackErrorCode)})`;
      throw new Error(`WhatsApp rejected member tag update: ${resultReason}${ackErrorCode}.`);
    }

    const fn = setter.moduleValue[setter.methodName];
    return fn.call(setter.moduleValue, input.chat, input.tag);
  }

  async function withProbeTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    message: string
  ): Promise<T> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_resolve, reject) => {
          timeoutId = setTimeout(() => reject(new Error(message)), timeoutMs);
        })
      ]);
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    }
  }

  function parseCommunityLinkedGroups(node: unknown, communityJid: string): PrivateProbeCommunityLinkedGroup[] {
    const subGroupsNode = findChild(node, 'sub_groups');
    const explicitGroups = children(subGroupsNode, 'group')
      .flatMap((groupNode) => linkedGroupFromRecord(recordAttr(groupNode, 'attrs'), communityJid));
    const alternateGroups = taggedDescendants(node, new Set([
      'announcement_group',
      'announcement_group_metadata',
      'announce_group',
      'default_sub_group',
      'default_subgroup',
      'default_subgroup_metadata',
      'linked_group',
      'sub_group',
      'subgroup'
    ])).flatMap((groupNode) => {
      const attrs = recordAttr(groupNode, 'attrs');
      const tag = isRecord(groupNode) && typeof groupNode.tag === 'string' ? groupNode.tag : '';
      return linkedGroupFromRecord(attrs, communityJid, {
        ...(tag.includes('default') ? { isDefaultSubgroup: true } : {}),
        ...(tag.includes('announce') || tag.includes('announcement') || tag.includes('default') ? { isCommunityAnnounce: true } : {})
      });
    });
    return uniqueLinkedGroups([...explicitGroups, ...alternateGroups]);
  }

  async function listUnjoinedCommunitySubgroups(
    requireModule: (moduleName: string) => any,
    communityJid: string
  ): Promise<PrivateProbeCommunityLinkedGroup[]> {
    const widFactory = requireModule('WAWebWidFactory');
    const querySubGroups = requireModule('WAWebQuerySubGroupAction');
    const collections = requireModule('WAWebCollections');
    const collection = collections?.WAWebUnjoinedSubgroupMetadataCollection;
    if (typeof widFactory?.createWid !== 'function' || typeof querySubGroups?.queryAndUpdateSubgroupsMetadata !== 'function' || !collection) {
      return [];
    }

    const communityWid = widFactory.createWid(communityJid);
    await querySubGroups.queryAndUpdateSubgroupsMetadata(communityWid);
    const models = Array.isArray(collection._models) ? collection._models : [];
    return models.flatMap((model: any) => {
      const raw = typeof model?.serialize === 'function' ? model.serialize() : model;
      const parentGroupId = normalizeWid(raw?.parentGroupId ?? raw?.parentGroup ?? raw?.parent_group);
      if (parentGroupId !== communityJid) {
        return [];
      }
      const chatId = normalizeWid(raw?.id ?? raw?.jid ?? raw?.gid);
      if (!chatId || chatId === communityJid) {
        return [];
      }
      const displayName = firstStringAttr(raw ?? {}, ['subject', 'name', 'title']);
      const participantCount = firstNumberAttr(raw ?? {}, ['size', 'participant_count', 'participants_count', 'participantCount']);
      return [{
        chatId,
        ...(displayName ? { displayName } : {}),
        ...(Number.isFinite(participantCount) ? { participantCount } : {}),
        ...linkedGroupFlags(raw ?? {})
      }];
    });
  }

  function listJoinedCommunitySubgroups(
    requireModule: (moduleName: string) => any,
    communityJid: string
  ): PrivateProbeCommunityLinkedGroup[] {
    const collections = requireModule('WAWebCollections');
    const collection = collections?.GroupMetadata ?? collections?.WAWebGroupMetadataCollection;
    if (!collection) {
      return [];
    }

    return collectionModels(collection).flatMap((model) => {
      const raw = modelRecord(model);
      return linkedGroupFromRecord(raw, communityJid, {}, { requireParentMatch: true });
    });
  }

  function linkedGroupFromRecord(
    attrs: Record<string, any>,
    communityJid: string,
    defaults: Partial<Pick<PrivateProbeCommunityLinkedGroup, 'isCommunityAnnounce' | 'isDefaultSubgroup' | 'isGeneralSubgroup'>> = {},
    options: { requireParentMatch?: boolean } = {}
  ): PrivateProbeCommunityLinkedGroup[] {
    const chatId = normalizeWid(
      attrs.id ??
      attrs.jid ??
      attrs.gid ??
      attrs.wid ??
      attrs.chatId ??
      attrs.groupId ??
      attrs.groupJid ??
      attrs.group_jid ??
      attrs.groupWid ??
      attrs.group_wid
    );
    if (!chatId || chatId === communityJid) {
      return [];
    }
    const parentGroupId = normalizeWid(
      attrs.parentGroupId ??
      attrs.parentGroup ??
      attrs.parent_group ??
      attrs.parentGroupJid ??
      attrs.parent_group_jid ??
      attrs.parentGroupWid ??
      attrs.parent_group_wid ??
      attrs.communityJid ??
      attrs.communityWid
    );
    if (options.requireParentMatch && parentGroupId !== communityJid) {
      return [];
    }
    if (parentGroupId && parentGroupId !== communityJid) {
      return [];
    }
    const displayName = firstStringAttr(attrs, ['subject', 'name', 'title']);
    const participantCount = firstNumberAttr(attrs, ['size', 'participant_count', 'participants_count', 'participantCount']);
    const flags = linkedGroupFlags(attrs);
    return [{
      chatId,
      ...(displayName ? { displayName } : {}),
      ...(Number.isFinite(participantCount) ? { participantCount } : {}),
      ...defaults,
      ...flags
    }];
  }

  function collectionModels(collection: any): any[] {
    const candidates = [
      collection?._models,
      collection?.models,
      collection?._index,
      collection?._map
    ];
    for (const methodName of ['getModelsArray', 'toArray']) {
      try {
        if (typeof collection?.[methodName] === 'function') {
          candidates.push(collection[methodName]());
        }
      } catch {
        // Continue with the backing collections when a convenience accessor is unavailable.
      }
    }
    const models: any[] = [];
    const seen = new Set<any>();
    for (const candidate of candidates) {
      for (const model of modelsFromCandidate(candidate)) {
        if (model && !seen.has(model)) {
          seen.add(model);
          models.push(model);
        }
      }
    }
    return models;
  }

  function modelsFromCandidate(candidate: any): any[] {
    if (!candidate) {
      return [];
    }
    if (Array.isArray(candidate)) {
      return candidate;
    }
    if (typeof candidate.values === 'function') {
      try {
        return Array.from(candidate.values());
      } catch {
        return [];
      }
    }
    if (isRecord(candidate)) {
      return Object.values(candidate);
    }
    return [];
  }

  function modelRecord(model: any): Record<string, any> {
    const serialized = typeof model?.serialize === 'function' ? model.serialize() : model;
    const record: Record<string, any> = isRecord(serialized) ? { ...serialized } : {};
    if (!isRecord(model)) {
      return record;
    }
    for (const key of [
      'id',
      'jid',
      'gid',
      'wid',
      'chatId',
      'groupId',
      'groupJid',
      'groupWid',
      'parentGroup',
      'parentGroupId',
      'parentGroupJid',
      'parentGroupWid',
      'communityJid',
      'communityWid',
      'subject',
      'name',
      'title',
      'participantCount',
      'size'
    ]) {
      if (record[key] === undefined && model[key] !== undefined) {
        record[key] = model[key];
      }
    }
    return record;
  }

  function linkedGroupFlags(record: Record<string, any>): Pick<PrivateProbeCommunityLinkedGroup, 'isCommunityAnnounce' | 'isDefaultSubgroup' | 'isGeneralSubgroup'> {
    const isDefaultSubgroup = firstBooleanAttr(record, [
      'defaultSubgroup',
      'default_subgroup',
      'defaultSubGroup',
      'default_sub_group'
    ]);
    const isGeneralSubgroup = firstBooleanAttr(record, [
      'generalSubgroup',
      'general_subgroup',
      'generalSubGroup',
      'general_sub_group'
    ]);
    const isCommunityAnnounce = firstBooleanAttr(record, [
      'isCommunityAnnounce',
      'is_community_announce',
      'announcement',
      'announce'
    ]) ?? isDefaultSubgroup;
    return {
      ...(isCommunityAnnounce !== undefined ? { isCommunityAnnounce } : {}),
      ...(isDefaultSubgroup !== undefined ? { isDefaultSubgroup } : {}),
      ...(isGeneralSubgroup !== undefined ? { isGeneralSubgroup } : {})
    };
  }

  function uniqueLinkedGroups(groups: PrivateProbeCommunityLinkedGroup[]): PrivateProbeCommunityLinkedGroup[] {
    const byChatId = new Map<string, PrivateProbeCommunityLinkedGroup>();
    for (const group of groups) {
      if (!group.chatId) {
        continue;
      }
      byChatId.set(group.chatId, { ...byChatId.get(group.chatId), ...group });
    }
    return [...byChatId.values()];
  }

  function normalizeCreatedCommunity(raw: any, fallbackTitle: string, fallbackDescription: string | undefined): PrivateProbeCreatedCommunity {
    const chatId = normalizeWid(
      raw?.wid ??
      raw?.communityWid ??
      raw?.communityJid ??
      raw?.jid ??
      raw?.id ??
      raw?.gid
    );
    const announcementGroupChatId = normalizeWid(
      raw?.announcementGroupWid ??
      raw?.announcementGroupJid ??
      raw?.defaultSubGroupWid ??
      raw?.defaultSubGroupJid ??
      raw?.default_sub_group
    );
    return {
      chatId,
      title: typeof raw?.title === 'string'
        ? raw.title
        : typeof raw?.subject === 'string'
          ? raw.subject
          : fallbackTitle,
      ...(typeof raw?.description === 'string'
        ? { description: raw.description }
        : fallbackDescription
          ? { description: fallbackDescription }
          : {}),
      ...(announcementGroupChatId ? { announcementGroupChatId } : {})
    };
  }

  function normalizeWid(value: any): string {
    if (typeof value === 'string') {
      return value.endsWith('@g.us') ? value : value.includes('@') ? value : `${value}@g.us`;
    }
    if (typeof value?._serialized === 'string') {
      return value._serialized;
    }
    if (typeof value?.user === 'string' && typeof value?.server === 'string') {
      return `${value.user}@${value.server}`;
    }
    if (typeof value?.id === 'string') {
      return value.id.endsWith('@g.us') ? value.id : `${value.id}@g.us`;
    }
    if (value && typeof value === 'object' && typeof value.toString === 'function') {
      const stringValue = value.toString();
      if (typeof stringValue === 'string' && stringValue && stringValue !== '[object Object]') {
        return normalizeWid(stringValue);
      }
    }
    return '';
  }

  function findChild(node: unknown, tag: string): unknown {
    if (!isRecord(node)) {
      return undefined;
    }
    if (node.tag === tag) {
      return node;
    }
    return children(node).find((child) => isRecord(child) && child.tag === tag);
  }

  function children(node: unknown, tag?: string): unknown[] {
    if (!isRecord(node) || !Array.isArray(node.content)) {
      return [];
    }
    return tag ? node.content.filter((child) => isRecord(child) && child.tag === tag) : node.content;
  }

  function taggedDescendants(node: unknown, tags: Set<string>): unknown[] {
    const result: unknown[] = [];
    const visit = (current: unknown) => {
      if (!isRecord(current)) {
        return;
      }
      if (typeof current.tag === 'string' && tags.has(current.tag)) {
        result.push(current);
      }
      for (const child of children(current)) {
        visit(child);
      }
    };
    visit(node);
    return result;
  }

  function recordAttr(node: unknown, key: string): Record<string, any> {
    const value = isRecord(node) ? node[key] : undefined;
    return isRecord(value) ? value : {};
  }

  function firstStringAttr(record: Record<string, any>, keys: string[]): string {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) {
        return value.trim();
      }
    }
    return '';
  }

  function firstNumberAttr(record: Record<string, any>, keys: string[]): number {
    for (const key of keys) {
      const value = Number(record[key]);
      if (Number.isFinite(value)) {
        return value;
      }
    }
    return Number.NaN;
  }

  function firstBooleanAttr(record: Record<string, any>, keys: string[]): boolean | undefined {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === 'boolean') {
        return value;
      }
      if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (['true', '1', 'yes'].includes(normalized)) {
          return true;
        }
        if (['false', '0', 'no'].includes(normalized)) {
          return false;
        }
      }
      if (typeof value === 'number' && Number.isFinite(value)) {
        return value !== 0;
      }
    }
    return undefined;
  }

  function groupJidFromAttr(value: unknown): string | undefined {
    if (typeof value !== 'string' || value.length === 0) {
      return undefined;
    }
    return value.endsWith('@g.us') ? value : value + '@g.us';
  }

  function historyMessageCount(value: unknown): 25 | 50 | 100 {
    const numeric = typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() ? Number(value) : NaN;
    if (numeric === 25 || numeric === 50 || numeric === 100) {
      return numeric;
    }
    throw new Error('selectedMessageCount must be 25, 50, or 100.');
  }

  function stringArray(value: unknown): string[] {
    if (!Array.isArray(value)) {
      return [];
    }
    const seen = new Set<string>();
    const result: string[] = [];
    for (const entry of value) {
      const stringValue = String(entry ?? '').trim();
      if (stringValue && !seen.has(stringValue)) {
        seen.add(stringValue);
        result.push(stringValue);
      }
    }
    return result;
  }

  function isPrivateUserWidString(value: string): boolean {
    return value.endsWith('@c.us') || value.endsWith('@lid');
  }

  function assertSendResultOk(sendResult: unknown): void {
    if (!isRecord(sendResult)) {
      return;
    }
    const result = sendResult.messageSendResult;
    if (result === undefined || result === null || String(result) === 'OK') {
      return;
    }
    const ackErrorCode = sendResult.ackErrorCode;
    const ackDetail = ackErrorCode !== undefined && ackErrorCode !== null
      ? ` (ackErrorCode ${String(ackErrorCode)})`
      : '';
    throw new Error(`WhatsApp send result ${String(result)}${ackDetail}.`);
  }

  function isRecord(value: unknown): value is Record<string, any> {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
  }

  function requireChatCollection(): PrivateProbeDetection {
    const collections = requireOptional('WAWebCollections');
    return collections?.Chat?.getModelsArray
      ? { status: 'available' }
      : { status: 'unsupported', detail: 'Missing module: WAWebCollections.Chat.' };
  }

  function chatModelsArray(): any[] {
    const collections = getRequire()?.('WAWebCollections');
    const chats = collections?.Chat?.getModelsArray?.();
    return Array.isArray(chats) ? chats : [];
  }

  function findLoadedChat(chatId: string): any | undefined {
    return chatModelsArray().find((chat) => chatIdFromChat(chat) === chatId);
  }

  function chatIdFromChat(chat: any): string {
    const serialized = safeSerializeChat(chat);
    return widSerialized(chat?.id) ||
      widSerialized(serialized?.id) ||
      '';
  }

  function safeSerializeChat(chat: any): any | undefined {
    try {
      return chat?.serialize?.();
    } catch {
      return undefined;
    }
  }

  function widSerialized(value: unknown): string {
    if (typeof value === 'string') {
      return value.trim();
    }
    if (!isRecord(value)) {
      return '';
    }
    return typeof value._serialized === 'string'
      ? value._serialized.trim()
      : typeof value.id === 'string' && typeof value.server === 'string'
        ? `${value.id}@${value.server}`
        : '';
  }

  function cleanText(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  }

  function numberValue(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
  }

  function positiveInteger(value: unknown): number | undefined {
    const numeric = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
    return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : undefined;
  }

  function messageTimestamp(message: any): number {
    return numberValue(message?.t ?? message?.timestamp) ?? 0;
  }
}
