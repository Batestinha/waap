import type { WhatsAppTextSurface } from './text-surfaces';
import type { TemplateConditionVariable, TemplateMentionCapabilities } from './templates-v2';

export type ConfigRestartRequirement = 'NO_RESTART' | 'RUNTIME_RESTART' | 'PLATFORM_RESTART';

export type ControlPlane =
  | 'compose-bootstrap'
  | 'container-runtime'
  | 'db-runtime-binding-config'
  | 'db-runtime-setting'
  | 'db-bot-setting'
  | 'db-domain-state'
  | 'plugin-scope-config'
  | 'runtime-bridge-action'
  | 'docker-lifecycle-action'
  | 'internal';

export type ControlVisibility = 'host' | 'bot_admin' | 'group_admin' | 'developer' | 'internal';

export type ControlStorage =
  | { kind: 'compose-env'; key: string }
  | { kind: 'runtime-binding-config'; key: string }
  | { kind: 'runtime-setting'; key: string; path: string }
  | { kind: 'bot-setting'; key: string }
  | { kind: 'plugin-scope-config'; pluginId: string; path: string }
  | { kind: 'message-catalog'; namespace: string; pluginId?: string | undefined }
  | { kind: 'domain'; entity: string; path?: string | undefined }
  | { kind: 'action'; actionId: string }
  | { kind: 'internal'; reason: string };

export interface SchemaEnumOption {
  value: string;
  label: string;
}

export interface ControlSchemaMetadata {
  label?: string | undefined;
  nullable?: boolean | undefined;
  type: 'string' | 'number' | 'boolean' | 'array' | 'object' | 'enum' | 'secret';
  enum?: SchemaEnumOption[] | undefined;
  format?: 'url' | 'path' | 'phone' | 'json' | 'token' | 'timezone' | undefined;
  unit?: 'port' | 'milliseconds' | 'seconds' | 'minutes' | 'days' | 'bytes' | 'items' | undefined;
  min?: number | undefined;
  max?: number | undefined;
  required?: boolean | undefined;
  properties?: Record<string, ControlSchemaMetadata> | undefined;
  items?: ControlSchemaMetadata | undefined;
}

export interface PluginSettingsSection { id: string; title: string; controlIds: string[]; }
export interface PluginTextPlacement {
  sectionId: string;
  controlId?: string | undefined;
  slotId?: string | undefined;
  groupId: string;
  groupLabel: string;
}
export interface PluginTextDefinition {
  key: string; label: string; topic: string; destination: string; order: number; variables: string[];
  placement?: PluginTextPlacement | undefined;
}
export interface ControlUiHint {
  settingsPath?: string | undefined;
  textDefinitions?: PluginTextDefinition[] | undefined;
  builderTextSlots?: string[] | undefined;
  widget:
    | 'toggle'
    | 'text'
    | 'secret'
    | 'url'
    | 'port'
    | 'path'
    | 'tags'
    | 'select'
    | 'segmented'
    | 'number'
    | 'duration'
    | 'json'
    | 'builder'
    | 'localized-text'
    | 'entity-picker'
    | 'action';
  label?: string | undefined;
  helpText?: string | undefined;
  placeholder?: string | undefined;
  affectedService?: string | undefined;
  options?: SchemaEnumOption[] | undefined;
  builderId?: string | undefined;
  builderTemplateDialect?: 'conditional-values-v2' | undefined;
  builderTemplateMentions?: TemplateMentionCapabilities | undefined;
  builderEndpoints?: Record<string, string> | undefined;
  hideWhenBuilderMounted?: boolean | undefined;
  dynamicOptions?: ControlDynamicOptionsHint | undefined;
  defaultSource?: 'community-announcement-group' | undefined;
  templateVariables?: ControlTemplateVariable[] | undefined;
  templateDialect?: 'token-substitution-v1' | 'conditional-presence-v1' | 'conditional-values-v2' | undefined;
  templateMentions?: TemplateMentionCapabilities | undefined;
  templateDefaultFragment?: boolean | undefined;
  templateActivation?: 'always' | 'when-used' | 'when-condition-used' | undefined;
  templateConditionVariables?: ControlTemplateVariable[] | undefined;
  templateEmptyResult?: 'reject' | 'suppress' | undefined;
  multiline?: boolean | undefined;
  /** Core API 0.3.73: where the text goes in WhatsApp; the console counts its rendered preview against that limit. */
  textSurface?: WhatsAppTextSurface | undefined;
  /** Core API 0.3.73: other plugins' text variable sets this text offers (integration-text.ts), e.g. `official.weather.forecast`. */
  templateIntegrationSets?: string[] | undefined;
  /**
   * Core API 0.3.103: other plugins this setting works with (plugin-requires.ts), each one of the plugin's declared
   * dependencies or integrations. Drawn "Needs …", and greyed out while one is missing or off in the Bot Profile.
   */
  requires?: string[] | undefined;
}

export interface ControlTemplateVariable extends TemplateConditionVariable {}

export interface ControlDynamicOptionsHint {
  source: 'command-inventory' | 'command-families' | 'workspace-capabilities';
  filter?: {
    newcomerGuideEligible?: boolean | undefined;
    includeDangerous?: boolean | undefined;
  } | undefined;
}

export interface ConfirmationMetadata {
  required: boolean;
  phrase?: string | undefined;
  message?: string | undefined;
}

export interface SensitivityMetadata {
  sensitive: boolean;
  redact: 'none' | 'configured-state' | 'partial' | 'full';
}

export interface ControlDescriptor {
  id: string;
  label: string;
  description: string;
  plane: ControlPlane;
  domain: string;
  section: string;
  order: number;
  visibility: ControlVisibility;
  configurable: boolean;
  storage: ControlStorage;
  schema: ControlSchemaMetadata;
  ui: ControlUiHint;
  defaultValue?: unknown;
  restartRequirement: ConfigRestartRequirement | 'NO_RESTART' | 'RUNTIME_RESTART' | 'PLATFORM_RESTART';
  permission?: string | undefined;
  dangerous: boolean;
  confirmation?: ConfirmationMetadata | undefined;
  sensitivity: SensitivityMetadata;
  auditAction?: string | undefined;
  auditExemptReason?: string | undefined;
  relatedCommandIds: string[];
  relatedActionIds: string[];
  internalReason?: string | undefined;
}

export interface ActionDescriptor {
  id: string;
  label: string;
  description: string;
  plane: ControlPlane;
  domain: string;
  section: string;
  order: number;
  visibility: ControlVisibility;
  inputSchema: ControlSchemaMetadata;
  defaultInput?: Record<string, unknown> | undefined;
  ui: ControlUiHint;
  permission?: string | undefined;
  dangerous: boolean;
  confirmation?: ConfirmationMetadata | undefined;
  auditAction?: string | undefined;
  auditExemptReason?: string | undefined;
  relatedCommandIds: string[];
  runtimeBridgeRequired: boolean;
  requiresReauth?: boolean | undefined;
  composeCommand?: string[] | undefined;
}

export interface ControlValueResponse {
  descriptor: ControlDescriptor;
  effectiveValue: unknown;
  defaultValue?: unknown;
  dynamicOptions?: ControlValueOption[] | undefined;
  source: 'env' | 'db' | 'default' | 'mixed' | 'internal';
  envFallback?: unknown;
  dbOverride?: unknown;
  pendingValue?: unknown;
  restartRequirement: ControlDescriptor['restartRequirement'];
  redacted: boolean;
  validationWarnings: string[];
  lastChanged?: {
    updatedAt?: string | undefined;
    importedFromEnvAt?: string | undefined;
  } | undefined;
}

export interface ControlValueOption {
  value: string;
  label: string;
  reference?: string | undefined;
  searchText?: string | undefined;
  disabled?: boolean | undefined;
}

export interface CatalogResponse {
  generatedAt: string;
  planes: ControlPlane[];
  controls: ControlDescriptor[];
  actions: ActionDescriptor[];
}

export interface ControlReadContext {
  runtimeBindingId?: string | undefined;
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId?: string | undefined;
}

export interface PatchControlInput {
  /** Save source wording and its automatically translated variants together. */
  translateFromSource?: boolean | undefined;
  /** Correct the original language of an authored localized template. */
  sourceLocale?: string | undefined;
  /** Segments relative to this control; dots in message keys remain literal. */
  fieldPath?: Array<string | number> | undefined;
  fieldGuards?: Array<{ path: Array<string | number>; expectedValue: string }> | undefined;
  expectedValue?: unknown;
  value?: unknown;
  clear?: boolean | undefined;
  confirm?: boolean | undefined;
  runtimeBindingId?: string | undefined;
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId?: string | undefined;
}

export interface ControlPatchMutationResult {
  control: ControlValueResponse;
  changed: boolean;
  auditContext: {
    clear: boolean;
    runtimeBindingId?: string | undefined;
    unitId?: string | undefined;
    profileId?: string | undefined;
    /** @deprecated Use unitId for data and profileId for settings. */
    scopeId?: string | undefined;
  };
}
