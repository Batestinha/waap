import type {
  OperatorConsoleActionDescriptor,
  OperatorConsoleControlFilter,
  OperatorConsoleManifest,
  OperatorConsoleNavIcon,
  OperatorConsoleNavSection,
  OperatorConsolePageDescriptor
} from '../../types';
import type {
  ActionDescriptor,
  CatalogResponse,
  ControlDescriptor,
  ControlSchemaMetadata,
  ControlUiHint,
  ControlValueResponse
} from '../../controlCatalog/types';

export type {
  ActionDescriptor,
  CatalogResponse,
  ControlDescriptor,
  ControlSchemaMetadata,
  ControlUiHint,
  ControlValueResponse,
  OperatorConsoleActionDescriptor,
  OperatorConsoleControlFilter,
  OperatorConsoleManifest,
  OperatorConsoleNavIcon,
  OperatorConsoleNavSection,
  OperatorConsolePageDescriptor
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
  accounts: BotAccountSummary[];
  profileTemplates: BotProfileTemplateSummary[];
  launcher: {
    host: string;
    port: number;
    publicOrigin: string;
    remoteEnabled: boolean;
    requireAuth: boolean;
    logs: string;
  };
}

export interface BotAccountSummary {
  botAccountId: string;
  botAccountDisplayName: string | null;
  botAccountBoundWid: string | null;
  botAccountFirstSeenAt: string | null;
  botAccountLastReadyAt: string | null;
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
  availableAccounts: BotAccountSummary[];
}

export interface BotProfileState {
  envFile: string;
  botAccountId: string;
  botBindingId: string;
  botAccountDisplayName: string | null;
  botAccountBoundWid: string | null;
  botAccountFirstSeenAt: string | null;
  botAccountLastReadyAt: string | null;
  botProfileId: string;
  botBindingDisplayName?: string | null;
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
  waLinkMethod: 'pairing_code' | 'qr';
  waPairingPhoneNumber: string;
  waPairingCodeShowNotification: boolean;
  waPairingCodeIntervalMs: number;
  envExists: boolean;
}

export interface WhatsappSessionState {
  authStrategy: 'local' | 'remote';
  owner: 'account';
  botAccountId: string;
  botBindingId: string;
  botProfileId: string;
  clientId: string;
  legacyProfileClientId: string;
  storageScope: 'account' | 'profile' | 'custom' | 'remote';
  localAuthPath: string | null;
  recommendedLocalAuthPath: string | null;
  migrationRequired: boolean;
  relinkRequired: boolean;
  message: string | null;
}

export interface WhatsAppLinkSessionState {
  account: {
    botAccountId: string;
    botAccountDisplayName: string | null;
    boundWid: string | null;
    createdAt: string;
    lastReadyAt: string | null;
  };
  session: {
    id: string;
    botAccountId: string;
    status: string;
    active: boolean;
    qrCode: {
      value?: string | undefined;
      receivedAt?: string | undefined;
      matrix?: string[] | undefined;
    } | null;
    pairingCode: {
      code?: string | undefined;
      receivedAt?: string | undefined;
      expiresAt?: string | undefined;
    } | null;
    startedAt: string;
    lastQrAt: string | null;
    readyAt: string | null;
    stoppedAt: string | null;
    expiresAt: string | null;
    lastError: string | null;
    logs: string;
  } | null;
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

export interface WhatsappConnectionState {
  envFile: string;
  botAccountId: string;
  botBindingId: string;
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
    botAccountId?: string;
    botBindingId?: string;
    botProfileId?: string;
    whatsappEnabled: boolean;
    whatsappReady: boolean;
    state: string;
    botWid?: string;
    pairingCode?: { code: string; receivedAt: string; expiresAt?: string };
    qrCode?: { value: string; receivedAt: string; matrix: string[] };
    lastError?: string;
  } | null;
  runtimeStatusError: { kind: string; message: string } | null;
}

export interface ChatArchiveState {
  policy: unknown;
  chats: unknown[];
  results: unknown[];
  database?: unknown;
}
