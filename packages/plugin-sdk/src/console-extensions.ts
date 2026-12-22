import { chatTaskSchema, compatibleTask } from './chat-tasks';
export * from './chat-tasks';
import { z } from 'zod';
import { compareSemver, isSemverRange } from './semver';

/** Places where a plugin can offer an operator a task. */
export const consoleExtensionTargetSchema = z.enum(['account', 'person', 'group', 'community', 'profile', 'installation']);
export type ConsoleExtensionTarget = z.infer<typeof consoleExtensionTargetSchema>;

const contributionId = z.string().regex(/^[a-z][A-Za-z0-9-]*$/).max(80);
const label = z.string().trim().min(1).max(120);
const readOperation = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]*$/).max(120);
const unique = (values: string[]) => new Set(values).size === values.length;

/** panelIds are local to the declaring package and keep their declared display order. */
export const consoleExtensionSchema = z.object({
  id: contributionId, label,
  targets: z.array(consoleExtensionTargetSchema).min(1).refine(unique, 'Duplicate extension target'),
  panelIds: z.array(contributionId).min(1).refine(unique, 'Duplicate extension panel')
}).strict();
export type ConsoleExtension = z.infer<typeof consoleExtensionSchema>;

const extensionReference = { extensionId: contributionId.optional(), toolId: contributionId.optional() };
export const PANEL_PURPOSE_CORE_VERSION = '0.3.101';
/** A panel that edits any persistent setting is configuration, even if it also offers tasks. */
export const consolePanelPurposeSchema = z.enum(['configuration', 'task']);
export type ConsolePanelPurpose = z.infer<typeof consolePanelPurposeSchema>;

/** Use publishing for new WAAPS entries. Older installed archives keep their original layout. */
export function validateConsolePanelPurposes(metadata: {
  panels?: readonly { id: string; purpose?: ConsolePanelPurpose | undefined }[] | undefined;
  extensions?: readonly ConsoleExtension[] | undefined;
  tools?: readonly ConsoleExtension[] | undefined;
}, coreApiRange: string | undefined, publishing = false): void {
  const minimum = coreApiRange && coreApiRange !== '*' && isSemverRange(coreApiRange)
    && compareSemver(coreApiRange.replace(/^[~^]|^>=/u, ''), PANEL_PURPOSE_CORE_VERSION) >= 0;
  const panels = new Map((metadata.panels ?? []).map(panel => [panel.id, panel]));
  for (const panel of panels.values()) {
    if (panel.purpose === undefined) continue;
    consolePanelPurposeSchema.parse(panel.purpose);
    if (!minimum) throw new Error('Panel purpose requires a minimum Core API of ' + PANEL_PURPOSE_CORE_VERSION + '.');
  }
  for (const extension of metadata.extensions ?? metadata.tools ?? []) {
    for (const id of extension.panelIds) {
      const panel = panels.get(id);
      if (!panel) throw new Error(`Extension ${extension.id} references unknown panel ${id}.`);
      if ((publishing || minimum) && panel.purpose === undefined) {
        throw new Error(`Extension panel ${id} must declare purpose "configuration" or "task".`);
      }
    }
  }
}

type ExtensionReference = { extensionId?: string | undefined; toolId?: string | undefined };
export const consoleExtensionId = (reference: ExtensionReference): string | undefined =>
  reference.extensionId ?? reference.toolId;
const singleExtensionReference = (reference: ExtensionReference) => !(reference.extensionId && reference.toolId);

/** A queue reads ordinary work from the plugin and links to its contextual extension. */
export const operatorConsoleQueueSchema = z.object({
  id: contributionId, label, stateOperation: readOperation, ...extensionReference
}).strict().refine(reference => singleExtensionReference(reference) && Boolean(consoleExtensionId(reference)),
  'Declare one console extension for the queue.');
export type OperatorConsoleQueue = z.infer<typeof operatorConsoleQueueSchema>;

/** A plugin may describe past relationships between chats without changing native membership. */
export const operatorConsoleRelationshipSchema = z.object({
  id: contributionId, label, stateOperation: readOperation
}).strict();
export type OperatorConsoleRelationship = z.infer<typeof operatorConsoleRelationshipSchema>;

export const historicalChatRelationshipsSchema = z.object({
  relationships: z.array(z.object({ chatId: z.string().min(1), formerParentId: z.string().min(1) }).strict()).max(1000)
}).strict();

export interface ConsoleExtensionContext {
  unitId?: string | undefined;
  target: ConsoleExtensionTarget;
  targetId: string;
  profileId: string;
  domainId: string;
  /** Stable member identity resolved by the host for contextual person reads. */
  identityId?: string;
  memberWid?: string;
}

const chatTarget = z.enum(['community', 'group', 'person']);
export const chatSettingsPlacementSchema = z.enum(['profile', 'members', 'permissions', 'invite', 'chat-settings', 'contact', 'own']);
export const chatComposerIconSchema = z.enum(['calendar', 'cloud-sun', 'newspaper', 'list-checks', 'map-pin', 'sparkles', 'file-text', 'bell', 'puzzle']);

export const chatSettingsSectionSchema = z.object({
  task: chatTaskSchema.optional(),
  id: contributionId, title: label, targets: z.array(chatTarget).min(1).refine(unique),
  placement: chatSettingsPlacementSchema, order: z.number().int().default(100),
  stateOperation: readOperation, ...extensionReference, profileLink: z.boolean().optional()
}).strict().refine(compatibleTask, 'Incompatible chat task and targets.').refine(singleExtensionReference, 'Declare one console extension reference.');

const draftFieldSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('string'), label, required: z.boolean().optional(), max: z.number().int().positive().max(8000).optional() }).strict(),
  z.object({ type: z.literal('enum'), label, required: z.boolean().optional(),
    enum: z.array(z.object({ value: z.string().min(1).max(160), label }).strict()).min(1).max(100)
      .refine(options => unique(options.map(option => option.value)))}).strict()
]);
export const chatComposerToolSchema = z.object({
  placement: z.enum(['paperclip', 'event']).optional(),
  id: contributionId, label, description: z.string().max(300).optional(), icon: chatComposerIconSchema,
  targets: z.array(chatTarget).min(1).refine(unique), draftKind: z.enum(['text', 'event', 'poll', 'location']),
  fields: z.record(contributionId, draftFieldSchema).refine(fields => Object.keys(fields).length <= 16),
  prepareOperation: readOperation,
  optionsOperation: readOperation.optional()
}).strict();

export const chatComposerOptionsSchema = z.object({
  choices: z.record(contributionId, z.array(z.object({ value: z.string().min(1).max(160), label }).strict()).max(100)
    .refine(options => unique(options.map(option => option.value)))),
  defaults: z.record(contributionId, z.string().max(8000)).optional()
}).strict();

export const chatSettingsSummarySchema = z.object({
  summary: z.string().trim().min(1).max(200).optional(),
  rows: z.array(z.object({ label, value: z.string().trim().min(1).max(1000), hint: z.string().max(500).optional() }).strict()).max(32)
}).strict();

export const chatComposerDraftResultSchema = z.object({
  draft: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('text'), text: z.string().min(1).max(8000) }).strict(),
    z.object({ kind: z.literal('poll'), question: z.string().trim().min(1).max(1000),
      options: z.array(z.string().trim().min(1).max(100)).min(2).max(12).refine(unique), multipleAnswers: z.boolean().optional() }).strict(),
    z.object({ kind: z.literal('event'), title: z.string().trim().min(1).max(1000), startsAt: z.string().datetime({ offset: true }),
      endsAt: z.string().datetime({ offset: true }).optional(), description: z.string().max(5000).optional(), location: z.string().max(1000).optional() }).strict(),
    z.object({ kind: z.literal('location'), latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180), name: z.string().max(200).optional() }).strict()
  ]),
  note: z.string().max(500).optional()
}).strict().refine(({draft}) => draft.kind !== 'event' || !draft.endsAt || Date.parse(draft.endsAt) > Date.parse(draft.startsAt),
  'An event must end after it starts.');

export type ChatSettingsSection = z.input<typeof chatSettingsSectionSchema>;
export type ChatSettingsSummary = z.infer<typeof chatSettingsSummarySchema>;
export type ChatComposerTool = z.input<typeof chatComposerToolSchema>;
export type ChatComposerOptions = z.infer<typeof chatComposerOptionsSchema>;
export type ChatComposerDraftResult = z.infer<typeof chatComposerDraftResultSchema>;

/** A placement reuses a subset of a package's registered controls and tools.
 * The host owns the layout, context, access checks and execution. */
export const chatPanelSchema = z.object({
  task: chatTaskSchema.optional(),
  id: contributionId, title: label, targets: z.array(chatTarget).min(1).refine(unique),
  inherit: z.boolean().optional(),
  placement: z.enum(['profile', 'members', 'permissions', 'groups', 'media', 'technical', 'contact',
    'requests', 'member', 'chat-menu', 'poll', 'events', 'polls', 'news']),
  order: z.number().int().default(100),
  paths: z.array(z.string().min(1).max(200)).max(80).refine(unique).default([]),
  ...extensionReference,
  panelIds: z.array(contributionId).max(16).refine(unique).default([]),
  /** A dependent setting is shown only while its companion switch is enabled. */
  visibleWhen: z.array(z.object({ path: z.string().min(1), enabledBy: z.string().min(1) }).strict()).max(80).optional(),
  /** Optional read operation deciding applicability, e.g. a designated delivery chat. */
  availableOperation: readOperation.optional(),
  /** Returns an exact object reference for a selected provider message. */
  messageOperation: readOperation.optional()
}).strict().refine(compatibleTask, 'Incompatible chat task and targets.').refine(singleExtensionReference, 'Declare one console extension reference.');
export type ChatPanel = z.output<typeof chatPanelSchema>;

/** Directory providers classify the supplied current children. Membership and navigation stay with the host. */
export const communityDirectorySchema = z.object({ stateOperation: readOperation }).strict();
export const communityDirectoryResultSchema = z.object({
  sections: z.array(z.object({
    id: z.string().regex(/^[a-zA-Z0-9._:-]{1,200}$/), label, labelPt: label.optional(), order: z.number().int().nonnegative().optional(),
    chatIds: z.array(z.string().min(1).max(200)).max(1000)
  }).strict()).max(64)
}).strict().refine(value => unique(value.sections.map(section => section.id)));
export type CommunityDirectoryResult = z.infer<typeof communityDirectoryResultSchema>;
