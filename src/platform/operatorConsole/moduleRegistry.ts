import type { FastifyInstance } from 'fastify';
import type {
  OperatorConsoleConfig,
  OperatorConsoleManifest,
  OperatorConsoleModuleManifest
} from './types';
import type { OperatorConsoleInstanceService } from './instanceService';
import type { OperatorConsoleOperationsService } from './operationsService';
import type { TailscaleAccessService } from './tailscaleAccess';

export interface OperatorConsoleModuleRouteDeps {
  config: OperatorConsoleConfig;
  instances: OperatorConsoleInstanceService;
  operations: OperatorConsoleOperationsService;
  tailscale: TailscaleAccessService;
}

export interface OperatorConsoleModule {
  manifest: OperatorConsoleModuleManifest;
  registerRoutes(server: FastifyInstance, deps: OperatorConsoleModuleRouteDeps): void;
}

export class OperatorConsoleModuleRegistry {
  constructor(private readonly modules: OperatorConsoleModule[]) {}

  manifests(): OperatorConsoleModuleManifest[] {
    return this.modules
      .map((module) => module.manifest)
      .sort((left, right) => left.navOrder - right.navOrder || left.title.localeCompare(right.title));
  }

  registerRoutes(server: FastifyInstance, deps: OperatorConsoleModuleRouteDeps): void {
    for (const module of this.modules) {
      module.registerRoutes(server, deps);
    }
  }

  manifest(config: OperatorConsoleConfig): OperatorConsoleManifest {
    return {
      generatedAt: new Date().toISOString(),
      product: {
        name: 'WA Bot Operator Console',
        version: '0.1.0'
      },
      remote: {
        enabled: config.remoteEnabled,
        mode: config.remoteEnabled ? 'private' : 'local'
      },
      modules: this.manifests()
    };
  }
}
