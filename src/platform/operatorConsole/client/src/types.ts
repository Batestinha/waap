import type {
  OperatorConsoleActionDescriptor,
  OperatorConsoleManifest,
  OperatorConsolePageDescriptor
} from '../../types';
import type {
  CatalogResponse,
  ControlDescriptor,
  ControlValueResponse
} from '../../controlCatalog/types';

export type {
  CatalogResponse,
  ControlDescriptor,
  ControlValueResponse,
  OperatorConsoleActionDescriptor,
  OperatorConsoleManifest,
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
  launcher: {
    host: string;
    port: number;
    publicOrigin: string;
    remoteEnabled: boolean;
    requireAuth: boolean;
    logs: string;
  };
}

export interface BotProfileState {
  envFile: string;
  botAccountId: string;
  botAccountDisplayName: string | null;
  botProfileId: string;
  botProfileDisplayName: string | null;
  appPort: number;
  appBaseUrl: string;
  logPath: string;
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
  botProfileId: string;
  appBaseUrl: string;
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
