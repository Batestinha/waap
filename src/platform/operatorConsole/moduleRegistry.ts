import { platformName } from './brand';
import { workspacePresentation } from './workspacePresentation';
import type { FastifyInstance } from 'fastify';
import type {
  OperatorConsoleConfig,
  OperatorConsoleFrontendStatus,
  OperatorConsoleManifest,
  OperatorConsoleModuleManifest
} from './types';
import type { OperatorConsoleAccountRuntimeService } from './accountRuntimeService';
import type { OperatorConsoleOperationsService } from './operationsService';
import type { OperatorConsoleWhatsAppLinkService } from './whatsappLinkService';
import type { OperatorConsoleWhatsAppWebSessionService } from './whatsappWebSessionService';
import type { OperatorConsoleNotificationCenterProvider } from './notificationCenterService';
import type { PrimaryDeviceOnboardingService } from './primaryDeviceOnboarding';
import type { PrimaryDeviceManagementService } from './primaryDeviceManagement';
import type { DovecoteManagementService } from './dovecoteManagement';

export interface OperatorConsoleModuleRouteDeps {
  config: OperatorConsoleConfig;
  accountRuntimes: OperatorConsoleAccountRuntimeService;
  operations: OperatorConsoleOperationsService;
  whatsappLinks: OperatorConsoleWhatsAppLinkService;
  whatsappWeb: OperatorConsoleWhatsAppWebSessionService;
  notifications?: OperatorConsoleNotificationCenterProvider | undefined;
  /** Connects accounts from their number alone; null when this install has no primary device. */
  primaryDeviceOnboarding?: PrimaryDeviceOnboardingService | null | undefined;
  /** The device's own page and the steps an operator asks of it; null when this install has no primary device. */
  primaryDevice?: PrimaryDeviceManagementService | null | undefined;
  /** The bots' numbers in Dovecote, the phone-number platform; null when this install has no Dovecote. */
  dovecote?: DovecoteManagementService | null | undefined;
}

export interface OperatorConsoleModule {
  manifest: OperatorConsoleModuleManifest;
  registerRoutes(server: FastifyInstance, deps: OperatorConsoleModuleRouteDeps): void;
}

export class OperatorConsoleModuleRegistry {
  constructor(private readonly modules: OperatorConsoleModule[]) {}

  manifests(extraModules: OperatorConsoleModuleManifest[] = []): OperatorConsoleModuleManifest[] {
    return [
      ...this.modules.map((module) => module.manifest),
      ...extraModules
    ]
      .map(workspacePresentation)
      .sort((left, right) => left.navOrder - right.navOrder || left.title.localeCompare(right.title));
  }

  registerRoutes(server: FastifyInstance, deps: OperatorConsoleModuleRouteDeps): void {
    for (const module of this.modules) {
      module.registerRoutes(server, deps);
    }
  }

  manifest(
    config: OperatorConsoleConfig,
    extraModules: OperatorConsoleModuleManifest[] = [],
    frontend: OperatorConsoleFrontendStatus = { buildId: null, stale: false }
  ): OperatorConsoleManifest {
    return {
      generatedAt: new Date().toISOString(),
      product: {
        name: platformName,
        version: '0.1.0'
      },
      frontend,
      remote: {
        enabled: config.remoteEnabled,
        mode: config.remoteEnabled ? 'private' : 'local'
      },
      modules: this.manifests(extraModules)
    };
  }
}
