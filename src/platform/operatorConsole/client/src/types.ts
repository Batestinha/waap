import type {
  OperatorConsoleActionDescriptor,
  OperatorConsoleControlFilter,
  OperatorConsoleManifest,
  OperatorConsoleNavIcon,
  OperatorConsoleNavSection,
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
  OperatorConsoleActionDescriptor,
  OperatorConsoleControlFilter,
  OperatorConsoleManifest,
  OperatorConsoleNavIcon,
  OperatorConsoleNavSection,
  OperatorConsolePageDescriptor,
  OperatorConsolePageRenderer,
  OperatorConsoleRuntimeContextMode
};

export type JsonObject = Record<string, unknown>;

export interface AuthStatus {
  required: boolean;
  hasConfiguredToken: boolean;
}

export interface LauncherState {
  selectedEnvFile: string;
  selectedProfile?: BotProfileState;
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
  capabilities?: string[] | undefined;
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

export interface BotProfileState {
  envFile: string;
  whatsAppSessionId: string;
  runtimeBindingId: string;
  whatsAppAccountId: string | null;
  whatsAppAccountDisplayName: string | null;
  whatsAppAccountWid: string | null;
  whatsAppSessionRole: string | null;
  whatsAppSessionDisplayName: string | null;
  whatsAppSessionWid: string | null;
  whatsAppSessionState: string | null;
  whatsAppSessionLastReadyAt: string | null;
  botProfileId: string;
  runtimeBindingDisplayName?: string | null;
  botProfileDisplayName: string | null;
  appPort: number;
  appBaseUrl: string;
  logPath: string;
  whatsappSession: WhatsappSessionState;
  settings: BotProfileSettings;
  bot: {
    running: boolean;
    managed: boolean;
    external: unknown;
    pid: number | null;
    task: string | null;
    startedAt: string | null;
    exit: unknown;
  };
  logs: string;
}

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

export interface WhatsappSessionState {
  authStrategy: 'local' | 'remote';
  whatsAppSessionId: string;
  runtimeBindingId: string;
  botProfileId: string;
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
  status: 'linked' | 'saved_credentials' | 'on_demand' | 'unlinked' | 'linking' | 'unlinking';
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

export type TransportRuntimeMode = 'mock' | 'hybrid';
export type TransportProviderRuntimeId = string;
export type LinkableTransportProviderId = string;
export type TransportProviderRole = 'primary' | 'fallback' | 'feature' | 'mock';
export type TransportProviderState = 'ready' | 'starting' | 'idle' | 'unavailable' | 'disconnected' | 'mock';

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
}

export interface TransportStatusSnapshot {
  mode: TransportRuntimeMode;
  activeProviderId?: TransportProviderRuntimeId;
  fallbackActive: boolean;
  fallbackReason?: string;
  components: TransportProviderStatus[];
}

export interface RemoteAccessState {
  envFile: string;
  envPath: string;
  effective: RemoteAccessView;
  saved: RemoteAccessView;
  restartRequired: boolean;
}

export interface RemoteAccessView {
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

export interface TailscaleAccessState {
  mode: string;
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
  mode: string;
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

export interface WhatsappConnectionState {
  envFile: string;
  whatsAppSessionId: string;
  runtimeBindingId: string;
  botProfileId: string;
  appBaseUrl: string;
  whatsappSession: WhatsappSessionState;
  settings: BotProfileSettings;
  bot: BotProfileState['bot'];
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
    botProfileId?: string;
    whatsappEnabled: boolean;
    whatsappReady: boolean;
    state: string;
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
  privateChatCandidates?: unknown[];
  results: unknown[];
  database?: unknown;
}

export type WhatsAppWebControlMode = 'view_only' | 'interactive' | 'locked';
export type WhatsAppWebStartMode = 'manual' | 'on_page_open' | 'on_overlay_open';
export type WhatsAppWebSurface = 'page' | 'overlay';

export interface WhatsAppWebSettings {
  overlayEnabled: boolean;
  defaultMode: WhatsAppWebControlMode;
  startMode: WhatsAppWebStartMode;
  idleTimeoutMs: number;
  keepRunningWhileHidden: boolean;
}

export interface WhatsAppWebStatus {
  state: 'stopped' | 'starting' | 'running' | 'failed';
  running: boolean;
  starting: boolean;
  viewerCount: number;
  controllerViewerId: string | null;
  interactiveSurface: WhatsAppWebSurface | null;
  lastFrameAt: string | null;
  lastError: string | null;
  url: string | null;
  title: string | null;
  profilePath: string;
  settings: WhatsAppWebSettings;
}

export interface WhatsAppWebFrame {
  seq: number;
  dataUrl: string;
  width: number;
  height: number;
  receivedAt: string;
}
