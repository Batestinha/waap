import type { PluginManifest as FrozenManifest } from '../../.cache/official-plugin-tests/address-book-sync/node_modules/@wabs/plugin-sdk/dist/manifest';
import type { PluginManifest } from '../../src/platform/pluginRuntime/manifest';
// The locked 0.3 SDK fixtures use scope names. Translate at the test boundary
// so the production host never accepts an obsolete registration or package.
import { I18nService } from '../../src/platform/i18n';
import { CommandRouter } from '../../src/adminBot/router/commandRouter';
import type { CommandContext } from '../../src/adminBot/router/commandRouter';
import { PluginExternalActionRegistry } from '../../src/platform/pluginRuntime/runtime/pluginExternalActionRegistry';
import { historicalListing } from '../../src/platform/pluginRuntime/manager/historicalListing';

export class HistoricalI18n extends I18nService {
  resolveScopeLocale = this.resolveUnitLocale.bind(this);
  translatorForScope = this.translatorForUnit.bind(this);
}

type CommandRegistration = Parameters<CommandRouter['register']>;
export class HistoricalRouter extends CommandRouter {
  override register(namespace: string, subcommand: string,
    metadata: CommandRegistration[2] | CommandRegistration[3], handler?: CommandRegistration[3]) {
    const run = typeof metadata === 'function' ? metadata : handler;
    if (!run) throw new Error("Missing command handler");
    const invoke = (ctx: CommandContext) => run(Object.assign({}, ctx, {
      scopeId: ctx.unitId, targets: { ...ctx.targets, scope: ctx.targets?.unit }
    }));
    if (typeof metadata === 'function') super.register(namespace, subcommand, invoke);
    else super.register(namespace, subcommand, metadata, invoke);
  }
}

export function historicalManifest(manifest: FrozenManifest | PluginManifest): PluginManifest {
  // Runtime manifests may include schemas and handlers. Only decode the
  // serializable declarations which changed in the unit SDK.
  const entries = Object.entries(manifest).filter(([key]) => [
    'externalActions','memberSubscriptions','databases','operationPermissions',
    'configuration','cancellation','services','help','eventSubscriptions','scopeClock'
  ].includes(key));
  const declarations = historicalListing(Object.fromEntries(entries));
  return { ...manifest, ...(declarations as Record<string, unknown>) } as PluginManifest;
}

type Register = Parameters<PluginExternalActionRegistry['register']>;
export class HistoricalActions extends PluginExternalActionRegistry {
  override register(plugin: { manifest: FrozenManifest | PluginManifest }, actions: Register[1]) {
    super.register({ manifest: historicalManifest(plugin.manifest) }, actions?.map(action => {
      const legacy = action as typeof action & { resolveScopeId?: (value: unknown) => string };
      return { ...action, ...(legacy.resolveScopeId && { resolveUnitId: legacy.resolveScopeId }) };
    }));
  }
}
