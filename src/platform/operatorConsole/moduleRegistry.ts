import type { FastifyInstance } from 'fastify';
import type {
  OperatorConsoleConfig,
  OperatorConsoleFrontendStatus,
  OperatorConsoleManifest,
  OperatorConsoleModuleManifest
} from './types';
import type { OperatorConsoleAccountRuntimeService } from './accountRuntimeService';
import type { OperatorConsoleOperationsService } from './operationsService';
import type { TailscaleAccessService } from './tailscaleAccess';
import type { OperatorConsoleWhatsAppLinkService } from './whatsappLinkService';
import type { OperatorConsoleWhatsAppWebSessionService } from './whatsappWebSessionService';
import type { OperatorConsoleNotificationCenterProvider } from './notificationCenterService';

export interface OperatorConsoleModuleRouteDeps {
  config: OperatorConsoleConfig;
  accountRuntimes: OperatorConsoleAccountRuntimeService;
  operations: OperatorConsoleOperationsService;
  tailscale: TailscaleAccessService;
  whatsappLinks: OperatorConsoleWhatsAppLinkService;
  whatsappWeb: OperatorConsoleWhatsAppWebSessionService;
  notifications?: OperatorConsoleNotificationCenterProvider | undefined;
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
        name: 'WA Bot Operator Console',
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
