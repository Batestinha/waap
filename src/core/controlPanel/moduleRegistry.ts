import type { FastifyInstance } from 'fastify';
import type {
  ControlPanelConfig,
  ControlPanelManifest,
  ControlPanelModuleManifest
} from './types';
import type { ControlPanelInstanceService } from './instanceService';
import type { ControlPanelOperationsService } from './operationsService';

export interface ControlPanelModuleRouteDeps {
  config: ControlPanelConfig;
  instances: ControlPanelInstanceService;
  operations: ControlPanelOperationsService;
}

export interface ControlPanelModule {
  manifest: ControlPanelModuleManifest;
  registerRoutes(server: FastifyInstance, deps: ControlPanelModuleRouteDeps): void;
}

export class ControlPanelModuleRegistry {
  constructor(private readonly modules: ControlPanelModule[]) {}

  manifests(): ControlPanelModuleManifest[] {
    return this.modules
      .map((module) => module.manifest)
      .sort((left, right) => left.navOrder - right.navOrder || left.title.localeCompare(right.title));
  }

  registerRoutes(server: FastifyInstance, deps: ControlPanelModuleRouteDeps): void {
    for (const module of this.modules) {
      module.registerRoutes(server, deps);
    }
  }

  manifest(config: ControlPanelConfig): ControlPanelManifest {
    return {
      generatedAt: new Date().toISOString(),
      product: {
        name: 'WA Bot Control Panel',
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

