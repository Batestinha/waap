import { z } from 'zod';
import { configuredMessagesSchema, localizedTextSchema } from '../../packages/plugin-sdk/src/configured-text';
import { PLUGIN_CORE_API_VERSION } from '../../src/platform/pluginRuntime/coreApiVersion';

const pluginId = 'fixture.planner';
function wording(en: string, pt: string = en) {
  return { $text: { en, 'pt-PT': pt }, defaultLocale: 'en' };
}
const text = z.preprocess(value => typeof value === 'string' ? wording(value) : value, localizedTextSchema);
const configSchema = z.object({
  enabled: z.boolean().default(false),
  eventProfiles: z.array(z.object({ id: z.string(), label: text, permissionSuffix: z.string() }))
    .default([{ id: 'walk', label: wording('Walk', 'Passeio'), permissionSuffix: 'walk' }]),
  suggestion: z.object({
    policy: z.enum(['off', 'auto_convert']).default('off'),
    notice: z.object({
      textVersion: z.literal(1).default(1), enabled: z.boolean().default(true),
      template: text.default(wording('Start guided event setup', 'Criar evento'))
    }).default({})
  }).default({}),
  messages: configuredMessagesSchema.default({
    version: 1, namespace: pluginId, defaultLocale: 'en',
    catalogs: { en: { 'fixture.planner.location.select': 'Choose {displayPlace}' },
      'pt-PT': { 'fixture.planner.location.select': 'Escolher {displayPlace}' } }
  })
});
const controls = [
  { path: 'eventProfiles', schema: { type: 'array' }, widget: 'json' },
  { path: 'suggestion.notice.enabled', schema: { type: 'boolean' }, widget: 'toggle' },
  { path: 'suggestion.notice.template', schema: { type: 'object' }, widget: 'localized-text' },
  { path: 'suggestion.policy', schema: { type: 'enum', enum: [
    { value: 'off', label: 'Off' }, { value: 'auto_convert', label: 'Automatically convert' }
  ] }, widget: 'segmented', dangerous: true, confirmation: { required: true, message: 'Change policy?' } }
].map(({ path, widget, ...control }, order) => ({
  ...control, id: `plugin.${pluginId}.${path}`, path, label: path, description: path, section: 'Planner',
  order, ui: { widget, helpText: path }, relatedCommandIds: []
}));
export const plannerPackage = {
  schemaVersion: 1, pluginId, name: 'Planner', description: 'Profile controls', kind: 'managed_group',
  version: '1.0.0', coreApiRange: PLUGIN_CORE_API_VERSION, entrypoint: 'dist/index.js',
  messageNamespace: pluginId, descriptionKey: pluginId + '.description',
  commands: [], eventSubscriptions: [], requiredPermissions: [], requiredBotCapabilities: [],
  dangerousActions: [], backgroundJobs: [], dependencies: [], cancellation: { workflows: [] },
  operatorConsole: { configPaths: controls.map(c => c.path), controls },
  externalActions: [{ actionId: pluginId + '.recoverJobs', access: 'mutation', binding: 'account', timeoutMs: 120000 }],
  configuration: {
    changedActionId: pluginId + '.recoverJobs', configuredMessages: true, localizedText: true,
    permissionDeclarations: [{ arrayPath: 'eventProfiles', prefix: 'events.create.', valuePaths: ['permissionSuffix', 'id'] }]
  }
};
export const plannerManifest = { ...plannerPackage, configSchema };
export const plannerInstallation = {
  pluginId, version: plannerPackage.version, status: 'INSTALLED', installedPath: '/fixture/planner',
  sourceKind: 'ARCHIVE', trustLevel: 'VERIFIED', installedAt: new Date(0), packageManifestJson: plannerPackage
};
