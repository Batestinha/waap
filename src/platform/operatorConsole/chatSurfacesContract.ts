/**
 * Plugin surfaces in the Chats composer (release R2, USER 12-11). Plugins ship no UI: they declare what they offer and
 * the host draws it in fixed forms, with the plugin's name on everything it adds.
 * - chatList: badges, a "retired" state and nesting under a former community (InboxAnnotation in crewInboxContract).
 * - composerTools: a host-drawn form whose result is a draft for the message box. The host never sends by itself.
 * - settingsSections: summary rows in Settings, inside a native page or in the Plugins block.
 */
export { taskTitle, taskDestination } from '../../../packages/plugin-sdk/src/chat-tasks';
import type { ChatTask } from '../../../packages/plugin-sdk/src/chat-tasks';
import type { ControlSchemaMetadata } from '../../../packages/plugin-sdk/src/controls-types';

export const COMPOSER_TOOL_ICONS = ['calendar', 'cloud-sun', 'newspaper', 'list-checks', 'map-pin', 'sparkles', 'file-text', 'bell', 'puzzle'] as const;
export type ComposerToolIcon = typeof COMPOSER_TOOL_ICONS[number];

/** What a composer tool hands back. Each kind maps onto one of the message box's own kinds. */
export type ComposerDraft =
  | { kind: 'text'; text: string }
  | { kind: 'poll'; question: string; options: string[]; multipleAnswers?: boolean }
  | { kind: 'event'; title: string; startsAt: string; endsAt?: string; description?: string; location?: string }
  | { kind: 'location'; latitude: number; longitude: number; name?: string };

export interface ChatSurfacePlugin { pluginId: string; pluginName: string }

export interface ChatSurfaceComposerTool extends ChatSurfacePlugin {
  id: string;
  label: string;
  description?: string;
  icon: ComposerToolIcon;
  /** The form the host draws, as plugin settings controls are drawn. An empty object means no questions. */
  input: ControlSchemaMetadata;
  contextKey?: string;
  contextChoices?: Array<{ key: string; label: string }>;
  placement?: 'paperclip' | 'event';
  draftKind?: ComposerDraft['kind'];
  hasOptions?: boolean;
  defaults?: Record<string, unknown>;
}

/** Native Settings pages a plugin section may join (their ids in Settings); 'own' puts it in the Plugins block. */
export const SETTINGS_PLACEMENTS = ['profile', 'members', 'permissions', 'invite', 'chat-settings', 'contact', 'own'] as const;
export type SettingsPlacement = typeof SETTINGS_PLACEMENTS[number];

export interface ChatSurfaceSettingsSection extends ChatSurfacePlugin {
  task?: ChatTask;
  id: string;
  title: string;
  description?: string;
  placement: SettingsPlacement;
  order: number;
  rows: Array<{ label: string; value: string; hint?: string | undefined }>;
  href?: string;
  summary?: string;
  detail?: { pluginId: string; sectionId: string; contextKey: string };
  contextChoices?: Array<{ key: string; label: string; links: Array<{ label: string; href: string }> }>;
  /** Links to the plugin's own console extension or the Bot Profile where its settings are changed. */
  links?: Array<{ label: string; href: string }>;
}

/** GET /api/v1/operator-console/chat-surfaces?runtimeBindingId&chatId: what the Send-as bot's profile turns on here. */
export interface ChatPlacement extends ChatSurfacePlugin {
  task?: ChatTask;
  id: string;
  title: string;
  placement: import('../../../packages/plugin-sdk/src/operator-console-tools').ChatPanel['placement'];
  order: number;
  controlIds: string[];
  extensionId?: string;
  toolId?: string;
  panelIds: string[];
  stateOperation?: string;
  messageLookup?: boolean;
  inherit?: boolean;
  visibleWhen?: Array<{ path: string; enabledBy: string }>;
  contexts: Array<{ key: string; label: string; profileId: string; target: 'group' | 'community' | 'person'; parentChatId?: string }>;
  preferredKey?: string;
}

/** Older workspace panels joined Technical details before the task registry existed.
 * Preserve their original placement for links and prefer explicit tasks on newer packages. */
export function panelTask(slot: { id: string; placement: string; task?: ChatTask | undefined }): { task?: ChatTask } {
  if (slot.task) return { task: slot.task };
  return slot.placement === 'technical' && slot.id === 'workspace' ? { task: 'workspace' } : {};
}

export interface ChatSurfaces {
  panels?: ChatPlacement[];
  chatId: string;
  runtimeBindingId: string;
  profileId: string | null;
  composerTools: ChatSurfaceComposerTool[];
  settingsSections: ChatSurfaceSettingsSection[];
}

/** POST /api/v1/operator-console/chat-surfaces/draft */
export interface ComposerDraftRequest { runtimeBindingId: string; chatId: string; pluginId: string; toolId: string; contextKey?: string; input: Record<string, unknown> }
export interface ComposerDraftResult { draft: ComposerDraft; note?: string }
