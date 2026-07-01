import { PluginInstallationStatus, type PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import type { OperatorConsoleModuleManifest } from './types';
import { pluginPackageManifestSchema } from '../pluginRuntime/manager/pluginPackageManifest';
import { pluginPackageModuleManifest } from './pluginPackagePages';

export interface OperatorConsolePluginPageProvider {
  moduleManifests(): Promise<OperatorConsoleModuleManifest[]>;
}

export class OperatorConsolePluginPageService implements OperatorConsolePluginPageProvider {
  constructor(private readonly db: PrismaClient = prisma) {}

  async moduleManifests(): Promise<OperatorConsoleModuleManifest[]> {
    if (!this.hasInstallationModel()) {
      return [];
    }
    try {
      const installations = await this.db.pluginInstallation.findMany({
        where: { status: PluginInstallationStatus.INSTALLED },
        orderBy: [{ pluginId: 'asc' }, { installedAt: 'desc' }]
      });
      const modules: OperatorConsoleModuleManifest[] = [];
      const seenPlugins = new Set<string>();
      for (const installation of installations) {
        if (seenPlugins.has(installation.pluginId)) {
          continue;
        }
        seenPlugins.add(installation.pluginId);
        const packageManifest = pluginPackageManifestSchema.safeParse(installation.packageManifestJson);
        if (!packageManifest.success) {
          continue;
        }
        const module = pluginPackageModuleManifest({
          pluginId: packageManifest.data.pluginId,
          pluginName: packageManifest.data.name,
          pluginDescription: packageManifest.data.description,
          operatorConsole: packageManifest.data.operatorConsole
        });
        if (module) {
          modules.push(module);
        }
      }
      return modules;
    } catch {
      return [];
    }
  }

  private hasInstallationModel(): boolean {
    return Boolean((this.db as unknown as { pluginInstallation?: unknown }).pluginInstallation);
  }
}
