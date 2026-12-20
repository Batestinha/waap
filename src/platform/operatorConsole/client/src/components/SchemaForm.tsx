import { headerLabel } from './headerLabel';
import {
  Field, AdwaitaPreferencesGroup, Alert, Button, Card, Form, Input, InputNumber, PreferenceField, ComboBox,
  Space, Switch, Tooltip, dialogs, BodyText,
} from "#ui";
import { RequirementScope, RequirementScopeProvider, RequiresGate } from './PluginRequirements';
import { isLocalizedText } from '../../../../../../packages/plugin-sdk/src/configuration';
import { WHATSAPP_TEXT_SURFACES, whatsAppTextLength } from '../../../../../../packages/plugin-sdk/src/text-surfaces';
import { TranslationPreview } from './ConfiguredTextContext';
import { TemplateMentionScopeContext } from './TemplateMentionEditor';
import { useRowKeys } from './rowKeys';
import { queueControlMutation } from '../api/controlMutations';
import type { ReactElement, ReactNode } from 'react';
import { Fragment, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ComboBoxProps } from '#ui';

import { ArrowDown, ArrowUp, CircleHelp } from "./ActionSymbols";
import { Plus, Trash2 } from "#ui/icons";
import type { ControlSchemaMetadata, ControlUiHint, ControlValueOption, ControlValueResponse } from '../types';
import { api, errorMessage } from '../api/client';
import { useOperatorDraftActivity } from '../app/editActivity';
import { BuilderTokenTemplateInput } from './GuidedBuilder';
import { sentenceCase } from './modern';
import { PreferenceSession, usePreferenceDraft } from './PreferenceSession';

export function SchemaForm(props: {
  controls: ControlValueResponse[];
  runtimeBindingId?: string;
  profileId?: string;
  onChanged: () => void;
  onSaved?: ((control: ControlValueResponse) => void) | undefined;
  onMessage: (type: 'success' | 'warning' | 'error', message: string) => void;
  showSectionTitles?: boolean | undefined;
  preferenceRows?: boolean | undefined;
  sectionOrder?: 'alphabetical' | 'control' | undefined;
  renderAfterControl?: (control: ControlValueResponse) => ReactNode;
}): ReactElement {
  const boxed = props.preferenceRows;
  const requirementScope = useContext(RequirementScope);
  const visible = useMemo(() => props.controls
    .filter((control) => control.descriptor.visibility !== 'internal')
    .sort((left, right) => props.sectionOrder === 'control'
      ? left.descriptor.order - right.descriptor.order || left.descriptor.section.localeCompare(right.descriptor.section)
      : left.descriptor.section.localeCompare(right.descriptor.section) || left.descriptor.order - right.descriptor.order), [props.controls, props.sectionOrder]);

  if (!visible.length) {
    return <Alert tone="info" withIcon title="No configurable controls are registered for this page." />;
  }

  const sections = new Map<string, ControlValueResponse[]>();
  for (const control of visible) {
    const rows = sections.get(control.descriptor.section) ?? [];
    rows.push(control);
    sections.set(control.descriptor.section, rows);
  }

  const form = (
    <Space direction="vertical" size="large" className="full-width" data-ui={boxed ? 'adwaita-preferences-page' : 'space'}>
      {[...sections.entries()].map(([section, controls]) => {
        const title = props.showSectionTitles !== false ? <>{sentenceCase(section)}</> : null;
        const fields = controls.map((control) => (
          <Fragment key={control.descriptor.id}>
            {control.descriptor.ui.widget === 'builder' && props.renderAfterControl ? null : <RequiresGate requires={control.descriptor.ui.requires}><ControlField
              control={control}
              onChanged={props.onChanged}
              onSaved={props.onSaved}
              preferenceRow={props.preferenceRows}
              onMessage={props.onMessage}
              {...(props.runtimeBindingId ? { runtimeBindingId: props.runtimeBindingId } : {})}
              {...(props.profileId ? { profileId: props.profileId } : {})}
            /></RequiresGate>}
            {props.renderAfterControl?.(control)}
          </Fragment>
        ));
        return boxed ? <AdwaitaPreferencesGroup key={section} title={title}>{fields}</AdwaitaPreferencesGroup> :
          <section key={section} data-roving-list={props.preferenceRows || undefined}>
            {title ? <h3 className="schema-form-section-title" data-ui={props.preferenceRows ? "preference-section-title" : undefined}>{title}</h3> : null}
            <Space direction="vertical" size={props.preferenceRows ? 0 : "middle"} className="full-width">{fields}</Space>
          </section>;
      })}
    </Space>
  );
  const session = props.preferenceRows ? <PreferenceSession>{form}</PreferenceSession> : form;
  // Core API 0.3.103: "Needs …" marks read the Bot Profile this form edits, unless a builder host already named one.
  return !requirementScope && props.profileId && props.runtimeBindingId
    ? <RequirementScopeProvider profileId={props.profileId} runtimeBindingId={props.runtimeBindingId} refreshKey={0} onAuthLost={ignoreAuthLost}>{session}</RequirementScopeProvider>
    : session;
}

const ignoreAuthLost = () => undefined;

function ControlField(props: {
  preferenceRow?: boolean | undefined;
  control: ControlValueResponse;
  runtimeBindingId?: string;
  profileId?: string;
  onChanged: () => void;
  onSaved?: ((control: ControlValueResponse) => void) | undefined;
  onMessage: (type: 'success' | 'warning' | 'error', message: string) => void;
}): ReactElement {
  const { descriptor } = props.control;
  const [draft, setDraft] = useState<unknown>(() => controlDraft(props.control));
  const baselineDraft = useRef<unknown>(controlDraft(props.control));
  const confirming = useRef(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [saved, setSaved] = useState(false);
  const [focused, setFocused] = useState(false);
  const dirty = !sameDraftValue(draft, baselineDraft.current);

  useOperatorDraftActivity({ focused, dirty, saving });

  useEffect(() => {
    const nextBaseline = controlDraft(props.control);
    const previousBaseline = baselineDraft.current;
    baselineDraft.current = nextBaseline;
    setDraft((current: unknown) => {
      if (sameDraftValue(current, previousBaseline) || sameDraftValue(current, nextBaseline)) {
        return nextBaseline;
      }
      return current;
    });
  }, [props.control]);

  const save = async (value: unknown = draft) => {
    if (!descriptor.configurable || saving || confirming.current || sameDraftValue(value, baselineDraft.current)) {
      return;
    }
    let confirmed = false;
    if (descriptor.dangerous) {
      confirming.current = true;
      const accepted = await new Promise<boolean>(resolve => {
        void dialogs.confirm({ title: `Apply ${descriptor.label}?`, content: descriptor.confirmation?.message, confirm: { label: 'Apply', destructive: true },}).then(resolve);
      });
      confirming.current = false;
      if (!accepted) {
        setDraft(baselineDraft.current);
        return;
      }
      confirmed = true;
    }
    if (props.control.redacted && typeof value === 'string' && !value.trim()) {
      return;
    }
    setSaving(true);
    setSaveError('');
    try {
      const savedControl = await queueControlMutation(props.runtimeBindingId, () => api<ControlValueResponse>(`/api/v1/operator-console/controls/${encodeURIComponent(descriptor.id)}`, {
        method: 'PATCH',
        bodyJson: {
          value: parseControlValue(value, descriptor.schema),
          ...(!props.control.redacted ? { expectedValue: parseControlValue(baselineDraft.current, descriptor.schema) } : {}),
          ...(confirmed ? { confirm: true } : {}),
          ...(props.runtimeBindingId ? { runtimeBindingId: props.runtimeBindingId } : {}),
          ...(props.profileId ? { profileId: props.profileId } : {})
        }
      }));
      const savedDraft = controlDraft(savedControl);
      baselineDraft.current = savedDraft;
      setDraft((current: unknown) => sameDraftValue(current, value) ? savedDraft : current);
      setSaved(true);
      if (pacing) props.onMessage('success', descriptor.label + ' saved');
      props.onSaved?.(savedControl);
      props.onChanged();
    } catch (error) {
      setSaveError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  // The spin buttons update the draft without necessarily blurring the input.
  // Coalesce steps, and leave guarded settings on the explicit confirmation path.
  const [typing, setTyping] = useState(false);
  const pacing = isPacingControl(descriptor.id);
  useEffect(() => {
    if (!pacing || typing || descriptor.dangerous || !dirty || saving || saveError || typeof draft !== 'number') return;
    const timeout = window.setTimeout(() => void save(draft), 600);
    return () => window.clearTimeout(timeout);
  }, [pacing, typing, descriptor.dangerous, draft, dirty, saving, saveError]);

  const fieldId = useId();
  const defaultValue = props.control.defaultValue === undefined ? undefined
    : normalizeForSchema(props.control.defaultValue, descriptor.schema);
  const canDefault = descriptor.configurable && !props.control.redacted && defaultValue !== undefined
    && !sameDraftValue(draft, defaultValue);
  usePreferenceDraft(fieldId, props.preferenceRow === true && descriptor.ui.widget !== 'builder', {
    dirty: descriptor.configurable && dirty,
    busy: saving,
    canDefault,
    apply: () => void save(),
    reset: () => { setDraft(baselineDraft.current); setSaveError(''); },
    defaults: () => { setDraft(defaultValue); setSaveError(''); },
  });

  const disabled = !descriptor.configurable || descriptor.dangerous && saving;
  const help = [
    descriptor.description,
    descriptor.restartRequirement !== 'NO_RESTART' ? `Restart: ${descriptor.restartRequirement}` : '',
    props.control.validationWarnings.join(' ')
  ].filter(Boolean).join(' ');
  // The text below the label already says it: no help icon repeating it.
  const helpText = descriptor.ui.helpText?.trim();
  const tooltip = helpText && !help.includes(helpText) ? helpText : undefined;

  const inline = inlineControl(props.control);
  const stackPreference = !inline || descriptor.schema.type === 'array' || descriptor.ui.widget === 'tags'
    || Boolean(descriptor.ui.templateDialect || descriptor.ui.textSurface);
  const feedback = saveError || (saving ? 'Saving…' : saved && !pacing && !dirty ? 'Saved' : undefined);
  const editor = <div
        data-operator-editor
        className={props.preferenceRow ? "schema-preference-editor" : undefined}
        role={props.preferenceRow ? "group" : undefined}
        aria-label={props.preferenceRow ? descriptor.label : undefined}
        onFocusCapture={event => { setFocused(true); if (pacing) setTyping(event.target instanceof HTMLInputElement); }}
        onBlurCapture={(event) => {
          const nextTarget = event.relatedTarget;
          if (!(nextTarget instanceof Node) || !event.currentTarget.contains(nextTarget)) {
            setFocused(false);
            if (pacing) setTyping(false);
          }
        }}
      >
        <TemplateMentionScopeContext.Provider value={{ runtimeBindingId: props.runtimeBindingId, profileId: props.profileId,
          pluginId: descriptor.storage.kind === 'plugin-profile-config' ? descriptor.storage.pluginId : undefined }}>
          {renderControlInput({ control: props.control, draft, disabled, setDraft, save, compact: props.preferenceRow === true && !stackPreference })}
        </TemplateMentionScopeContext.Provider>
        <span className="sr-only" role="status" aria-atomic="true">
          {!saveError && feedback ? `${descriptor.label}. ${feedback}` : ''}
        </span>
      </div>;
  if (props.preferenceRow) {
    const toggle = descriptor.schema.type === 'boolean' || descriptor.ui.widget === 'toggle';
    const kind = stackPreference ? 'expander' : toggle ? 'switch'
      : descriptor.schema.type === 'number' ? 'spin'
      : ['select', 'segmented', 'entity-picker'].includes(descriptor.ui.widget) || descriptor.schema.type === 'enum' ? 'combo'
      : 'entry';
    return <PreferenceField label={pacing ? headerLabel(descriptor.label) : descriptor.label} help={[help, tooltip].filter(Boolean).join(' ')}
      inline={toggle} fullWidth={stackPreference} kind={kind}
      summary={preferenceSummary(props.control, draft)}
      feedback={feedback ? <BodyText type={saveError ? 'danger' : 'secondary'} role={saveError ? 'alert' : undefined}
        aria-hidden={!saveError || undefined}>{feedback}</BodyText> : null}>
      {editor}
    </PreferenceField>;
  }
  return (
    <Field
      label={<ControlLabel label={descriptor.label} tooltip={tooltip} />}
      className={`schema-form-item${inline ? ' schema-form-item-inline' : ''}`}
      status={saveError ? 'error' : props.control.validationWarnings.length ? 'warning' : ''}
      message={feedback}
      {...(help ? { extra: <BodyText type="secondary">{help}</BodyText> } : {})}
    >
      {editor}
    </Field>
  );
}

function preferenceSummary(control: ControlValueResponse, value: unknown): string {
  const { schema, ui } = control.descriptor;
  if (control.redacted || schema.type === 'secret' || ui.widget === 'secret') return value || control.redacted ? 'Configured' : 'Unset';
  if (schema.type === 'number' && typeof value === 'number') return [value, schema.unit ? unitLabel(schema.unit) : ''].filter(part => part !== '').join(' ');
  if (Array.isArray(value)) return `${value.length} ${value.length === 1 ? 'item' : 'items'}`;
  if (isLocalizedText(value)) return value.$text[value.defaultLocale] || 'Unset';
  if (typeof value !== 'string' || value === '') return value ? 'Configured' : 'Unset';
  return control.dynamicOptions?.find(option => option.value === value)?.label
    ?? (ui.options ?? schema.enum)?.find(option => option.value === value)?.label
    ?? value;
}

/** Short values sit beside their label like a settings row; lists, editors and builders keep the full width. */
function inlineControl(control: ControlValueResponse): boolean {
  const { schema, ui } = control.descriptor;
  if (ui.widget === 'builder' || ui.widget === 'localized-text' || ui.widget === 'json' || ui.multiline) return false;
  // A list of plain values sits beside its label like any other setting; structured values need the width.
  if (schema.type === 'object' || schema.type === 'array' && (schema.items?.type === 'object' || schema.items?.type === 'array') || (schema.type === 'secret' && schema.format === 'json')) return false;
  if (ui.templateVariables?.length || ui.templateMentions) return false;
  return true;
}

function renderControlInput(input: {
  control: ControlValueResponse;
  draft: unknown;
  disabled: boolean;
  setDraft: (value: unknown) => void;
  save: (value?: unknown) => Promise<void>;
  compact: boolean;
}): ReactElement {
  const descriptor = input.control.descriptor;
  if (descriptor.ui.widget === 'localized-text' && isLocalizedText(input.draft)) {
    const value = input.draft;
    const ui = descriptor.ui;
    const update = (text: string) => ({ ...value, $text: { ...value.$text, [value.defaultLocale]: text } });
    return <Space direction="vertical" className="full-width">
      <BuilderTokenTemplateInput label={descriptor.label} value={value.$text[value.defaultLocale] ?? ''}
        variables={ui.templateVariables ?? []} conditionVariables={ui.templateConditionVariables} templateDialect={ui.templateDialect}
        mentions={ui.templateMentions} mentionSupport={Boolean(ui.templateMentions)} templateActivation={ui.templateActivation}
        surface={ui.textSurface} integrationSets={ui.templateIntegrationSets}
        disabled={input.disabled} multiline onChange={text => input.setDraft(update(text))} onCommit={text => void input.save(update(text))} />
      <TranslationPreview values={value.$text} source={value.defaultLocale} communityLocale={Object.keys(value.$text).find(locale => locale !== value.defaultLocale) ?? value.defaultLocale} />
    </Space>;
  }
  if (descriptor.ui.widget === 'builder') {
    return <Alert tone="info" withIcon title="This setting is edited through a dedicated builder." />;
  }
  return (
    <SchemaValueInput
      label={descriptor.label}
      displaySeconds={input.compact && descriptor.schema.unit === 'milliseconds' && isPacingControl(descriptor.id)}
      schema={descriptor.schema}
      ui={descriptor.ui}
      value={input.draft}
      disabled={Boolean(input.disabled)}
      redacted={input.control.redacted}
      stringOptions={input.control.dynamicOptions}
      compact={input.compact}
      onChange={input.setDraft}
      onCommit={(value) => void input.save(value)}
    />
  );
}

function ControlLabel(props: { label: string; tooltip?: string | undefined }): ReactElement {
  if (!props.tooltip) {
    return <span>{props.label}</span>;
  }
  return (
    <Space size={4} className="schema-form-label">
      <span>{props.label}</span>
      <Tooltip title={props.tooltip}>
        <span className="schema-form-help-icon" tabIndex={0} aria-label={`Help: ${props.tooltip}`}>
          <CircleHelp size={14} />
        </span>
      </Tooltip>
    </Space>
  );
}

export function SchemaValueInput(props: {
  label?: string | undefined;
  schema: ControlSchemaMetadata;
  ui?: ControlUiHint | undefined;
  value: unknown;
  disabled?: boolean | undefined;
  redacted?: boolean | undefined;
  autoCommitStringLists?: boolean | undefined;
  stringOptions?: ControlValueOption[] | undefined;
  displaySeconds?: boolean | undefined;
  stringOptionsByPath?: Record<string, Array<{ value: string; label: string }>> | undefined;
  path?: string[] | undefined;
  compact?: boolean | undefined;
  onChange: (value: unknown) => void;
  onCommit: (value: unknown) => void;
}): ReactElement {
  const label = props.label ?? props.ui?.label ?? props.schema.label;
  const options = props.ui?.options ?? props.schema.enum ?? timezoneOptionsForSchema(props.schema);
  const stringOptions = props.stringOptions ?? props.stringOptionsByPath?.[(props.path ?? []).join('.')];
  if (props.schema.type === 'secret' && props.schema.format === 'json') {
    return (
      <StringListInput
        ariaLabel={label}
        value={jsonStringArray(props.value)}
        disabled={Boolean(props.disabled)}
        placeholder={props.redacted ? 'Replace saved values' : 'Add values'}
        options={stringOptions}
        autoCommit={props.autoCommitStringLists}
        onChange={(value) => props.onChange(value)}
        onCommit={(value) => props.onCommit(value)}
      />
    );
  }
  if (props.schema.type === 'array' || props.ui?.widget === 'tags') {
    if (props.ui?.widget === 'tags' || ((props.schema.items?.type === 'string' || !props.schema.items) && !props.ui?.multiline)) {
      return (
        <StringListInput
          ariaLabel={label}
          value={arrayDraft(props.value).map(String)}
          optionsOnly={props.ui?.widget === 'entity-picker'}
          disabled={Boolean(props.disabled)}
          options={stringOptions}
          autoCommit={props.autoCommitStringLists}
          onChange={(value) => props.onChange(value)}
          onCommit={(value) => props.onCommit(value)}
        />
      );
    }
    return (
      <ArrayInput
        schema={props.schema}
        ui={props.ui}
        value={arrayDraft(props.value)}
        disabled={Boolean(props.disabled)}
        stringOptionsByPath={props.stringOptionsByPath}
        path={props.path ?? []}
        autoCommitStringLists={props.autoCommitStringLists}
        onChange={props.onChange}
        onCommit={props.onCommit}
      />
    );
  }
  if (props.schema.type === 'object') {
    return (
      <ObjectInput
        schema={props.schema}
        value={recordDraft(props.value)}
        disabled={Boolean(props.disabled)}
        stringOptionsByPath={props.stringOptionsByPath}
        path={props.path ?? []}
        autoCommitStringLists={props.autoCommitStringLists}
        onChange={props.onChange}
        onCommit={props.onCommit}
      />
    );
  }
  if (props.schema.type === 'boolean' || props.ui?.widget === 'toggle') {
    return (
      <Switch
        aria-label={label}
        disabled={Boolean(props.disabled)}
        checked={props.value === true || props.value === 'true'}
        onChange={(checked) => {
          props.onChange(checked);
          props.onCommit(checked);
        }}
      />
    );
  }
  if (props.ui?.widget === 'select' || props.ui?.widget === 'segmented' || props.schema.type === 'enum') {
    return (
      <ComboBox
        aria-label={label}
        disabled={Boolean(props.disabled)}
        value={props.value === '' ? undefined : String(props.value)}
        placeholder="Unset"
        searchable={options.length > 8}
        searchField="label"
        // Never wider than its column: a narrow grid cell must not push the select into its neighbour.
        style={{ minWidth: 'min(260px, 100%)', width: '100%', maxWidth: 480 }}
        options={options.map((option) => ({ value: option.value, label: option.label }))}
        onChange={(value) => {
          props.onChange(value);
          props.onCommit(value);
        }}
      />
    );
  }
  if ((props.ui?.widget === 'entity-picker' || stringOptions !== undefined) && props.schema.type === 'string') {
    const current = String(props.value ?? '').trim();
    const values = current ? [current] : [];
    return (
      <StringListInput
        ariaLabel={label}
        value={values}
        disabled={Boolean(props.disabled)}
        optionsOnly
        allowClear
        maxCount={1}
        options={stringOptionsWithCurrent(stringOptions, current)}
        placeholder={props.ui?.placeholder ?? `Select ${(props.ui?.label ?? props.schema.label)?.toLowerCase() ?? 'item'}`}
        onChange={(value) => props.onChange(value[0] ?? '')}
        onCommit={(value) => props.onCommit(value[0] ?? '')}
      />
    );
  }
  if (props.schema.type === 'number' || props.ui?.widget === 'number' || props.ui?.widget === 'port' || props.ui?.widget === 'duration') {
    const scale = props.displaySeconds ? 1000 : 1;
    return (
      <InputNumber
        aria-label={label}
        style={props.compact && !props.schema.unit ? { width: 'min(100%, 14rem)' } : undefined}
        disabled={Boolean(props.disabled)}
        value={props.value == null ? null : Number(props.value) / scale}
        onChange={value => props.onChange(value == null || scale === 1 ? value : Math.round(Number(value) * scale))}
        onBlur={() => props.onCommit(props.value)}
        {...(props.displaySeconds ? { precision: 3, step: 0.1 } : {})}
        {...(props.schema.unit ? { trailingAddon: props.displaySeconds ? 'seconds' : unitLabel(props.schema.unit) } : {})}
        {...(props.schema.min !== undefined ? { min: props.schema.min / scale } : {})}
        {...(props.schema.max !== undefined ? { max: props.schema.max / scale } : {})}
      />
    );
  }
  if (
    props.schema.type === 'string'
    && (props.ui?.templateVariables?.length || props.ui?.templateDialect)
  ) {
    return (
      <BuilderTokenTemplateInput
        label={label ?? 'Message template'}
        value={String(props.value ?? '')}
        variables={props.ui.templateVariables ?? []}
        templateDialect={props.ui.templateDialect}
        mentions={props.ui.templateMentions}
        allowDefault={props.ui.templateDefaultFragment}
        defaultSource={props.ui.templateDefaultFragment ? props.ui.placeholder : undefined}
        conditionVariables={props.ui.templateDialect === 'conditional-presence-v1' || props.ui.templateDialect === 'conditional-values-v2'
          ? props.ui.templateConditionVariables
          : undefined}
        templateActivation={props.ui.templateActivation}
        emptyResult={props.ui.templateEmptyResult}
        multiline={props.ui.multiline}
        disabled={props.disabled}
        maxLength={props.schema.max}
        surface={props.ui.textSurface}
        integrationSets={props.ui.templateIntegrationSets}
        placeholder={props.redacted ? 'Replace saved value' : props.ui.placeholder}
        onChange={props.onChange}
        onCommit={props.onCommit}
      />
    );
  }
  return (
    <Input
      aria-label={label}
      style={props.compact ? { width: 'min(100%, 24rem)' } : undefined}
      disabled={Boolean(props.disabled)}
      value={String(props.value ?? '')}
      onChange={(event) => props.onChange(event.target.value)}
      onBlur={() => props.onCommit(props.value)}
      {...(props.schema.type === 'secret' || props.ui?.widget === 'secret' ? { type: 'password' } : {})}
      {...(props.ui?.textSurface ? { showCount: true, count: {
        max: WHATSAPP_TEXT_SURFACES[props.ui.textSurface].maxCodepoints, strategy: (text: string) => whatsAppTextLength(text)
      } } : {})}
      placeholder={props.redacted ? 'Replace saved value' : props.ui?.placeholder}
    />
  );
}

export function isPacingControl(id: string) {
  return /^runtime[.]transport[.](groupControlGovernor|privateMessageSafety)[.]/.test(id);
}

function unitLabel(unit: NonNullable<ControlSchemaMetadata['unit']>): string {
  switch (unit) {
    case 'milliseconds':
      return 'ms';
    case 'seconds':
      return 'seconds';
    case 'minutes':
      return 'minutes';
    case 'days':
      return 'days';
    case 'bytes':
      return 'bytes';
    case 'items':
      return 'items';
    case 'port':
      return 'port';
    default:
      return unit;
  }
}

function stringOptionsWithCurrent(
  options: ControlValueOption[] | undefined,
  current: string
): ControlValueOption[] | undefined {
  if (!current) {
    return options;
  }
  if (options?.some((option) => option.value === current)) {
    return options;
  }
  return [
    ...(options ?? []),
    {
      value: current,
      label: current,
      reference: 'Current value'
    }
  ];
}

function timezoneOptionsForSchema(schema: ControlSchemaMetadata): Array<{ value: string; label: string }> {
  if (schema.format !== 'timezone') {
    return [];
  }
  const supportedValuesOf = (Intl as typeof Intl & {
    supportedValuesOf?: (key: string) => string[];
  }).supportedValuesOf;
  const supported = supportedValuesOf ? supportedValuesOf('timeZone') : [];
  const values = uniqueStrings(['UTC', ...supported]).sort((left, right) => {
    if (left === 'UTC') return -1;
    if (right === 'UTC') return 1;
    return left.localeCompare(right);
  });
  return values.map((value) => ({ value, label: value }));
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.filter((value) => value.trim()))];
}

export interface StringListInputOption {
  value: string;
  label: ReactNode;
  reference?: string | undefined;
  searchText?: string | undefined;
  disabled?: boolean | undefined;
}

export function StringListInput(props: {
  ariaLabel?: string | undefined;
  id?: string | undefined;
  value?: string[] | undefined;
  disabled?: boolean | undefined;
  placeholder?: string | undefined;
  options?: StringListInputOption[] | undefined;
  optionsOnly?: boolean | undefined;
  allowClear?: boolean | undefined;
  loading?: boolean | undefined;
  className?: string | undefined;
  maxCount?: number | undefined;
  separators?: string[] | undefined;
  optionRender?: ComboBoxProps<string[]>['renderOption'] | undefined;
  autoCommit?: boolean | undefined;
  onChange?: ((value: string[]) => void) | undefined;
  onCommit?: ((value: string[]) => void) | undefined;
}): ReactElement {
  const className = ['full-width', props.className].filter(Boolean).join(' ');
  const options = props.options?.map((option) => ({
    value: option.value,
    label: option.label,
    ...(option.reference ? { reference: option.reference } : {}),
    searchText: [option.value, typeof option.label === 'string' ? option.label : '', option.reference, option.searchText].filter(Boolean).join(' '),
    ...(option.disabled !== undefined ? { disabled: option.disabled } : {})
  }));
  return (
    <ComboBox multiple allowCustomValues={!props.optionsOnly}
      {...(props.id !== undefined ? { id: props.id } : {})}
      aria-label={props.ariaLabel}
      disabled={Boolean(props.disabled)}
      value={props.value ?? []}
      clearable={props.allowClear}
      {...(props.loading !== undefined ? { loading: props.loading } : {})}
      {...(options ? { options } : {})}
      selectionLimit={props.maxCount}
      searchable
      searchField="searchText"
      separators={props.optionsOnly ? undefined : props.separators ?? [',', '\n']}
      placeholder={props.placeholder ?? 'Add values'}
      className={className}
      renderOption={props.optionRender ?? defaultStringListOptionRender}
      onChange={(value) => {
        const next = value.map((item) => item.trim()).filter(Boolean);
        props.onChange?.(next);
        if (props.autoCommit !== false) {
          props.onCommit?.(next);
        }
      }}
    />
  );
}

const defaultStringListOptionRender: NonNullable<ComboBoxProps<string[]>['renderOption']> = (option) => {
  const data = option.data as Partial<StringListInputOption> | undefined;
  const label = data?.label ?? option.label;
  const reference = data?.reference?.trim();
  if (!reference || reference === label) {
    return label;
  }
  return (
    <Space direction="vertical" size={0} className="string-list-option">
      <BodyText>{label}</BodyText>
      <BodyText type="secondary">{reference}</BodyText>
    </Space>
  );
};

function ArrayInput(props: {
  schema: ControlSchemaMetadata;
  ui?: ControlUiHint | undefined;
  value: unknown[];
  disabled?: boolean | undefined;
  stringOptionsByPath?: Record<string, Array<{ value: string; label: string }>> | undefined;
  path: string[];
  autoCommitStringLists?: boolean | undefined;
  onChange: (value: unknown[]) => void;
  onCommit: (value: unknown[]) => void;
}): ReactElement {
  const itemSchema = props.schema.items ?? { type: 'string' as const };
  const requiredFields = Object.entries(itemSchema.properties ?? {}).filter(([, field]) => field.required);
  const complete = (row: unknown) => requiredFields.every(([key]) =>
    row !== null && typeof row === 'object' && String(Reflect.get(row, key) ?? '').trim().length > 0);
  const move = (index: number, offset: number) => {
    const next = [...props.value];
    const [entry] = next.splice(index, 1);
    next.splice(index + offset, 0, entry);
    props.onChange(next);
    if (next.every(complete)) props.onCommit(next);
  };
  const update = (index: number, value: unknown, commit = false) => {
    const next = props.value.map((entry, entryIndex) => entryIndex === index ? value : entry);
    props.onChange(next);
    if (commit && next.every(complete)) props.onCommit(next);
  };
  const add = () => {
    const next = [...props.value, defaultForSchema(itemSchema)];
    props.onChange(next);
    if (next.every(complete)) props.onCommit(next);
  };
  const remove = (index: number) => {
    const next = props.value.filter((_, entryIndex) => entryIndex !== index);
    props.onChange(next);
    props.onCommit(next);
  };
  return (
    <Space direction="vertical" size="small" className="full-width">
      {props.value.map((entry, index) => {
        const input = <SchemaValueInput
          schema={itemSchema}
          ui={props.ui}
          value={entry}
          disabled={Boolean(props.disabled)}
          stringOptionsByPath={props.stringOptionsByPath}
          path={[...props.path, String(index)]}
          autoCommitStringLists={props.autoCommitStringLists}
          onChange={(value) => update(index, value)}
          onCommit={(value) => update(index, value, true)}
        />;
        const removeButton = <Button aria-label="Remove entry" disabled={Boolean(props.disabled)} destructive variant="text" icon={<Trash2 size={15} />} onClick={() => remove(index)} />;
        // One plain value is one line, with its remove button beside it.
        if (itemSchema.type !== 'object' && itemSchema.type !== 'array') return <div key={index} className="schema-array-line">{input}{removeButton}</div>;
        return <Card
          size="small"
          key={index}
          className="schema-array-item"
          extra={<Space size={0}>
            {itemSchema.type === 'object' && props.value.length > 1 && <>
              <Button aria-label="Move entry up" disabled={props.disabled || index === 0} variant="text" icon={<ArrowUp size={15} />} onClick={() => move(index, -1)} />
              <Button aria-label="Move entry down" disabled={props.disabled || index === props.value.length - 1} variant="text" icon={<ArrowDown size={15} />} onClick={() => move(index, 1)} />
            </>}
            {removeButton}
          </Space>}
        >
          {input}
        </Card>;
      })}
      {!props.value.length ? <BodyText type="secondary">No entries.</BodyText> : null}
      <Button disabled={Boolean(props.disabled) || (props.schema.max !== undefined && props.value.length >= props.schema.max)} icon={<Plus size={15} />} onClick={add}>Add entry</Button>
    </Space>
  );
}

function ObjectInput(props: {
  schema: ControlSchemaMetadata;
  value: Record<string, unknown>;
  disabled?: boolean | undefined;
  stringOptionsByPath?: Record<string, Array<{ value: string; label: string }>> | undefined;
  path: string[];
  autoCommitStringLists?: boolean | undefined;
  onChange: (value: Record<string, unknown>) => void;
  onCommit: (value: Record<string, unknown>) => void;
}): ReactElement {
  const properties = props.schema.properties ?? {};
  const propertyEntries = Object.entries(properties);
  if (!propertyEntries.length) {
    if (props.schema.properties !== undefined) return <BodyText type="secondary">No fields.</BodyText>;
    return <KeyValueObjectInput value={props.value} disabled={Boolean(props.disabled)} onChange={props.onChange} onCommit={props.onCommit} />;
  }
  const update = (key: string, value: unknown, commit = false) => {
    const next = { ...props.value, [key]: value };
    props.onChange(next);
    if (commit) props.onCommit(next);
  };
  return (
    <div className="schema-object-grid">
      {propertyEntries.map(([key, schema]) => (
        <label className="events-field" key={key}>
          <span>{schema.label ?? key}</span>
          <SchemaValueInput
            label={schema.label ?? key}
            schema={schema}
            value={props.value[key] ?? defaultForSchema(schema)}
            disabled={Boolean(props.disabled)}
            stringOptions={props.stringOptionsByPath?.[[...props.path, key].join('.')]}
            stringOptionsByPath={props.stringOptionsByPath}
            path={[...props.path, key]}
            autoCommitStringLists={props.autoCommitStringLists}
            onChange={(value) => update(key, value)}
            onCommit={(value) => update(key, value, true)}
          />
        </label>
      ))}
    </div>
  );
}

function KeyValueObjectInput(props: {
  value: Record<string, unknown>;
  disabled?: boolean | undefined;
  onChange: (value: Record<string, unknown>) => void;
  onCommit: (value: Record<string, unknown>) => void;
}): ReactElement {
  const fromValue = Object.entries(props.value).map(([key, value]) => ({ key, value: scalarText(value) }));
  // The rows as typed: a key may be empty for a moment while it is retyped, and the row must not vanish meanwhile.
  // A change from outside (another value, a reload) replaces them.
  const [rows, setRows] = useState(fromValue);
  const valueKey = JSON.stringify(objectFromRows(fromValue));
  useEffect(() => {
    setRows((current) => JSON.stringify(objectFromRows(current)) === valueKey ? current : fromValue);
  }, [valueKey]); // fromValue is what valueKey is computed from.
  // Typing in a key changes it, so a row's key is never its React key (USER 12-09: focus was lost on every character).
  const keys = useRowKeys(rows.map((row) => row.key));
  const apply = (nextRows: Array<{ key: string; value: string }>, commit: boolean) => {
    setRows(nextRows);
    const next = objectFromRows(nextRows);
    props.onChange(next);
    if (commit) props.onCommit(next);
  };
  const update = (index: number, patch: Partial<{ key: string; value: string }>, commit = false) =>
    apply(rows.map((row, rowIndex) => rowIndex === index ? { ...row, ...patch } : row), commit);
  const add = () => apply([...rows, { key: `key${rows.length + 1}`, value: '' }], true);
  const remove = (index: number) => apply(rows.filter((_, rowIndex) => rowIndex !== index), true);
  return (
    <Space direction="vertical" size="small" className="full-width">
      {rows.map((row, index) => (
        <div className="schema-key-value-row" key={keys[index]}>
          <Input
            disabled={Boolean(props.disabled)}
            value={row.key}
            placeholder="Key"
            onChange={(event) => update(index, { key: event.target.value })}
            onBlur={() => update(index, {}, true)}
          />
          <Input
            disabled={Boolean(props.disabled)}
            value={row.value}
            placeholder="Value"
            onChange={(event) => update(index, { value: event.target.value })}
            onBlur={() => update(index, {}, true)}
          />
          <Button aria-label="Remove field" disabled={Boolean(props.disabled)} destructive variant="text" icon={<Trash2 size={15} />} onClick={() => remove(index)} />
        </div>
      ))}
      {!rows.length ? <BodyText type="secondary">No fields.</BodyText> : null}
      <Button disabled={Boolean(props.disabled)} icon={<Plus size={15} />} onClick={add}>Add field</Button>
    </Space>
  );
}

function controlDraft(control: ControlValueResponse): unknown {
  if (control.redacted) {
    return control.descriptor.schema.type === 'array' || control.descriptor.schema.format === 'json' ? [] : '';
  }
  return normalizeForSchema(control.effectiveValue ?? control.defaultValue ?? defaultForSchema(control.descriptor.schema), control.descriptor.schema);
}

function parseControlValue(value: unknown, schema: ControlSchemaMetadata): unknown {
  if (schema.type === 'number') {
    return Number(value);
  }
  if (schema.type === 'boolean') {
    return value === true || value === 'true';
  }
  if (schema.type === 'array') {
    return normalizeForSchema(value, schema);
  }
  if (schema.type === 'object') {
    return normalizeForSchema(value, schema);
  }
  if (schema.type === 'secret' && schema.format === 'json' && Array.isArray(value)) {
    return JSON.stringify(value);
  }
  return value;
}

function normalizeForSchema(value: unknown, schema: ControlSchemaMetadata): unknown {
  if (schema.type === 'array') {
    const itemSchema = schema.items ?? { type: 'string' as const };
    return arrayDraft(value).map((entry) => normalizeForSchema(entry, itemSchema));
  }
  if (schema.type === 'object') {
    const record = recordDraft(value);
    const properties = schema.properties ?? {};
    if (!Object.keys(properties).length) {
      return record;
    }
    return Object.fromEntries(Object.entries(properties).map(([key, propertySchema]) => [
      key,
      normalizeForSchema(record[key] ?? defaultForSchema(propertySchema), propertySchema)
    ]));
  }
  if (schema.type === 'number') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (schema.type === 'boolean') {
    return value === true || value === 'true';
  }
  if (schema.type === 'enum') {
    return String(value ?? '');
  }
  return value ?? '';
}

export function defaultForSchema(schema: ControlSchemaMetadata): unknown {
  if (schema.type === 'array') return [];
  if (schema.type === 'object') {
    return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([key, propertySchema]) => [key, defaultForSchema(propertySchema)]));
  }
  if (schema.type === 'boolean') return false;
  if (schema.type === 'number') return schema.min ?? 0;
  if (schema.type === 'enum') return schema.enum?.[0]?.value ?? '';
  return '';
}

function arrayDraft(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    return value.split(/\r?\n|,/).map((entry) => entry.trim()).filter(Boolean);
  }
  return [];
}

function recordDraft(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function scalarText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function sameDraftValue(left: unknown, right: unknown): boolean {
  return stableDraftValue(left) === stableDraftValue(right);
}

function stableDraftValue(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function objectFromRows(rows: Array<{ key: string; value: string }>): Record<string, unknown> {
  return Object.fromEntries(rows.map((row) => [row.key.trim(), row.value]).filter(([key]) => key));
}

function jsonStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map(String);
  }
  if (typeof value !== 'string' || !value.trim()) {
    return [];
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}
