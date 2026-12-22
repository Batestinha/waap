import type { PluginCommandRouter as FrozenRouter } from '../../.cache/official-plugin-tests/piwigo-gallery/node_modules/@wabs/plugin-sdk/dist/commands';
import type { PluginExternalActionRegistration as FrozenAction } from '../../.cache/official-plugin-tests/address-book-sync/node_modules/@wabs/plugin-sdk/dist/external-actions';
import type { PluginManifest as FrozenManifest } from '../../.cache/official-plugin-tests/address-book-sync/node_modules/@wabs/plugin-sdk/dist/manifest';
import type { PluginManifest } from '../../src/platform/pluginRuntime/manifest';
// The locked 0.3 SDK fixtures use scope names. Translate at the test boundary
// so the production host never accepts an obsolete registration or package.
import { I18nService } from '../../src/platform/i18n';
import { CommandRouter } from '../../src/adminBot/router/commandRouter';
import type { CommandContext } from '../../src/adminBot/router/commandRouter';
import { PluginExternalActionRegistry } from '../../src/platform/pluginRuntime/runtime/pluginExternalActionRegistry';
import { historicalListing } from '../../src/platform/pluginRuntime/manager/historicalListing';

import type { ResolvedLocale } from '../../packages/plugin-sdk/src/i18n';
import type { PluginScopedI18n } from '../../.cache/official-plugin-tests/piwigo-gallery/node_modules/@wabs/plugin-sdk/dist/durable-plugin';
import type { ResolvedLocale as FrozenLocale, LanguagePackScope } from '../../.cache/official-plugin-tests/piwigo-gallery/node_modules/@wabs/plugin-sdk/dist/i18n';

function frozenLocale({ source, languagePackSubjects, ...fields }: ResolvedLocale): FrozenLocale {
  return {
    ...fields,
    source: source === 'PROFILE' ? 'SCOPE' : source,
    languagePackScopes: languagePackSubjects.map(({ kind, subjectId }) => ({
      kind: kind === 'PROFILE' ? 'SCOPE' : kind, subjectId
    }))
  };
}

export class HistoricalI18n implements PluginScopedI18n {
  readonly host = new I18nService();
  getDefaultLocale = this.host.getDefaultLocale.bind(this.host);
  registerDefaultCatalog = this.host.registerDefaultCatalog.bind(this.host);
  translatorForIdentity = this.host.translatorForIdentity.bind(this.host);
  translatorForScope = this.host.translatorForUnit.bind(this.host);

  translator(locale: string, scopes?: LanguagePackScope[]) {
    return this.host.translator(locale, scopes?.map(({ kind, subjectId }) => ({
      kind: kind === 'SCOPE' ? 'PROFILE' : kind, subjectId
    })));
  }

  async resolveIdentityLocale(identityId: string, scopeId?: string) {
    return frozenLocale(await this.host.resolveIdentityLocale(identityId, scopeId));
  }

  async resolveScopeLocale(scopeId: string) {
    return frozenLocale(await this.host.resolveUnitLocale(scopeId));
  }

  async resolveLocale({ scopeId, ...context }: Parameters<PluginScopedI18n['resolveLocale']>[0]) {
    return frozenLocale(await this.host.resolveLocale({ ...context, unitId: scopeId }));
  }
}

type CommandRegistration = Parameters<CommandRouter['register']>;
export class HistoricalRouter extends CommandRouter {
  constructor(guard?: ConstructorParameters<typeof CommandRouter>[0],
    audit?: ConstructorParameters<typeof CommandRouter>[1], resolveActor = false,
    i18n?: HistoricalI18n | I18nService) {
    super(guard, audit, resolveActor, i18n instanceof HistoricalI18n ? i18n.host : i18n);
  }

  // The host and 0.3 SDK have incompatible handler signatures. Expose only
  // the registration surface to old packages and translate each invocation below.
  get forPlugin(): FrozenRouter {
    return this as unknown as FrozenRouter;
  }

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

// External action descriptors and callback arguments both changed in SDK 0.4.
export class HistoricalActions {
  private readonly registry: PluginExternalActionRegistry;
  readonly execute: PluginExternalActionRegistry['execute'];

  constructor(deps: ConstructorParameters<typeof PluginExternalActionRegistry>[0]) {
    this.registry = new PluginExternalActionRegistry(deps);
    this.execute = this.registry.execute.bind(this.registry);
  }

  register(plugin: { manifest: FrozenManifest }, actions: FrozenAction[]) {
    this.registry.register({ manifest: historicalManifest(plugin.manifest) }, actions.map(action => ({
      actionId: action.actionId,
      inputSchema: action.inputSchema,
      outputSchema: action.outputSchema,
      resolveUnitId: action.resolveScopeId,
      handler: (input, { binding, unitId, ...context }) => action.handler(input, {
        ...context, scope: binding === 'unit' ? 'scope' : 'account', scopeId: unitId
      })
    })));
  }
}
