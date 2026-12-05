import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  BAILEYS_FEATURE_TRANSPORT_METHOD_NAME_SET,
  TRANSPORT_METHOD_NAME_SET,
  WEB_FEATURE_TRANSPORT_METHOD_NAME_SET,
  WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAME_SET,
  type TransportMethodName
} from './capabilities';
import { BUILTIN_TRANSPORT_PROVIDERS, transportProviderLabel } from './providerRegistry';

export type ProviderMethodCoverage = 'WIRED' | 'PARTIAL' | 'MISSING' | 'NOT_APPLICABLE' | 'BLOCKED';
export type ProviderMethodRisk = 'read-only' | 'mutation' | 'dangerous-mutation' | 'internal';

export interface ProviderUpstreamMethod {
  providerId: string;
  providerLabel: string;
  upstreamMethod: string;
  signature: string;
  sourceRef: string;
  category: string;
  risk: ProviderMethodRisk;
  platformMethods: string[];
  coverageStatus: ProviderMethodCoverage;
  coverageReason: string;
}

export interface ProviderMethodCatalog {
  generatedAt: string;
  providers: ProviderMethodProviderCatalog[];
  totals: {
    upstreamMethods: number;
    wired: number;
    partial: number;
    missing: number;
    notApplicable: number;
    blocked: number;
  };
}

export interface ProviderMethodProviderCatalog {
  providerId: string;
  providerLabel: string;
  upstreamMethodCount: number;
  wiredCount: number;
  partialCount: number;
  missingCount: number;
  notApplicableCount: number;
  blockedCount: number;
  methods: ProviderUpstreamMethod[];
}

type MethodMatcher = Record<string, readonly string[]>;

const PROVIDER_CAPABILITIES: Record<string, ReadonlySet<TransportMethodName>> = {
  whatsmeow: WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAME_SET,
  baileys: BAILEYS_FEATURE_TRANSPORT_METHOD_NAME_SET,
  web: WEB_FEATURE_TRANSPORT_METHOD_NAME_SET
};

const WHATSMEOW_PLATFORM_METHODS: MethodMatcher = {
  PairPhone: ['requestPairingCode'],
  Logout: ['unpair'],
  SendMessage: ['sendText', 'sendPoll', 'sendMedia', 'sendStickerPack', 'sendDocument'],
  BuildPollCreation: ['sendPoll'],
  DecryptPollVote: ['getPollVotes'],
  Download: ['downloadMedia'],
  DownloadAny: ['downloadMedia'],
  DownloadMediaWithPath: ['downloadMedia'],
  DownloadMediaWithOnlyPath: ['downloadMedia'],
  RevokeMessage: ['deleteMessage'],
  GetGroupInfo: [
    'getGroupMetadataSnapshot',
    'getGroupParticipants',
    'getGroupCapabilities',
    'reconcileGroupSettings'
  ],
  GetJoinedGroups: ['getKnownGroups'],
  GetSubGroups: ['getCommunityLinkedGroups'],
  GetLinkedGroupsParticipants: ['getCommunityLinkedGroups'],
  IsOnWhatsApp: ['isKnownContact', 'getKnownContacts'],
  GetUserInfo: ['getKnownContacts', 'getContactAliases', 'getUserProfileNames'],
  GetProfilePictureInfo: ['downloadProfilePicture'],
  CreateGroup: ['createGroup'],
  UpdateGroupParticipants: [
    'addParticipant',
    'claimRequiredGroupCreatorAdd',
    'addRequiredGroupCreatorOnce',
    'removeParticipant',
    'promoteParticipant',
    'demoteParticipant'
  ],
  GetGroupRequestParticipants: ['getGroupMembershipRequests'],
  JoinGroupWithLink: ['joinGroupByInvite'],
  UpdateGroupRequestParticipants: ['approveMembershipRequest', 'rejectMembershipRequest'],
  SetGroupAnnounce: ['setGroupMessagesAdminsOnly', 'reconcileGroupSettings'],
  SetGroupLocked: ['setGroupInfoAdminsOnly', 'reconcileGroupSettings'],
  SetGroupMemberAddMode: ['setGroupAddMembersAdminsOnly', 'reconcileGroupSettings'],
  SetGroupMemberLinkMode: ['setGroupInviteLinkAdminsOnly', 'reconcileGroupSettings'],
  SetGroupJoinApprovalMode: ['setGroupMembershipApprovalMode', 'reconcileGroupSettings'],
  SetDisappearingTimer: ['setGroupDisappearingMessages', 'reconcileGroupSettings'],
  SetGroupName: ['setGroupSubject'],
  SetGroupDescription: [],
  SetGroupTopicWithKnownPreviousID: ['createCommunity', 'setGroupDescription', 'reconcileGroupSettings'],
  SetGroupPhoto: ['setGroupPicture', 'deleteGroupPicture'],
  GetGroupInviteLink: ['getGroupInviteCode', 'revokeGroupInvite'],
  LeaveGroup: ['leaveGroup'],
  TryFetchPrivacySettings: ['operateNativeAccount'],
  SetPrivacySetting: ['operateNativeAccount'],
  GetContactQRLink: ['operateNativeAccount'],
  ResolveContactQRLink: ['operateNativeAccount'],
  SetDefaultDisappearingTimer: ['operateNativeAccount'],
  SetStatusMessage: ['operateNativeAccount'],
  MarkRead: ['markMessageRead'],
  SendPresence: [],
  SubscribePresence: [],
  SendChatPresence: []
};

const BAILEYS_PLATFORM_METHODS: MethodMatcher = {
  query: [
    'rearmNeverAttemptedCommunitySubgroupLink',
    'clearCommunityPendingInviteV4Participants',
    'linkCommunityGroup',
    'unlinkCommunityGroup'
  ],
  generateMessageTag: [
    'rearmNeverAttemptedCommunitySubgroupLink',
    'clearCommunityPendingInviteV4Participants',
    'linkCommunityGroup',
    'unlinkCommunityGroup'
  ],
  requestPairingCode: ['requestPairingCode'],
  logout: ['unpair'],
  sendMessage: ['sendText', 'sendPoll', 'sendMedia', 'sendDocument', 'sendScheduledEvent'],
  updateMediaMessage: ['downloadMedia'],
  readMessages: [],
  profilePictureUrl: ['downloadProfilePicture'],
  groupCreate: ['createGroup', 'createCommunitySubgroupCandidate'],
  groupLeave: ['leaveGroup'],
  groupMetadata: [
    'createCommunitySubgroupCandidate',
    'getGroupMetadataSnapshot',
    'getGroupParticipants',
    'getGroupCapabilities',
    'probeCommunitySubgroupLink',
    'rearmNeverAttemptedCommunitySubgroupLink',
    'clearCommunityPendingInviteV4Participants',
    'linkCommunityGroup',
    'unlinkCommunityGroup'
  ],
  groupFetchAllParticipating: ['getKnownGroups'],
  groupParticipantsUpdate: ['addParticipant', 'removeParticipant', 'promoteParticipant', 'demoteParticipant'],
  groupRequestParticipantsUpdate: ['approveMembershipRequest', 'rejectMembershipRequest'],
  groupSettingUpdate: ['setGroupMessagesAdminsOnly', 'setGroupInfoAdminsOnly'],
  groupMemberAddMode: ['setGroupAddMembersAdminsOnly'],
  groupJoinApprovalMode: ['setGroupMembershipApprovalMode'],
  groupToggleEphemeral: ['setGroupDisappearingMessages'],
  groupUpdateSubject: ['setGroupSubject'],
  groupUpdateDescription: ['setGroupDescription'],
  updateProfilePicture: ['setGroupPicture'],
  removeProfilePicture: ['deleteGroupPicture'],
  groupInviteCode: ['getGroupInviteCode'],
  groupRevokeInvite: ['revokeGroupInvite'],
  // The rc13 helpers discard nested per-group errors from the result IQ. The
  // platform owns these operations through raw query + strict response parsing.
  communityLinkGroup: [],
  communityFetchLinkedGroups: ['getCommunityLinkedGroups'],
  communityUnlinkGroup: [],
  updateProfileName: ['setAccountDisplayName'],
  onWhatsApp: ['isKnownContact', 'getKnownContacts'],
  addOrEditContact: ['saveContactToAddressBook'],
  removeContact: [],
  createCallLink: ['sendScheduledEvent'],
  newsletterCreate: [],
  newsletterFetchMessages: []
};

const WEB_PLATFORM_METHODS: MethodMatcher = {
  'Contact.block':['operateContact'], 'Contact.unblock':['operateContact'], 'Contact.getAbout':['operateContact'], 'Contact.getCommonGroups':['operateContact'],
  'Chat.archive':['operateChat'], 'Chat.unarchive':['operateChat'], 'Chat.pin':['operateChat'], 'Chat.unpin':['operateChat'], 'Chat.mute':['operateChat'], 'Chat.unmute':['operateChat'],
  'Chat.clearMessages':['operateChat'], 'Chat.delete':['deleteChat'], 'Chat.sendSeen':['operateChat'], 'Chat.markUnread':['operateChat'], 'Chat.changeLabels':['operateChat'], 'Chat.getPinnedMessages':['operateChat'],
  'Message.react':['operateChat'], 'Message.forward':['operateChat'], 'Message.star':['operateChat'], 'Message.unstar':['operateChat'], 'Message.getInfo':['operateChat'], 'Message.getReactions':['operateChat'], 'Message.vote':['operateChat'],
  requestPairingCode: ['requestPairingCode'],
  logout: ['unpair'],
  sendMessage: ['sendText', 'sendPoll', 'sendMedia', 'sendDocument', 'sendScheduledEvent'],
  getPollVotes: ['getPollVotes'],
  syncHistory: ['syncChatHistory'],
  getChatById: ['getChatMessages', 'getGroupMetadataSnapshot', 'getGroupParticipants', 'getGroupCapabilities'],
  getChats: ['getKnownChats', 'getKnownGroups'],
  getContacts: ['getKnownContacts'],
  getProfilePicUrl: ['downloadProfilePicture'],
  isRegisteredUser: ['isKnownContact'],
  createGroup: ['createGroup'],
  setDisplayName: ['setAccountDisplayName'],
  setProfilePicture: ['setGroupPicture'],
  deleteProfilePicture: ['deleteGroupPicture'],
  getGroupMembershipRequests: [],
  approveGroupMembershipRequests: ['approveMembershipRequest'],
  rejectGroupMembershipRequests: ['rejectMembershipRequest'],
  pinChat: ['operateChat'],
  unpinChat: ['operateChat'],
  archiveChat: ['operateChat'],
  unarchiveChat: ['operateChat'],
  sendResponseToScheduledEvent: ['sendScheduledEvent']
};

const PROVIDER_METHOD_MAP: Record<string, MethodMatcher> = {
  whatsmeow: WHATSMEOW_PLATFORM_METHODS,
  baileys: BAILEYS_PLATFORM_METHODS,
  web: WEB_PLATFORM_METHODS
};

const NOT_APPLICABLE_METHODS: Record<string, ReadonlySet<string>> = {
  whatsmeow: new Set([
    'AddEventHandler',
    'AddEventHandlerWithSuccessStatus',
    'Connect',
    'ConnectContext',
    'Disconnect',
    'DangerousInternals',
    'GenerateMessageID',
    'IsConnected',
    'IsLoggedIn',
    'ParseWebMessage',
    'RemoveEventHandler',
    'RemoveEventHandlers',
    'ResetConnection',
    'SetMaxParallelRetryReceiptHandling',
    'SetMediaHTTPClient',
    'SetPreLoginHTTPClient',
    'SetProxy',
    'SetProxyAddress',
    'SetSOCKSProxy',
    'SetWebsocketHTTPClient',
    'StoreLIDPNMapping',
    'WaitForConnection'
  ]),
  baileys: new Set([
    'assertSessions',
    'createParticipantNodes',
    'digestKeyBundle',
    'end',
    'onUnexpectedError',
    'refreshMediaConn',
    'registerSocketEndHandler',
    'relayMessage',
    'sendNode',
    'sendRawMessage',
    'sendUnifiedSession',
    'sendWAMBuffer',
    'updateServerTimeOffset',
    'uploadPreKeys',
    'uploadPreKeysToServerIfRequired',
    'upsertMessage',
    'waitForConnectionUpdate',
    'waitForSocketOpen'
  ]),
  web: new Set([
    'destroy',
    'initialize',
    'resetState',
    'getState',
    'getWWebVersion',
    'cancelPairingCode'
  ])
};

export function buildProviderMethodCatalog(repoRoot = process.cwd()): ProviderMethodCatalog {
  const providers = ['whatsmeow', 'baileys', 'web'].map((providerId) => {
    const methods = upstreamMethodsForProvider(repoRoot, providerId)
      .map((method) => decorateMethod(method))
      .sort((left, right) => left.upstreamMethod.localeCompare(right.upstreamMethod));
    return {
      providerId,
      providerLabel: transportProviderLabel(providerId),
      upstreamMethodCount: methods.length,
      wiredCount: countCoverage(methods, 'WIRED'),
      partialCount: countCoverage(methods, 'PARTIAL'),
      missingCount: countCoverage(methods, 'MISSING'),
      notApplicableCount: countCoverage(methods, 'NOT_APPLICABLE'),
      blockedCount: countCoverage(methods, 'BLOCKED'),
      methods
    };
  });
  const allMethods = providers.flatMap((provider) => provider.methods);
  return {
    generatedAt: new Date().toISOString(),
    providers,
    totals: {
      upstreamMethods: allMethods.length,
      wired: countCoverage(allMethods, 'WIRED'),
      partial: countCoverage(allMethods, 'PARTIAL'),
      missing: countCoverage(allMethods, 'MISSING'),
      notApplicable: countCoverage(allMethods, 'NOT_APPLICABLE'),
      blocked: countCoverage(allMethods, 'BLOCKED')
    }
  };
}

export function providerMethodCatalogEntry(
  repoRoot: string,
  providerId: string,
  upstreamMethod: string
): ProviderUpstreamMethod | undefined {
  return buildProviderMethodCatalog(repoRoot)
    .providers
    .find((provider) => provider.providerId === providerId)
    ?.methods
    .find((method) => method.upstreamMethod === upstreamMethod);
}

function upstreamMethodsForProvider(repoRoot: string, providerId: string): ProviderUpstreamMethod[] {
  if (providerId === 'whatsmeow') {
    return parseWhatsmeowClientMethods(repoRoot);
  }
  if (providerId === 'baileys') {
    return parseBaileysSocketMethods(repoRoot);
  }
  if (providerId === 'web') {
    return parseWhatsappWebJsClientMethods(repoRoot);
  }
  return [];
}

function decorateMethod(method: ProviderUpstreamMethod): ProviderUpstreamMethod {
  const mapped = [...new Set(PROVIDER_METHOD_MAP[method.providerId]?.[method.upstreamMethod] ?? [])]
    .filter((candidate) => candidate === '' || TRANSPORT_METHOD_NAME_SET.has(candidate as TransportMethodName));
  const capabilitySet = PROVIDER_CAPABILITIES[method.providerId] ?? new Set<TransportMethodName>();
  if (NOT_APPLICABLE_METHODS[method.providerId]?.has(method.upstreamMethod)) {
    return {
      ...method,
      platformMethods: mapped,
      coverageStatus: 'NOT_APPLICABLE',
      coverageReason: 'SDK lifecycle or internal helper; not intended as an operator-exposed transport capability.'
    };
  }
  if (!mapped.length) {
    return {
      ...method,
      platformMethods: [],
      coverageStatus: 'MISSING',
      coverageReason: 'No platform transport capability currently maps to this upstream method.'
    };
  }
  const wired = mapped.filter((candidate) => capabilitySet.has(candidate as TransportMethodName));
  if (wired.length === mapped.length) {
    return {
      ...method,
      platformMethods: mapped,
      coverageStatus: 'WIRED',
      coverageReason: `Mapped to ${mapped.join(', ')}.`
    };
  }
  return {
    ...method,
    platformMethods: mapped,
    coverageStatus: wired.length > 0 ? 'PARTIAL' : 'MISSING',
    coverageReason: wired.length > 0
      ? `Mapped platform methods are only partly exposed by ${method.providerId}.`
      : `Mapped platform methods are not exposed by ${method.providerId}.`
  };
}

function parseWhatsappWebJsClientMethods(repoRoot: string): ProviderUpstreamMethod[] {
  const sourcePath = path.join(repoRoot, 'node_modules/whatsapp-web.js/index.d.ts');
  if (!existsSync(sourcePath)) {
    return [];
  }
  const lines = readFileSync(sourcePath, 'utf8').split(/\r?\n/);
  let owner = '';
  const methods: ProviderUpstreamMethod[] = [];
  for (let index=0;index<lines.length;index++) {
    const line=lines[index] ?? '';
    const header=line.match(/^    export (?:abstract )?(?:class|interface) (Client|Contact|Chat|GroupChat|Message)\b/);
    if(header){owner=header[1] ?? '';continue;}
    if(owner && /^    }/.test(line)){owner='';continue;}
    if(!owner)continue;
    const match=line.match(/^\s{8}([A-Za-z_][A-Za-z0-9_]*)(?:\(|:\s*\()/);
    if(!match?.[1] || match[1] === 'constructor' || match[1] === 'on')continue;
    methods.push(methodEntry('web',owner === 'Client' ? match[1] : `${owner}.${match[1]}`,line.trim(),sourcePath,index+1));
  }
  return uniqueMethods(methods);
}

function parseBaileysSocketMethods(repoRoot: string): ProviderUpstreamMethod[] {
  const socketDir = path.join(repoRoot, 'node_modules/@whiskeysockets/baileys/lib/Socket');
  if (!existsSync(socketDir)) {
    return [];
  }
  const files = [
    'socket.d.ts',
    'chats.d.ts',
    'groups.d.ts',
    'messages-send.d.ts',
    'messages-recv.d.ts',
    'newsletter.d.ts',
    'business.d.ts'
  ].map((file) => path.join(socketDir, file)).filter(existsSync);
  const methods: ProviderUpstreamMethod[] = [];
  for (const file of files) {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? '';
      const match = line.match(/^\s{4}([A-Za-z_][A-Za-z0-9_]*): \(/);
      if (!match?.[1]) {
        continue;
      }
      methods.push(methodEntry('baileys', match[1], line.trim(), file, index + 1));
    }
  }
  return uniqueMethods(methods);
}

function parseWhatsmeowClientMethods(repoRoot: string): ProviderUpstreamMethod[] {
  const sourceDir = path.join(repoRoot, 'src/platform/transport/whatsmeow/internal/third_party/whatsmeow');
  if (!existsSync(sourceDir)) {
    return [];
  }
  const methods: ProviderUpstreamMethod[] = [];
  for (const file of walkFiles(sourceDir, '.go')) {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? '';
      const match = line.match(/^func \(cli \*Client\) ([A-Z][A-Za-z0-9_]*)\(/);
      if (!match?.[1]) {
        continue;
      }
      methods.push(methodEntry('whatsmeow', match[1], line.trim(), file, index + 1));
    }
  }
  return uniqueMethods(methods);
}

function methodEntry(providerId: string, upstreamMethod: string, signature: string, sourcePath: string, line: number): ProviderUpstreamMethod {
  return {
    providerId,
    providerLabel: transportProviderLabel(providerId),
    upstreamMethod,
    signature,
    sourceRef: `${relativeSourcePath(sourcePath)}:${line}`,
    category: methodCategory(upstreamMethod),
    risk: methodRisk(upstreamMethod),
    platformMethods: [],
    coverageStatus: 'MISSING',
    coverageReason: ''
  };
}

function uniqueMethods(methods: ProviderUpstreamMethod[]): ProviderUpstreamMethod[] {
  const seen = new Set<string>();
  const result: ProviderUpstreamMethod[] = [];
  for (const method of methods) {
    const key = `${method.providerId}:${method.upstreamMethod}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(method);
  }
  return result;
}

function walkFiles(root: string, suffix: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(root)) {
    const filePath = path.join(root, entry);
    const stat = statSync(filePath);
    if (stat.isDirectory()) {
      files.push(...walkFiles(filePath, suffix));
      continue;
    }
    if (entry.endsWith(suffix)) {
      files.push(filePath);
    }
  }
  return files;
}

function relativeSourcePath(sourcePath: string): string {
  const cwd = process.cwd();
  const relative = path.relative(cwd, sourcePath);
  return relative && !relative.startsWith('..') ? relative : sourcePath;
}

function countCoverage(methods: readonly ProviderUpstreamMethod[], coverage: ProviderMethodCoverage): number {
  return methods.filter((method) => method.coverageStatus === coverage).length;
}

function methodCategory(name: string): string {
  const normalized = name.toLowerCase();
  if (/group|community/.test(normalized)) return 'groups';
  if (/newsletter|channel/.test(normalized)) return 'channels';
  if (/message|poll|media|reaction|receipt|history/.test(normalized)) return 'messages';
  if (/contact|user|profile|business|number|privacy|block/.test(normalized)) return 'identity';
  if (/presence|call/.test(normalized)) return 'presence';
  if (/pair|qr|auth|login|logout|connect|session/.test(normalized)) return 'auth';
  return 'general';
}

function methodRisk(name: string): ProviderMethodRisk {
  const normalized = name.toLowerCase();
  if (/dangerous|internal|raw|query|node|proxy|socket|httpclient|prekey/.test(normalized)) {
    return 'internal';
  }
  if (/delete|remove|revoke|logout|leave|block|transfer|demote|unfollow|unsubscribe|reject/.test(normalized)) {
    return 'dangerous-mutation';
  }
  if (/create|set|update|send|add|approve|join|follow|subscribe|pin|unpin|mute|archive|mark|edit|accept/.test(normalized)) {
    return 'mutation';
  }
  return 'read-only';
}

export function providerCatalogMetadata(): Array<{ id: string; label: string; capabilities: string[] }> {
  return BUILTIN_TRANSPORT_PROVIDERS
    .map((provider) => ({
      id: provider.id,
      label: provider.label,
      capabilities: [...provider.capabilities]
    }));
}
