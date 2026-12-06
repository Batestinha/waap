import type {
  BotLifecycleOperationState,
  OperatorConsoleActionDescriptor,
  OperatorConsoleControlFilter,
  OperatorConsoleManifest,
  OperatorConsoleNavIcon,
  OperatorConsoleNavSection,
  OperatorConsoleNotification,
  OperatorConsoleNotificationDomain,
  OperatorConsoleNotificationListResponse,
  OperatorConsoleNotificationSeverity,
  OperatorConsoleNotificationStatus,
  OperatorConsoleNotificationSummary,
  NotificationPreferencesResponse,
  OperatorConsoleOverviewAction,
  OperatorConsoleOverviewActionIcon,
  OperatorConsoleOverviewAuditEvent,
  OperatorConsoleOverviewIncident,
  OperatorConsoleOverviewPlugin,
  PluginRuntimeActivationSnapshot,
  OperatorConsoleOverviewRuntime,
  OperatorConsoleOverviewSeverity,
  OperatorConsoleOverviewState,
  OperatorConsolePageDescriptor,
  OperatorConsolePageRenderer,
  OperatorConsoleRuntimeContextMode
} from '../../types';
import type {
  ActionDescriptor,
  CatalogResponse,
  ControlDescriptor,
  ControlSchemaMetadata,
  ControlUiHint,
  ControlValueOption,
  ControlValueResponse
} from '../../controlCatalog/types';

export type {
  ActionDescriptor,
  CatalogResponse,
  ControlDescriptor,
  ControlSchemaMetadata,
  ControlUiHint,
  ControlValueOption,
  ControlValueResponse,
  BotLifecycleOperationState,
  OperatorConsoleActionDescriptor,
  OperatorConsoleControlFilter,
  OperatorConsoleManifest,
  OperatorConsoleNavIcon,
  OperatorConsoleNavSection,
  OperatorConsoleNotification,
  OperatorConsoleNotificationDomain,
  OperatorConsoleNotificationListResponse,
  OperatorConsoleNotificationSeverity,
  OperatorConsoleNotificationStatus,
  OperatorConsoleNotificationSummary,
  NotificationPreferencesResponse,
  OperatorConsoleOverviewAction,
  OperatorConsoleOverviewActionIcon,
  OperatorConsoleOverviewAuditEvent,
  OperatorConsoleOverviewIncident,
  OperatorConsoleOverviewPlugin,
  PluginRuntimeActivationSnapshot,
  OperatorConsoleOverviewRuntime,
  OperatorConsoleOverviewSeverity,
  OperatorConsoleOverviewState,
  OperatorConsolePageDescriptor,
  OperatorConsolePageRenderer,
  OperatorConsoleRuntimeContextMode
};

export type JsonObject = Record<string, unknown>;

export interface PluginStoreRuntimeActivationConsumer {
  consumerKey: string;
  consumerKind: 'ACCOUNT_RUNTIME' | 'STANDALONE_WORKER';
  label: string;
  runtimeBindingId: string | null;
  whatsAppAccountId: string | null;
  state: 'LOADING' | 'ACTIVE' | 'DRAINING' | 'FAILED' | 'STOPPED';
  loadedRevision: number | null;
  targetRevision: number;
  lastError: string | null;
  /** False when the process stopped or its heartbeat is stale (for example a stopped test bot). */
  running: boolean;
  heartbeatAt: string;
  pending: boolean;
}

export interface PluginStoreRuntimeActivationSummary {
  desiredRevision: number | null;
  reason: string | null;
  requestedAt: string | null;
  activateAfter: string | null;
  pending: boolean;
  failed: boolean;
  consumers: PluginStoreRuntimeActivationConsumer[];
}

export type PluginStoreResponse = JsonObject & {
  plugins: unknown[];
  runtimeActivation?: PluginStoreRuntimeActivationSummary;
};

export interface OperatorConsoleSession {
  schemaVersion: 1;
  applicationKey: 'operator-console';
  origin: string;
  /** Sign-in provider that authenticated this browser. */
  provider: 'local' | 'oidc' | 'topomare-session';
  /** Stable principal id within the provider. */
  operatorId: string;
  displayName: string;
  /** Topomare provider only. */
  topomareUserId?: string;
  authorizationKind: 'owner' | 'machine-e2e';
  accountStatus: 'ACTIVE';
  permissions: {
    launch: true;
    full: boolean;
  };
}

/** GET /api/v1/auth/provider: what the sign-in page should offer (no session needed). */
export interface OperatorConsoleAuthDescriptor {
  provider: 'local' | 'oidc' | 'topomare-session';
  productLabel: string;
  hub: boolean;
  setupRequired?: boolean;
}

export interface LauncherState {
  selectedEnvFile: string;
  selectedRuntime?: AccountRuntimeState;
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
    composeInfraMode: 'local' | 'external';
    status: BotContainerStatus;
    autoRecoverEnabled: boolean;
    desiredRunning: boolean;
    recovery: AccountRuntimeState['recovery'];
    settings: AccountRuntimeSettings;
    bot: AccountRuntimeState['bot'];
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
  capabilities?: string[] | undefined;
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
  crew?: { role: 'employer' | 'worker'; crewId: string; employerBindingId: string } | undefined;
}

export interface RuntimeContextState {
  bots: RuntimeContextBot[];
  counts: {
    total: number;
    running: number;
  };
}

export interface RuntimeContextSelection {
  state: RuntimeContextState | null;
  loading: boolean;
  selectedRuntimeBindingId: string;
  setSelectedRuntimeBindingId: (runtimeBindingId: string) => void;
  reload: () => Promise<void>;
  replaceState: (state: RuntimeContextState) => void;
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

export interface AccountRuntimeState {
  envFile: string;
  autoRecoverEnabled?: boolean;
  desiredRunning?: boolean;
  recovery?: {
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
  } | null;
  whatsAppSessionId: string;
  runtimeBindingId: string;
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
  whatsAppAccountId: string;
  runtimeBindingDisplayName?: string | null;
  appPort: number;
  appBaseUrl: string;
  logPath: string;
  whatsappSession: WhatsappSessionState;
  settings: AccountRuntimeSettings;
  bot: {
    running: boolean;
    managed: boolean;
    external: unknown;
    pid: number | null;
    task: string | null;
    startedAt: string | null;
    exit: unknown;
    lifecycle: BotLifecycleOperationState | null;
  };
  logs: string;
}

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

export interface WhatsappSessionState {
  authStrategy: 'local' | 'remote';
  whatsAppSessionId: string;
  runtimeBindingId: string;
  whatsAppAccountId: string;
  clientId: string;
  storageScope: 'session' | 'custom' | 'remote';
  localAuthPath: string | null;
  recommendedLocalAuthPath: string | null;
  relinkRequired: boolean;
  message: string | null;
}

export interface WhatsAppSessionLinkState {
  session: {
    whatsAppSessionId: string;
    displayName: string | null;
    wid: string | null;
    state: string;
    active: boolean;
    activeProviderId?: TransportProviderRuntimeId | null | undefined;
    providers?: WhatsAppSessionProviderLinkState[] | undefined;
    qrCode: {
      value?: string | undefined;
      providerId?: string | undefined;
      receivedAt?: string | undefined;
      matrix?: string[] | undefined;
    } | null;
    pairingCodePending?: boolean | undefined;
    pairingCode: {
      code?: string | undefined;
      providerId?: string | undefined;
      receivedAt?: string | undefined;
      expiresAt?: string | undefined;
    } | null;
    createdAt: string;
    lastQrAt: string | null;
    readyAt: string | null;
    disconnectedAt: string | null;
    lastError: string | null;
    logs: string;
  };
}

export interface WhatsAppSessionProviderLinkState {
  providerId: LinkableTransportProviderId;
  role: 'primary' | 'feature';
  status: 'linked' | 'saved_credentials' | 'on_demand' | 'unlinked' | 'linking' | 'unlinking' | 'mismatched' | 'error' | 'logged_out';
  linked: boolean;
  active: boolean;
  canLink: boolean;
  canRequestPairingCode: boolean;
  canUnlink: boolean;
  capabilities?: string[] | undefined;
  features?: string[] | undefined;
  effectiveFeatures?: string[] | undefined;
  coveredByHigherPriorityFeatures?: string[] | undefined;
  userWid?: string | undefined;
  authPath?: string | undefined;
  message?: string | undefined;
}

export type TransportRuntimeMode = 'hybrid';
export type TransportProviderRuntimeId = string;
export type LinkableTransportProviderId = string;
export type TransportProviderRole = 'primary' | 'fallback' | 'feature';
export type TransportProviderState = 'ready' | 'starting' | 'idle' | 'unavailable' | 'disconnected';

export interface TransportProviderStatus {
  providerId: TransportProviderRuntimeId;
  role: TransportProviderRole;
  ready: boolean;
  connected: boolean;
  state: TransportProviderState;
  capabilities?: string[];
  features?: string[];
  effectiveFeatures?: string[];
  coveredByHigherPriorityFeatures?: string[];
  userWid?: string;
  message?: string;
  ingestion?: { healthy: boolean; failureCount: number; lastFailureAt?: string };
}

export interface GroupControlGovernorStatus {
  accountId: string;
  closed: boolean;
  queued: {
    total: number;
    mutations: number;
    reads: number;
  };
  inFlight?: {
    method: string;
    priority: 'mutation' | 'read';
    startedAtMs: number;
  };
  waiting?: {
    method: string;
    priority: 'mutation' | 'read';
  };
  nextDispatchAtMs?: number;
  cooldown?: {
    untilMs: number;
    strikeCount: number;
    lastRateLimitAtMs: number;
  };
  cooldownPersistence: {
    state: 'healthy' | 'degraded';
    lastSuccessAtMs?: number;
    lastFailureAtMs?: number;
  };
  counters: {
    bypassed: number;
    queued: number;
    dispatched: number;
    completed: number;
    failed: number;
    providerRateLimits: number;
    localDeferrals: number;
    cooldownStoreFailures: number;
  };
}

export interface TransportStatusSnapshot {
  mode: TransportRuntimeMode;
  activeProviderId?: TransportProviderRuntimeId;
  fallbackActive: boolean;
  fallbackReason?: string;
  components: TransportProviderStatus[];
}

export interface WhatsappConnectionState {
  envFile: string;
  whatsAppSessionId: string;
  runtimeBindingId: string;
  whatsAppAccountId: string;
  appBaseUrl: string;
  whatsappSession: WhatsappSessionState;
  settings: AccountRuntimeSettings;
  bot: AccountRuntimeState['bot'];
  bridge: {
    healthReachable: boolean;
    internalAdminToken: 'configured' | 'missing';
    bridgeActionAvailability: 'available' | 'unavailable';
    lastBridgeError: { kind: string; message: string } | null;
    liveWhatsappActionsAvailable: boolean;
  };
  runtimeStatus: {
    ok: boolean;
    runtime: string;
    transport: TransportStatusSnapshot;
    whatsAppSessionId?: string;
    runtimeBindingId?: string;
    whatsAppAccountId?: string;
    whatsappEnabled: boolean;
    whatsappReady: boolean;
    state: string;
    pluginRuntime?: PluginRuntimeActivationSnapshot;
    botWid?: string;
    pairingCode?: { code: string; providerId?: string; receivedAt: string; expiresAt?: string };
    qrCode?: { value: string; providerId?: string; receivedAt: string; matrix: string[] };
    lastError?: string;
  } | null;
  runtimeStatusError: { kind: string; message: string } | null;
}

export interface ChatArchiveState {
  policy: unknown;
  chats: unknown[];
  historyCandidates?: unknown[];
  results: unknown[];
  database?: unknown;
}

export interface ChatArchiveMessagePage {
  items: unknown[];
  pageInfo: {
    pageSize: number;
    returnedCount: number;
    hasNextPage: boolean;
    nextCursor: string | null;
    asOf: string;
    hasPreviousPage?: boolean | undefined;
    previousCursor?: string | null | undefined;
    byteLimitReached?: boolean | undefined;
    total?: number | undefined;
  };
}

export type WhatsAppWebControlMode = 'view_only' | 'interactive' | 'locked';
export type WhatsAppWebSurface = 'page' | 'overlay';

export interface WhatsAppWebSettings {
  overlayEnabled: boolean;
  defaultMode: WhatsAppWebControlMode;
}

export interface WhatsAppWebStatus {
  mediaAvailable?: boolean;
  state: 'stopped' | 'starting' | 'running' | 'failed';
  running: boolean;
  starting: boolean;
  whatsAppSessionId: string | null;
  activeWhatsAppSessionId: string | null;
  viewerCount: number;
  controllerViewerId: string | null;
  interactiveSurface: WhatsAppWebSurface | null;
  lastFrameAt: string | null;
  lastError: string | null;
  url: string | null;
  title: string | null;
  profilePath: string | null;
  expectedAccountWid?: string | null;
  expectedAccountPhoneNumber?: string | null;
  observedWid?: string | null;
  identityStatus?: 'unknown' | 'matched' | 'mismatched';
  settings: WhatsAppWebSettings;
  compactLayout?: 'desktop' | 'loading' | 'active' | 'unavailable';
  chatOpen?: boolean;
  backAvailable?: boolean;
  navAvailable?: boolean;
  /** Where this native UI window is open: Primary (the primary device's screen) or Secondary (WhatsApp Web). */
  display?: NativeUiPlace;
  deviceState?: 'opening' | 'showing' | 'shown' | 'busy' | 'failed' | 'closed';
  deviceDetail?: string | null;
  deviceControl?: boolean;
  /** Why this window waits instead of opening; it opens when a window is free. */
  placementNotice?: string | null;
  /** Why the console moved this viewer from Primary to Secondary by itself (a device step took the device). */
  movedNotice?: string | null;
  /** Where the operator may open the account now, and which place the console recommends. */
  choices?: { primary: NativeUiChoice; secondary: NativeUiChoice };
  /** Why this operator may watch but not act: another operator acts on Primary. */
  controlLock?: string | null;
  /** Every open window, of every account. */
  windows?: { whatsAppSessionId: string; display: NativeUiPlace; viewerCount: number }[];
  files?: {
    chooser: { id: string; viewerId: string; multiple: boolean; accept: string } | null;
    downloads: { id: string; viewerId: string; name: string; bytes: number; ready: boolean }[];
    error: string | null;
  };
}

/** Where an account's native UI shows: `primary-device` is Primary, the device's own screen; `web` is Secondary, WhatsApp Web. */
export type NativeUiPlace = 'primary-device' | 'web';

/** One place an account's native UI can open. */
export interface NativeUiChoice {
  open: boolean;
  /** The operator may watch the account there now. */
  view: boolean;
  /** The operator may act on the account there now. */
  interact: boolean;
  recommended: boolean;
  /** Why the operator may not watch or act there. */
  notice: string | null;
}

export interface WhatsAppWebFrame {
  seq: number;
  dataUrl: string;
  width: number;
  height: number;
  receivedAt: string;
}
