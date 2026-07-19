import type { EnrollmentStatus, ManagementMode, OutboxStatus, PluginTrustLevel } from '@prisma/client';
import type { ControlSchemaMetadata } from './controlCatalog/types';

export interface OperatorConsoleConfig {
  host: string;
  port: number;
  publicOrigin: string;
  remoteEnabled: boolean;
  requireAuth: boolean;
  adminToken?: string | undefined;
  adminTokenFile?: string | undefined;
  sessionSecret: string;
  allowedOrigins: string[];
  allowBroadBind: boolean;
  startOnBoot: boolean;
  maxBodyBytes: number;
  repoRoot: string;
  exampleEnvPath: string;
  logLimit: number;
  stopTimeoutMs: {
    graceful: number;
    terminate: number;
    kill: number;
  };
}

export type ComposeInfraMode = 'local' | 'external';

export interface BotProfileSettings {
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
  botProfileId: string;
  clientId: string;
  storageScope: WhatsappSessionStorageScope;
  localAuthPath: string | null;
  recommendedLocalAuthPath: string | null;
  relinkRequired: boolean;
  message: string | null;
}

export interface CreateBotProfileInput {
  whatsAppSessionId: string;
  whatsAppSessionDisplayName?: string | undefined;
  runtimeBindingId?: string | undefined;
  runtimeBindingDisplayName?: string | undefined;
  botProfileId: string;
  botProfileDisplayName?: string | undefined;
  envFile?: string | undefined;
  appPort: number;
  appBaseUrl?: string | undefined;
  waLocalAuthPath?: string | undefined;
  settings: Omit<BotProfileSettings, 'envExists'>;
}

export interface CreateBotProfileTemplateInput {
  botProfileId: string;
  botProfileDisplayName?: string | undefined;
  settings?: Omit<BotProfileSettings, 'envExists'> | undefined;
}

export interface BotRuntimeState {
  running: boolean;
  managed: boolean;
  external: ExternalBotState | null;
  pid: number | null;
  task: string | null;
  startedAt: string | null;
  exit: ManagedExitState | null;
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

export interface BotProfileMetadata {
  envFile: string;
  envPath: string;
  composeInfraMode: ComposeInfraMode;
  whatsAppSessionId: string;
  runtimeBindingId: string;
  botProfileId: string;
  safeBindingId: string;
  safeProfileId: string;
  appPort: number;
  appBaseUrl: string;
  logPath: string;
  pidPath: string;
}

export interface BotProfileState extends BotProfileMetadata {
  whatsAppAccountId: string | null;
  whatsAppAccountDisplayName: string | null;
  whatsAppAccountWid: string | null;
  whatsAppSessionRole: string | null;
  whatsAppSessionDisplayName: string | null;
  whatsAppSessionWid: string | null;
  whatsAppSessionState: string | null;
  whatsAppSessionLastReadyAt: string | null;
  runtimeBindingDisplayName: string | null;
  botProfileDisplayName: string | null;
  whatsappSession: WhatsappSessionState;
  settings: BotProfileSettings;
  bot: BotRuntimeState;
  logs: string;
}

export interface WhatsAppSessionSummary {
  whatsAppSessionId: string;
  whatsAppAccountId: string | null;
  whatsAppAccountDisplayName: string | null;
  whatsAppAccountWid: string | null;
  whatsAppSessionRole: string | null;
  whatsAppSessionDisplayName: string | null;
  whatsAppSessionWid: string | null;
  whatsAppSessionState: string | null;
  whatsAppSessionLastReadyAt: string | null;
}

export interface WhatsAppAccountRouteState {
  id: string;
  whatsAppAccountId: string;
  kind: 'DEFAULT' | 'CHAT' | 'COMMAND_PREFIX';
  matchValue: string;
  botProfileId: string;
  botProfileDisplayName: string | null;
  scopeId: string | null;
  scopeName: string | null;
  enabled: boolean;
  priority: number;
  createdAt: string;
  updatedAt: string;
}

export interface BotProfileTemplateSummary {
  botProfileId: string;
  botProfileDisplayName: string | null;
  bindingCount: number;
}

export interface BotProfileTemplateConfig {
  botProfileDisplayName: string | null;
  settings: Omit<BotProfileSettings, 'envExists'>;
}

export interface BotProfileDetail {
  profile: BotProfileTemplateSummary;
  config: BotProfileTemplateConfig;
  attachedProfiles: BotProfileState[];
  availableSessions: WhatsAppSessionSummary[];
}

export interface BotProfileNamesInput {
  whatsAppSessionDisplayName?: string | null | undefined;
  runtimeBindingDisplayName?: string | null | undefined;
  botProfileDisplayName?: string | null | undefined;
}

export interface LauncherState {
  selectedEnvFile: string;
  selectedProfile?: BotProfileState | undefined;
  profiles: BotProfileState[];
  sessions: WhatsAppSessionSummary[];
  profileTemplates: BotProfileTemplateSummary[];
  transportProviders: TransportProviderMetadata[];
  launcher: {
    host: string;
    port: number;
    publicOrigin: string;
    remoteEnabled: boolean;
    requireAuth: boolean;
    logs: string;
  };
}

export interface TransportProviderMetadata {
  id: string;
  label: string;
  kind: 'mock' | 'socket' | 'web' | 'feature';
  primaryEligible: boolean;
  linkable: boolean;
  defaultOrder: number;
  capabilities: string[];
}

export interface RuntimeContextBot {
  runtimeBindingId: string;
  label: string;
  envFile: string;
  whatsAppSessionId: string;
  whatsAppSessionDisplayName: string | null;
  whatsAppSessionState: string | null;
  botProfileId: string;
  botProfileDisplayName: string | null;
  appPort: number;
  appBaseUrl: string;
  running: boolean;
  managed: boolean;
  task: string | null;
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
  botProfileId: string;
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

export type TransportRuntimeMode = 'mock' | 'hybrid';
export type TransportProviderRuntimeId = string;
export type TransportProviderRole = 'primary' | 'fallback' | 'feature' | 'mock';
export type TransportProviderState = 'ready' | 'starting' | 'idle' | 'unavailable' | 'disconnected' | 'mock';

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
  message?: string | undefined;
}

export interface TransportStatusSnapshot {
  mode: TransportRuntimeMode;
  activeProviderId?: TransportProviderRuntimeId | undefined;
  fallbackActive: boolean;
  fallbackReason?: string | undefined;
  components: TransportProviderStatus[];
}

export interface BotRuntimeConnectionStatus {
  ok: boolean;
  runtime: 'hybrid' | 'mock';
  transport: TransportStatusSnapshot;
  whatsAppSessionId: string;
  runtimeBindingId: string;
  botProfileId: string;
  whatsappEnabled: boolean;
  whatsappReady: boolean;
  state: 'starting' | 'ready' | 'disconnected' | 'failed' | 'mock';
  botWid?: string | undefined;
  pairingCode?: RuntimePairingCodeStatus | undefined;
  qrCode?: RuntimeQrCodeStatus | undefined;
  lastReadyAt?: string | undefined;
  lastDisconnectedAt?: string | undefined;
  lastError?: string | undefined;
}

export interface WhatsappConnectionState {
  envFile: string;
  whatsAppSessionId: string;
  runtimeBindingId: string;
  botProfileId: string;
  appBaseUrl: string;
  whatsappSession: WhatsappSessionState;
  settings: BotProfileSettings;
  bot: BotRuntimeState;
  bridge: RuntimeBridgeStatus;
  runtimeStatus: BotRuntimeConnectionStatus | null;
  runtimeStatusError: { kind: string; message: string } | null;
}

export interface RemoteAccessConfigView {
  host: string;
  port: number;
  publicOrigin: string;
  remoteEnabled: boolean;
  requireAuth: boolean;
  adminTokenConfigured: boolean;
  allowedOrigins: string;
  effectiveAllowedOrigins: string[];
  allowBroadBind: boolean;
  startOnBoot: boolean;
}

export interface RemoteAccessSettingsState {
  envFile: string;
  envPath: string;
  effective: RemoteAccessConfigView;
  saved: RemoteAccessConfigView;
  restartRequired: boolean;
}

export interface TailscaleAccessState {
  mode: 'compose-sidecar';
  serviceName: string;
  available: boolean;
  running: boolean;
  startOnBoot: boolean;
  loggedIn: boolean;
  serving: boolean;
  loginUrl: string | null;
  url: string | null;
  tailscaleIp: string | null;
  dnsName: string | null;
  publicOrigin: string | null;
  message: string | null;
  lastError: string | null;
  logs: string;
}

export interface TailscaleCalendarFunnelState {
  mode: 'calendar-funnel';
  serviceName: string;
  available: boolean;
  running: boolean;
  loggedIn: boolean;
  funnel: boolean;
  configuredNow: boolean;
  loginUrl: string | null;
  privateUrl: string | null;
  publicUrl: string | null;
  publicOrigin: string | null;
  path: string | null;
  tailscaleIp: string | null;
  dnsName: string | null;
  message: string | null;
  lastError: string | null;
}

export interface OperatorConsoleOverview {
  generatedAt: string;
  metrics: OperatorConsoleOverviewMetric[];
  database: OperatorConsoleDatabaseStatus;
  bots: {
    total: number;
    running: number;
    linked: number;
    whatsappRuntimeEnabled: number;
  };
  profiles: {
    total: number;
    running: number;
    whatsappRuntimeEnabled: number;
  };
  groups: {
    total: number;
    byEnrollmentStatus: Record<EnrollmentStatus, number>;
    byManagementMode: Record<ManagementMode, number>;
  };
  plugins: {
    installed: number;
    installationRows?: number | undefined;
    enabledInstances: number;
    trust: Partial<Record<PluginTrustLevel, number>>;
  };
  outbox: {
    byStatus: Record<OutboxStatus, number>;
  };
  recentAuditCount: number;
}

export interface OperatorConsoleOverviewMetric {
  id: string;
  label: string;
  value: number;
  detail?: string | undefined;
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

export interface OperatorConsoleCommandSummary {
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
  apiPath: string;
  renderer: OperatorConsolePageRenderer;
  rendererOptions?: Record<string, unknown> | undefined;
  controlFilter?: OperatorConsoleControlFilter | undefined;
  order: number;
  navGroup?: OperatorConsoleNavGroup | undefined;
  navSection?: OperatorConsoleNavSection | undefined;
  navParentId?: string | undefined;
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

export type OperatorConsoleNavIcon = 'home' | 'runtime' | 'whatsapp' | 'bot' | 'database' | 'plugins' | 'developer';

export type OperatorConsolePageRenderer =
  | 'overview'
  | 'controls'
  | 'resource'
  | 'workbench'
  | 'remoteAccess'
  | 'whatsAppSessionsProfiles'
  | 'containerRuntime'
  | 'groups'
  | 'scopes'
  | 'pluginCatalog'
  | 'permissions'
  | 'auditOps'
  | 'language'
  | 'pluginSideload'
  | 'developerActions'
  | 'chatArchive'
  | 'whatsAppWeb';
