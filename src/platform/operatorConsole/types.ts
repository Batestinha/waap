import type { AssistantScopeLearningMode } from '@prisma/client';
import type { NotificationCategory, NotificationPreferencesResponse } from './notificationPolicy';
export type { NotificationCategory, NotificationPreferencesResponse } from './notificationPolicy';
import type { semanticHumourState } from './assistantSemanticHumourState';
import type { ControlSchemaMetadata } from './controlCatalog/types';

export { personalityHistoryGroupLimit as PERSONALITY_HISTORY_GROUP_LIMIT } from '../nlAssistant/personalityConversation';

export interface PersonalitySeedExample {
  id: string;
  label: string;
  group: string;
  date: string;
  kind: 'term' | 'feedback' | 'reaction' | 'unverified';
  direction: 'supports' | 'discourages';
  feedback: string;
  reply?: string;
  alreadyCounted: boolean;
}
export interface PersonalityHistoryCursor { groupId: string; timestamp: string; id: string }
export interface PersonalityEvidenceEntry {
  provenance?: 'semantic';
  operatorTaught?: boolean;
  relatedExcerpt?: string;
  setupExcerpt?: string;
  sharedLaughter?: boolean;
  date: string;
  direction: 'supports' | 'discourages';
  kind: 'message' | 'sticker' | 'sticker_reply' | 'reaction' | 'record';
  group?: string;
  excerpt?: string;
}
export interface PersonalityEvidencePage {
  entries: PersonalityEvidenceEntry[];
  total: number;
  next: string | null;
}
export interface PersonalitySeedPreview {
  examples: PersonalitySeedExample[];
  scanned: number;
  next: PersonalityHistoryCursor[];
}
export interface ConsolePersonalityPractice {
  key: string;
  kind: 'style' | 'sticker' | 'reply' | 'term' | 'humour';
  detail?: string;
  label: string;
  established: boolean;
  people: number;
  days: number;
  score: number;
}
export interface ConsolePersonalityState {
  bot: { identityId: string | null; label: string };
  scope: { id: string; name: string };
  mode: AssistantScopeLearningMode | 'OFF';
  groups: Array<{ id: string; label: string; retired: boolean }>;
  historyGroupIds: string[];
  semanticHumour?: Awaited<ReturnType<typeof semanticHumourState>>;
  conversationLearning: { scanned: number; since?: string } | null;
  imports: Array<{ id: string; date: string; count: number }>;
  expected: { id: string; generation: number } | null;
  practices: ConsolePersonalityPractice[];
}

export interface OperatorConsoleConfig {
  machineReadRuntimeBindingId?: string | undefined;
  host: string;
  port: number;
  publicOrigin: string;
  /** Sign-in provider; see authProvider.ts. */
  authProvider?: 'local' | 'oidc' | 'topomare-session' | undefined;
  /** OIDC provider only. */
  oidc?: {
    issuer: string;
    clientId: string;
    clientSecret: string;
    scopes: string[];
    label: string;
    allowedSubjects: string[];
    allowedEmails: string[];
    allowedGroups: string[];
  } | undefined;
  /** Topomare provider only. */
  ownerTopomareUserId?: string | undefined;
  /** Topomare provider only. */
  sessionProjectionUrl?: string | undefined;
  sessionProjectionTimeoutMs: number;
  authBrokerTimeoutMs: number;
  remoteEnabled: boolean;
  requireAuth: boolean;
  allowedOrigins: string[];
  allowBroadBind: boolean;
  maxBodyBytes: number;
  repoRoot: string;
  runtimeRoot?: string | undefined;
  exampleEnvPath: string;
  logLimit: number;
  stopTimeoutMs: {
    graceful: number;
    terminate: number;
    kill: number;
  };
}

export type ComposeInfraMode = 'local' | 'external';

export interface AccountRuntimeSettings {
  enableWhatsappRuntime: boolean;
  startOnOperatorConsoleBoot: boolean;
  waPrimaryTransportProvider: string;
  waLinkMethod: 'pairing_code' | 'qr';
  waPairingPhoneNumber: string;
  waPairingCodeShowNotification: boolean;
  waPairingCodeIntervalMs: number;
  envExists: boolean;
}

export type WhatsappSessionStorageScope = 'session' | 'custom' | 'remote';

export interface WhatsappSessionState {
  authStrategy: 'local' | 'remote';
  whatsAppSessionId: string;
  runtimeBindingId: string;
  whatsAppAccountId: string;
  clientId: string;
  storageScope: WhatsappSessionStorageScope;
  localAuthPath: string | null;
  recommendedLocalAuthPath: string | null;
  relinkRequired: boolean;
  message: string | null;
}

export interface CreateAccountRuntimeInput {
  whatsAppSessionId: string;
  whatsAppSessionDisplayName?: string | undefined;
  runtimeBindingId?: string | undefined;
  runtimeBindingDisplayName?: string | undefined;
  whatsAppAccountId: string;
  whatsAppAccountDisplayName?: string | undefined;
  envFile?: string | undefined;
  appPort: number;
  appBaseUrl?: string | undefined;
  waLocalAuthPath?: string | undefined;
  settings: Omit<AccountRuntimeSettings, 'envExists'>;
}

export interface BotRuntimeState {
  running: boolean;
  managed: boolean;
  external: ExternalBotState | null;
  pid: number | null;
  task: string | null;
  startedAt: string | null;
  exit: ManagedExitState | null;
  lifecycle: BotLifecycleOperationState | null;
}

export type BotLifecycleAction = 'start' | 'stop' | 'restart';
export type BotLifecycleOperationStatus = 'pending' | 'succeeded' | 'failed' | 'blocked';

export interface BotLifecycleOperationState {
  action: BotLifecycleAction;
  status: BotLifecycleOperationStatus;
  phase: string;
  requestedAt: string;
  completedAt: string | null;
  message: string;
}

export interface ExternalBotState {
  source: 'health';
  pid: number | null;
  port: number;
  message: string;
}

export interface ManagedExitState {
  task: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  exitedAt: string;
  reason?: string | undefined;
}

export interface AccountRuntimeMetadata {
  envFile: string;
  envPath: string;
  composeInfraMode: ComposeInfraMode;
  whatsAppSessionId: string;
  runtimeBindingId: string;
  whatsAppAccountId: string;
  safeBindingId: string;
  safeAccountId: string;
  appPort: number;
  appBaseUrl: string;
  logPath: string;
  pidPath: string;
}

export interface AccountRuntimeState extends AccountRuntimeMetadata {
  autoRecoverEnabled?: boolean;
  desiredRunning?: boolean;
  recovery?: BotRecoveryState | null;
  whatsAppAccountDisplayName: string | null;
  whatsAppAccountWid: string | null;
  whatsAppAccountPhoneNumber: string | null;
  whatsAppAccountFormattedPhoneNumber: string | null;
  whatsAppSessionRole: string | null;
  whatsAppSessionDisplayName: string | null;
  whatsAppSessionWid: string | null;
  whatsAppSessionState: string | null;
  whatsAppSessionLastReadyAt: string | null;
  /** WhatsApp logged the linked device out (401/403/406); only linking the phone again reconnects it. */
  whatsAppSessionLoggedOut?: boolean | undefined;
  /** The runtime found its env file and RuntimeBindingConfig row disagree on these role keys. */
  bindingConfigDrift?: { keys: string[]; detectedAt: string } | null | undefined;
  runtimeBindingDisplayName: string | null;
  whatsappSession: WhatsappSessionState;
  settings: AccountRuntimeSettings;
  bot: BotRuntimeState;
  logs: string;
}

export interface BotRecoveryState {
  lastObservedAt?: string;
  lastReadyAt?: string;
  failureSince?: string;
  lastAttemptAt?: string;
  lastOutcome?: string;
  lastReason?: string;
  incidentAt?: string;
  incident?: string;
  health: boolean;
  ready: boolean;
}

export interface WhatsAppSessionSummary {
  whatsAppSessionId: string;
  whatsAppAccountId: string | null;
  whatsAppAccountDisplayName: string | null;
  whatsAppAccountWid: string | null;
  whatsAppAccountPhoneNumber: string | null;
  whatsAppAccountFormattedPhoneNumber: string | null;
  whatsAppSessionRole: string | null;
  whatsAppSessionDisplayName: string | null;
  whatsAppSessionWid: string | null;
  whatsAppSessionState: string | null;
  whatsAppSessionLastReadyAt: string | null;
  /** WhatsApp logged the linked device out (401/403/406); only linking the phone again reconnects it. */
  whatsAppSessionLoggedOut?: boolean | undefined;
}

export interface WhatsAppProviderLinkSummary {
  providerId: string;
  providerLabel: string;
  status: 'UNLINKED' | 'LINKING' | 'LINKED' | 'MISMATCHED' | 'ERROR';
  role: string | null;
  linkedWid: string | null;
  authStateRef: string | null;
  lastReadyAt: string | null;
  lastError: string | null;
}

export interface WhatsAppAccountSummary {
  whatsAppAccountId: string;
  profilePictureUrl?: string | null;
  displayName: string | null;
  phoneNumber: string | null;
  formattedPhoneNumber: string | null;
  wid: string | null;
  createdAt: string;
  updatedAt: string;
  appType?: string | undefined;
  phoneNumberVerifiedAt: string | null;
  lastReadyAt: string | null;
  providerLinks: WhatsAppProviderLinkSummary[];
  sessionIds: string[];
  runtimeBindingId: string | null;
  envFile: string | null;
  running: boolean;
}

export interface AccountRuntimeNamesInput {
  whatsAppSessionDisplayName?: string | null | undefined;
  runtimeBindingDisplayName?: string | null | undefined;
  whatsAppAccountDisplayName?: string | null | undefined;
}

export interface LauncherState {
  selectedEnvFile: string;
  selectedRuntime?: AccountRuntimeState | undefined;
  accounts: WhatsAppAccountSummary[];
  runtimes: AccountRuntimeState[];
  sessions: WhatsAppSessionSummary[];
  transportProviders: TransportProviderMetadata[];
  launcher: {
    host: string;
    port: number;
    publicOrigin: string;
    remoteEnabled: boolean;
    requireAuth: boolean;
    lifecycleActionsAvailable: boolean;
    logs: string;
  };
}

export type BotContainerStatus = 'running' | 'starting' | 'stopping' | 'stopped' | 'not-configured';

export interface ContainerRuntimeAccountState {
  whatsAppAccountId: string;
  label: string;
  displayName: string | null;
  phoneNumber: string | null;
  formattedPhoneNumber: string | null;
  wid: string | null;
  lastReadyAt: string | null;
  sessionIds: string[];
  runtime: {
    runtimeBindingId: string;
    runtimeBindingDisplayName: string | null;
    envFile: string;
    appPort: number;
    appBaseUrl: string;
    composeInfraMode: ComposeInfraMode;
    status: BotContainerStatus;
    settings: AccountRuntimeSettings;
    bot: BotRuntimeState;
  } | null;
}

export interface ContainerRuntimeState {
  runtime: 'docker-compose';
  lifecycleActionsAvailable: boolean;
  accounts: ContainerRuntimeAccountState[];
  counts: {
    total: number;
    configured: number;
    running: number;
  };
}

export interface TransportProviderMetadata {
  id: string;
  label: string;
  kind: 'socket' | 'web' | 'feature';
  primaryEligible: boolean;
  linkable: boolean;
  defaultOrder: number;
  capabilities: string[];
}

export interface ProviderMethodCatalogState {
  generatedAt: string;
  providers: ProviderMethodProviderCatalogState[];
  totals: {
    upstreamMethods: number;
    wired: number;
    partial: number;
    missing: number;
    notApplicable: number;
    blocked: number;
  };
  workItems: ProviderMethodWorkItemSummary[];
}

export interface ProviderMethodProviderCatalogState {
  providerId: string;
  providerLabel: string;
  upstreamMethodCount: number;
  wiredCount: number;
  partialCount: number;
  missingCount: number;
  notApplicableCount: number;
  blockedCount: number;
  methods: ProviderMethodCatalogEntryState[];
}

export interface ProviderMethodCatalogEntryState {
  providerId: string;
  providerLabel: string;
  upstreamMethod: string;
  signature: string;
  sourceRef: string;
  category: string;
  risk: string;
  platformMethods: string[];
  coverageStatus: 'WIRED' | 'PARTIAL' | 'MISSING' | 'NOT_APPLICABLE' | 'BLOCKED';
  coverageReason: string;
  workItem?: ProviderMethodWorkItemSummary | undefined;
}

export interface ProviderMethodWorkItemSummary {
  id: string;
  whatsAppAccountId: string | null;
  providerId: string;
  upstreamMethod: string;
  platformMethodName: string | null;
  coverageStatus: 'WIRED' | 'PARTIAL' | 'MISSING' | 'NOT_APPLICABLE' | 'BLOCKED';
  status: 'APPROVED' | 'IN_PROGRESS' | 'IMPLEMENTED' | 'BLOCKED' | 'DISMISSED';
  title: string;
  description: string | null;
  sourceRef: string | null;
  signature: string | null;
  category: string | null;
  risk: string | null;
  selectedAt: string;
  completedAt: string | null;
  updatedAt: string;
}

export interface ProviderMethodPolicyState {
  whatsAppAccountId: string;
  policies: ProviderMethodPolicyEntry[];
  ownership: ProviderMethodOwnershipEntry[];
}

export interface ProviderMethodOwnershipEntry {
  methodName: string;
  ownerProviderId: string;
}

export interface ProviderMethodPolicyEntry {
  providerId: string;
  methodName: string;
  enabled: boolean;
  preferenceOrder: number | null;
  fallbackOrder: number | null;
  config: unknown;
}

export interface RuntimeContextBot {
  runtimeBindingId: string;
  label: string;
  envFile: string;
  whatsAppSessionId: string;
  whatsAppSessionDisplayName: string | null;
  whatsAppSessionState: string | null;
  whatsAppAccountId: string;
  whatsAppAccountDisplayName: string | null;
  appPort: number;
  appBaseUrl: string;
  running: boolean;
  managed: boolean;
  task: string | null;
  /** The bot's place in a crew of worker bots (Settings → Bot crews), when it has one. */
  crew?: { role: 'employer' | 'worker'; crewId: string; employerBindingId: string } | undefined;
}

export interface RuntimeContextState {
  bots: RuntimeContextBot[];
  counts: {
    total: number;
    running: number;
  };
}

export interface RuntimeBridgeStatus {
  envFile: string;
  whatsAppSessionId: string;
  runtimeBindingId: string;
  whatsAppAccountId: string;
  appBaseUrl: string;
  healthReachable: boolean;
  internalAdminToken: 'configured' | 'missing';
  bridgeActionAvailability: 'available' | 'unavailable';
  lastBridgeError: { kind: string; message: string } | null;
  liveWhatsappActionsAvailable: boolean;
}

export interface RuntimePairingCodeStatus {
  code: string;
  providerId?: TransportProviderRuntimeId | undefined;
  receivedAt: string;
  expiresAt?: string | undefined;
}

export interface RuntimeQrCodeStatus {
  value: string;
  providerId?: TransportProviderRuntimeId | undefined;
  receivedAt: string;
  matrix: string[];
}

export type TransportRuntimeMode = 'hybrid';
export type TransportProviderRuntimeId = string;
export type TransportProviderRole = 'primary' | 'fallback' | 'feature';
export type TransportProviderState = 'ready' | 'starting' | 'idle' | 'unavailable' | 'disconnected';

export interface TransportProviderStatus {
  providerId: TransportProviderRuntimeId;
  role: TransportProviderRole;
  ready: boolean;
  connected: boolean;
  state: TransportProviderState;
  capabilities?: string[] | undefined;
  features?: string[] | undefined;
  effectiveFeatures?: string[] | undefined;
  coveredByHigherPriorityFeatures?: string[] | undefined;
  userWid?: string | undefined;
  accountFeatures?: Record<string, boolean> | undefined;
  message?: string | undefined;
  ingestion?: { healthy: boolean; failureCount: number; lastFailureAt?: string | undefined } | undefined;
}

export interface TransportStatusSnapshot {
  mode: TransportRuntimeMode;
  activeProviderId?: TransportProviderRuntimeId | undefined;
  fallbackActive: boolean;
  fallbackReason?: string | undefined;
  components: TransportProviderStatus[];
}

export interface PluginRuntimeActivationSnapshot {
  consumerKey: string;
  processInstanceId: string;
  state: 'LOADING' | 'ACTIVE' | 'DRAINING' | 'FAILED' | 'STOPPED';
  targetRevision: number;
  loadedRevision: number | null;
  desiredRevision: number;
  activationPending: boolean;
  requestedAt: string;
  activateAfter: string;
  reason: string;
  effectiveFingerprint: string | null;
  loadedPlugins: Array<{ pluginId: string; version: string }>;
  skippedPlugins: Array<{ pluginId: string; reason: string }>;
  lastError: string | null;
}

export interface BotRuntimeConnectionStatus {
  ok: boolean;
  runtime: 'hybrid';
  transport: TransportStatusSnapshot;
  whatsAppSessionId: string;
  runtimeBindingId: string;
  whatsAppAccountId: string;
  whatsappEnabled: boolean;
  whatsappReady: boolean;
  state: 'starting' | 'ready' | 'disconnected' | 'failed';
  pluginRuntime?: PluginRuntimeActivationSnapshot | undefined;
  botWid?: string | undefined;
  pairingCode?: RuntimePairingCodeStatus | undefined;
  qrCode?: RuntimeQrCodeStatus | undefined;
  lastReadyAt?: string | undefined;
  lastDisconnectedAt?: string | undefined;
  lastError?: string | undefined;
  appStateRecovery?: RuntimeAppStateRecoveryStatus[] | undefined;
}

/** A WhatsApp app state collection the bot asked the primary phone to repair. */
export interface RuntimeAppStateRecoveryStatus {
  collection: string;
  requestedAt: string;
  completedAt: string | null;
  error: string | null;
  pending: boolean;
}

export interface WhatsappConnectionState {
  envFile: string;
  whatsAppSessionId: string;
  runtimeBindingId: string;
  whatsAppAccountId: string;
  appBaseUrl: string;
  whatsappSession: WhatsappSessionState;
  settings: AccountRuntimeSettings;
  bot: BotRuntimeState;
  bridge: RuntimeBridgeStatus;
  runtimeStatus: BotRuntimeConnectionStatus | null;
  runtimeStatusError: { kind: string; message: string } | null;
}

export type OperatorConsoleDatabaseStatus =
  | {
      ok: true;
      connected: true;
      migrated: true;
    }
  | {
      ok: false;
      connected: boolean;
      migrated: boolean;
      reason: 'unreachable' | 'schema-missing' | 'unknown';
      message: string;
      missingTables?: string[] | undefined;
    };

export type OperatorConsoleOverviewSeverity = 'ok' | 'info' | 'warning' | 'critical';

export interface OperatorConsoleOverviewState {
  generatedAt: string;
  overallStatus: OperatorConsoleOverviewSeverity;
  summary: {
    totalAccounts: number;
    totalRuntimes: number;
    runningRuntimes: number;
    whatsappReadyRuntimes: number;
    actionRequired: number;
    installedPlugins: number;
    pluginUpdates: number;
    recentAuditEvents: number;
  };
  health: {
    operatorConsole: {
      ok: true;
      service: 'operator-console';
    };
    database: OperatorConsoleDatabaseStatus;
    runtimeBridge: {
      available: number;
      unavailable: number;
    };
  };
  runtimes: OperatorConsoleOverviewRuntime[];
  plugins: {
    installed: number;
    updatesAvailable: number;
    incompatible: number;
    skippedRuntimePlugins: number;
    registryIssues: number;
    dangerousInstalled: number;
    rows: OperatorConsoleOverviewPlugin[];
  };
  incidents: OperatorConsoleOverviewIncident[];
  recentActivity: OperatorConsoleOverviewAuditEvent[];
}

export interface OperatorConsoleOverviewRuntime {
  runtimeBindingId: string;
  envFile: string;
  label: string;
  whatsAppAccountId: string;
  whatsAppAccountLabel: string;
  whatsAppSessionId: string;
  whatsAppSessionLabel: string | null;
  appBaseUrl: string;
  running: boolean;
  managed: boolean;
  task: string | null;
  startedAt: string | null;
  lastReadyAt: string | null;
  sessionState: string | null;
  relinkRequired: boolean;
  bridgeReachable: boolean;
  bridgeActionsAvailable: boolean;
  lifecycleActionsAvailable: boolean;
  whatsappReady: boolean | null;
  whatsappEnabled: boolean;
  transportState: string | null;
  activeProviderId: string | null;
  lastError: string | null;
  hasQrCode: boolean;
  hasPairingCode: boolean;
  appStateRecovery: RuntimeAppStateRecoveryStatus[];
}

export interface OperatorConsoleOverviewPlugin {
  pluginId: string;
  name: string;
  installed: boolean;
  installedVersion: string | null;
  compatible: boolean;
  updateAvailable: boolean;
  enabledScopeCount: number;
  trust: string | null;
  dangerousActions: number;
}

export interface OperatorConsoleOverviewIncident {
  id: string;
  severity: Exclude<OperatorConsoleOverviewSeverity, 'ok'>;
  domain: 'database' | 'runtime' | 'whatsapp' | 'plugins' | 'security' | 'system';
  title: string;
  detail: string;
  primaryLabel?: string | undefined;
  referenceId?: string | undefined;
  actions: OperatorConsoleOverviewAction[];
}

export type OperatorConsoleOverviewAction =
  | {
      kind: 'navigate';
      label: string;
      path: string;
      icon: OperatorConsoleOverviewActionIcon;
    }
  | {
      kind: 'request';
      label: string;
      method: 'POST' | 'PATCH' | 'DELETE';
      path: string;
      icon: OperatorConsoleOverviewActionIcon;
      confirm?: boolean | undefined;
    };

export type OperatorConsoleOverviewActionIcon =
  | 'eye'
  | 'settings'
  | 'play'
  | 'stop'
  | 'restart'
  | 'refresh'
  | 'external';

export interface OperatorConsoleOverviewAuditEvent {
  id: string;
  createdAt: string;
  action: string;
  actorLabel: string;
  targetLabel: string | null;
  scopeLabel: string | null;
  groupLabel: string | null;
}

export type OperatorConsoleNotificationSeverity = Exclude<OperatorConsoleOverviewSeverity, 'ok'>;
export type OperatorConsoleNotificationDomain = OperatorConsoleOverviewIncident['domain'];
export type OperatorConsoleNotificationStatus = 'active' | 'unread' | 'read' | 'dismissed' | 'resolved' | 'all';

export interface OperatorConsoleNotification {
  category: NotificationCategory;
  occurrenceCount: number;
  lastOccurredAt: string;
  archivedAt: string | null;
  id: string;
  sourceKind: string;
  sourceId: string;
  severity: OperatorConsoleNotificationSeverity;
  domain: OperatorConsoleNotificationDomain;
  title: string;
  detail: string;
  primaryLabel: string | null;
  referenceId: string | null;
  actions: OperatorConsoleOverviewAction[];
  metadata: Record<string, unknown>;
  occurredAt: string;
  firstSeenAt: string;
  lastSeenAt: string;
  readAt: string | null;
  dismissedAt: string | null;
  resolvedAt: string | null;
}

export interface OperatorConsoleNotificationListResponse {
  generatedAt: string;
  notifications: OperatorConsoleNotification[];
  nextCursor: string | null;
  summary: OperatorConsoleNotificationSummary;
}

export interface OperatorConsoleNotificationSummary {
  actionable?: number | undefined;
  collection?: { lastSuccessAt: string | null; stale: boolean; message: string | null } | undefined;
  generatedAt: string;
  active: number;
  unread: number;
  dismissed: number;
  resolved: number;
  critical: number;
  warning: number;
  info: number;
}

export interface OperatorConsoleCommandSummary {
  operationId?: string | undefined;
  command: string;
  namespace: string;
  subcommand: string;
  pluginId?: string | undefined;
  plane: string;
  invocation: string;
  conversation: string;
  mutation: string;
  dangerous: boolean;
  permission?: string | undefined;
  requiredAccessPlane?: string | undefined;
  requiredBotCapabilities: string[];
  auditAction?: string | undefined;
  usage?: string | undefined;
  familyKey?: string | undefined;
  descriptionKey?: string | undefined;
  newcomerGuideEligible: boolean;
  operatorConsoleStatus: OperatorConsoleCommandSurfaceStatus;
  operatorConsoleActionIds: string[];
  inputSchema?: Record<string, unknown> | undefined;
}

export type OperatorConsoleCommandSurfaceStatus =
  | 'implemented'
  | 'runtime_bridge_required'
  | 'missing'
  | 'intentionally_excluded';

export interface OperatorConsoleManifest {
  generatedAt: string;
  product: {
    name: string;
    version: string;
  };
  frontend: OperatorConsoleFrontendStatus;
  remote: {
    enabled: boolean;
    mode: 'local' | 'private';
  };
  modules: OperatorConsoleModuleManifest[];
}

export interface OperatorConsoleFrontendStatus {
  buildId: string | null;
  stale: boolean;
}

export interface OperatorConsoleModuleManifest {
  id: string;
  title: string;
  description: string;
  navOrder: number;
  permissions: string[];
  pages: OperatorConsolePageDescriptor[];
  actions?: OperatorConsoleActionDescriptor[] | undefined;
}

export interface OperatorConsoleActionDescriptor {
  id: string;
  title: string;
  description: string;
  domain: string;
  apiPath: string;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  commands?: string[] | undefined;
  mutation: 'none' | 'cache' | 'durable';
  dangerous?: boolean | undefined;
  permission?: string | undefined;
  runtime: 'operator-console' | 'bot' | 'docker-compose';
  status: 'implemented' | 'runtime_bridge_required';
  inputSchema?: ControlSchemaMetadata | undefined;
  defaultInput?: Record<string, unknown> | undefined;
  requiresReauth?: boolean | undefined;
  confirmation?: {
    required: boolean;
    phrase?: string | undefined;
  } | undefined;
}

export interface OperatorConsolePageDescriptor {
  id: string;
  title: string;
  navLabel: string;
  description: string;
  path: string;
  routeAliases?: Array<{ path: string; search?: string }> | undefined;
  apiPath: string;
  renderer: OperatorConsolePageRenderer;
  rendererOptions?: Record<string, unknown> | undefined;
  controlFilter?: OperatorConsoleControlFilter | undefined;
  order: number;
  navGroup?: OperatorConsoleNavGroup | undefined;
  navSection?: OperatorConsoleNavSection | undefined;
  navParentId?: string | undefined;
  workspace?: OperatorConsoleNavGroup | undefined;
  navHidden?: boolean | undefined;
  accountNavigation?: {
    label: string;
    connectLabel: string;
    settingsLabel?: string;
    icon?: OperatorConsoleNavIcon;
    tabs?: Array<{ id: 'connection' | 'web'; label: string; icon: OperatorConsoleNavIcon }>;
  } | undefined;
  defaultPage?: boolean | undefined;
  refreshIntervalMs?: number | undefined;
  mutation?: 'none' | 'cache' | 'durable' | undefined;
  dangerous?: boolean | undefined;
  permission?: string | undefined;
  runtimeContext?: OperatorConsoleRuntimeContextMode | undefined;
}

export type OperatorConsoleRuntimeContextMode = 'hidden' | 'single-required' | 'internal-multi';

export interface OperatorConsoleControlFilter {
  domains?: string[] | undefined;
  sections?: string[] | undefined;
  ids?: string[] | undefined;
}

export interface OperatorConsoleNavGroup {
  id: string;
  label: string;
  order: number;
  icon?: OperatorConsoleNavIcon | undefined;
}

export interface OperatorConsoleNavSection {
  id: string;
  label: string;
  order: number;
  icon?: OperatorConsoleNavIcon | undefined;
}

export type OperatorConsoleNavIcon = 'home' | 'runtime' | 'whatsapp' | 'bot' | 'database' | 'plugins' | 'developer' | 'messages' | 'settings' | 'people' | 'extension' | 'activity' | 'qr-code' | 'sync-alt' | 'whatsapp-qr';

export type OperatorConsolePageRenderer =
  | 'overview'
  | 'notifications'
  | 'controls'
  | 'resource'
  | 'workbench'
  | 'pluginSettings'
  | 'aiRouting'
  | 'whatsAppAccountsProviders'
  | 'containerRuntime'
  | 'groups'
  | 'scopes'
  | 'crews'
  | 'pluginCatalog'
  | 'contacts'
  | 'conversations'
  | 'permissions'
  | 'language'
  | 'chatArchive'
  | 'whatsAppWeb'
  | 'activity'
  | 'statistics'
  | 'primaryDevice'
  | 'telephony';


export interface PluginUpdateResult {
  mode: 'manual' | 'automatic';
  finishedAt: string;
  error?: string | undefined;
  items: Array<{ pluginId: string; version: string; status: 'updated' | 'skipped' | 'failed'; reason?: string | undefined }>;
}

export interface PluginUpdatePolicy {
  enabled: boolean;
  running: boolean;
  exemptPluginIds: string[];
  lastRun: PluginUpdateResult | null;
}
