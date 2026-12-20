import { BUNDLED_OFFICIAL_PLUGINS, BUNDLED_OFFICIAL_PLUGIN_CONTROLS } from '../../plugins/official';
import { pluginOperatorConsoleMetadataSchema } from '../pluginRuntime/manager/pluginOperatorConsoleMetadata';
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
    const bundled = BUNDLED_OFFICIAL_PLUGINS.flatMap(plugin => {
      const controls = BUNDLED_OFFICIAL_PLUGIN_CONTROLS.filter(control => control.plane === 'plugin-profile-config' &&
        (control.storage.kind === 'plugin-profile-config' ? control.storage.pluginId === plugin.manifest.pluginId
          : control.id.startsWith(`plugin.${plugin.manifest.pluginId}.`)));
      const module = pluginPackageModuleManifest({ pluginId: plugin.manifest.pluginId,
        messageNamespace: plugin.manifest.messageNamespace, configuredMessages: plugin.manifest.configuration?.configuredMessages,
        pluginName: plugin.manifest.name ?? plugin.manifest.pluginId, pluginDescription: plugin.manifest.defaultMessages?.[plugin.manifest.descriptionKey ?? ''] ?? `Configure ${plugin.manifest.name ?? plugin.manifest.pluginId}.`,
        operatorConsole: pluginOperatorConsoleMetadataSchema.parse({}), bundledControls: controls });
      return module ? [module] : [];
    });
    if (!this.hasInstallationModel()) return bundled;
    try {
      const installations = await this.db.pluginInstallation.findMany({
        where: { status: PluginInstallationStatus.INSTALLED },
        orderBy: [{ pluginId: 'asc' }, { installedAt: 'desc' }]
      });
      const modules: OperatorConsoleModuleManifest[] = [...bundled];
      const seenPlugins = new Set(BUNDLED_OFFICIAL_PLUGINS.map(plugin => plugin.manifest.pluginId));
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
          messageNamespace: packageManifest.data.messageNamespace,
          configuredMessages: packageManifest.data.configuration?.configuredMessages,
          operatorConsole: packageManifest.data.operatorConsole,
          unitClock: packageManifest.data.unitClock
        });
        if (module) {
          modules.push(module);
        }
      }
      return modules;
    } catch {
      return bundled;
    }
  }

  private hasInstallationModel(): boolean {
    return Boolean((this.db as unknown as { pluginInstallation?: unknown }).pluginInstallation);
  }
}
