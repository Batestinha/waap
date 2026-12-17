import { ConfiguredTextContext, ConfiguredTextPathContext, ConfiguredTextPreview, type TextPath } from './ConfiguredTextContext';
import { ValueTemplateBuilder } from './ValueTemplateBuilder';
import { WHATSAPP_TEXT_SURFACES, whatsAppTextLength, type WhatsAppTextSurface } from '../../../../../../packages/plugin-sdk/src/text-surfaces';
import { TemplateBuilderCapabilitiesContext, TemplateMentionEditor, type TemplateEditorHandle } from './TemplateMentionEditor';
import type { TemplateConditionVariable, TemplateMentionCapabilities } from '../../../../templates/conditionalTemplate';
import type { KeyboardEvent, ReactElement, ReactNode } from 'react';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Checkbox, Input, Select, Space, Tooltip, Typography } from '@m3/ui';
import type { TextAreaRef } from '@m3/ui';
import { HelpCircle, Pencil, Plus, Trash2 } from 'lucide-react';
import {
  conditionalTemplateIsActive,
  conditionalTemplateBlock,
  conditionalTemplateHasCondition,
  listConditionalTemplateConditions,
  renderConditionalTemplate,
  unwrapConditionalTemplateCondition,
  updateConditionalTemplateCondition,
  validateConditionalTemplate,
  validateConditionalTemplateSyntax,
  type ConditionalTemplateConditionPath
} from '../../../../templates/conditionalTemplate';
import { useOperatorDraftActivity } from '../app/editActivity';


export interface BuilderTemplateVariable extends TemplateConditionVariable {}

export function GuidedBuilder(props: { children: ReactNode; className?: string | undefined }): ReactElement {
  return <div className={['guided-builder', props.className].filter(Boolean).join(' ')}>{props.children}</div>;
}

export function BuilderSection(props: {
  title: string;
  description?: ReactNode | undefined;
  extra?: ReactNode | undefined;
  children: ReactNode;
}): ReactElement {
  return (
    <div className="guided-builder-section">
      <div className="guided-builder-section-head">
        <div className="guided-builder-section-title">
          <Typography.Title level={5}>{props.title}</Typography.Title>
          {props.description ? (
            <Tooltip title={props.description}>
              <Button
                type="text"
                size="small"
                className="guided-builder-section-help"
                icon={<HelpCircle size={14} />}
                aria-label={`${props.title} section help`}
              />
            </Tooltip>
          ) : null}
        </div>
        {props.extra}
      </div>
      {props.children}
    </div>
  );
}

export function BuilderItemList(props: { children: ReactNode }): ReactElement {
  return <div className="guided-builder-list">{props.children}</div>;
}

export function BuilderItemCard(props: { children: ReactNode }): ReactElement {
  return <div className="guided-builder-card">{props.children}</div>;
}

export interface BuilderTokenTemplateInputProps {
  textPath?: TextPath | undefined;
  mentionSupport?: boolean | undefined;
  templateDialect?: 'token-substitution-v1' | 'conditional-presence-v1' | 'conditional-values-v2' | undefined;
  mentions?: TemplateMentionCapabilities | undefined;
  tokenChips?: boolean | undefined;
  allowDefault?: boolean | undefined;
  defaultSource?: string | undefined;
  label: string;
  value: string;
  variables: BuilderTemplateVariable[];
  conditionVariables?: BuilderTemplateVariable[] | undefined;
  templateActivation?: 'always' | 'when-used' | 'when-condition-used' | undefined;
  emptyResult?: 'reject' | 'suppress' | undefined;
  preview?: string | undefined;
  previewForConditions?: ((presence: Readonly<Record<string, boolean>>, values?: Readonly<Record<string, string | number | boolean | undefined>>) => {
    values: Record<string, string | undefined>;
    unavailableTokens?: string[] | undefined;
  }) | undefined;
  multiline?: boolean | undefined;
  disabled?: boolean | undefined;
  maxLength?: number | undefined;
  placeholder?: string | undefined;
  onChange: (value: string) => void;
  onCommit?: ((value: string) => void) | undefined;
  /** Core API 0.3.73: where the text goes in WhatsApp; the preview is counted against that surface's limit. */
  surface?: WhatsAppTextSurface | undefined;
  /** Core API 0.3.73: other plugins' text variable sets offered here (conditional-values-v2 only). */
  integrationSets?: string[] | undefined;
}

/** "57 / 100 characters · WhatsApp group name" under a preview; red past the limit. */
export function TextSurfaceCounter(props: { surface?: WhatsAppTextSurface | undefined; text: string }): ReactElement | null {
  if (!props.surface) return null;
  const surface = WHATSAPP_TEXT_SURFACES[props.surface];
  const length = whatsAppTextLength(props.text);
  return <Typography.Text type={length > surface.maxCodepoints ? 'danger' : 'secondary'} className="template-length" data-text-surface={props.surface}>
    {length} / {surface.maxCodepoints} characters · {surface.label}{length > surface.maxCodepoints ? ' (the bot shortens it to fit)' : ''}</Typography.Text>;
}
export function BuilderTokenTemplateInput(props: BuilderTokenTemplateInputProps): ReactElement {
  const capabilities = useContext(TemplateBuilderCapabilitiesContext);
  const context = useContext(ConfiguredTextContext);
  const prefix = useContext(ConfiguredTextPathContext);
  const element = useRef<HTMLDivElement>(null);
  const target = props.textPath ? `field:${JSON.stringify([...prefix, ...props.textPath])}` : undefined;
  useEffect(() => {
    if (target && context?.target === target) element.current?.scrollIntoView({ block: 'center', behavior: 'instant' });
  }, [target, context?.target]);
  return <div ref={element} data-configured-text={target}><Space direction="vertical" className="full-width">
    {(props.templateDialect ?? capabilities.dialect) === 'conditional-values-v2'
      ? <ValueTemplateBuilder {...props} mentions={props.mentions ?? (props.mentionSupport ? capabilities.mentions : undefined)} />
      : props.tokenChips && props.templateDialect === 'token-substitution-v1'
        ? <TokenSubstitutionTemplateInput {...props} />
        : <LegacyTokenTemplateInput {...props} />}
    <ConfiguredTextPreview path={props.textPath} sourceText={props.value} />
  </Space></div>;
}

function TokenSubstitutionTemplateInput(props: BuilderTokenTemplateInputProps): ReactElement {
  const editor = useRef<TemplateEditorHandle | null>(null);
  const [picker, setPicker] = useState(false);
  const [query, setQuery] = useState('');
  const labels = new Map(props.variables.map(variable => [variable.token, variable.label]));
  const chips = { key: JSON.stringify([...labels]), label: (token: string) => labels.get(token), substitutionOnly: true };
  const labelsMatching = props.variables.filter(variable => variable.label.toLowerCase().includes(query.trim().toLowerCase()));
  const tooLong = props.maxLength !== undefined && props.value.length > props.maxLength;
  const preview = props.value.replace(/\{(\w+)\}/gu,
    (_match, token: string) => props.variables.find(variable => variable.token === token)?.sampleValue ?? '');
  return <div className="guided-template-builder" data-template-builder data-operator-editor>
    <Typography.Text strong>{props.label}</Typography.Text>
    <TemplateMentionEditor label={props.label} value={props.value} onChange={props.onChange} onCommit={props.onCommit}
      handleRef={editor} chips={chips} multiline={props.multiline} placeholder={props.placeholder} disabled={props.disabled} />
    <div className="template-local-tools">
      <Button size="small" aria-expanded={picker} disabled={props.disabled} onMouseDown={event => event.preventDefault()}
        onClick={() => setPicker(!picker)}>{picker ? 'Hide fields' : 'Insert a field'}</Button>
    </div>
    {picker && <div className="guided-token-drawer">
      <Input size="small" placeholder="Find a field" aria-label="Find a field" value={query} onChange={event => setQuery(event.target.value)} />
      <div className="guided-token-palette">{labelsMatching.map(variable => <Button key={variable.token} size="small"
        className="guided-token-button" disabled={props.disabled} onMouseDown={event => event.preventDefault()}
        onClick={() => { editor.current?.insert(`{${variable.token}}`); setPicker(false); setQuery(''); }}>{variable.label}</Button>)}</div>
    </div>}
    {tooLong && <Alert type="error" message={`Template must be ${props.maxLength} characters or fewer.`} />}
    <div className="guided-template-preview">
      <Typography.Text strong>Preview</Typography.Text>
      <div className="template-preview-output" aria-live="polite">{preview}</div>
      <TextSurfaceCounter surface={props.surface} text={preview} />
    </div>
  </div>;
}

function LegacyTokenTemplateInput(props: BuilderTokenTemplateInputProps): ReactElement {
  const inputRef = useRef<TextAreaRef | null>(null);
  const selectionRef = useRef({ start: props.value.length, end: props.value.length });
  const [focused, setFocused] = useState(false);
  const [conditionDraft, setConditionDraft] = useState<TemplateConditionDraft | undefined>();
  const [conditionPresence, setConditionPresence] = useState<Record<string, boolean>>({});
  const [removingPath, setRemovingPath] = useState<ConditionalTemplateConditionPath | undefined>();

  useOperatorDraftActivity({ focused });

  const textArea = () => inputRef.current?.resizableTextArea?.textArea;
  const rememberSelection = (target = textArea()) => {
    if (!target) {
      return;
    }
    selectionRef.current = {
      start: target.selectionStart ?? props.value.length,
      end: target.selectionEnd ?? props.value.length
    };
  };
  const onEditorKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter') {
      if (!props.multiline) {
        event.preventDefault();
      }
    }
  };

  const insertToken = (token: string) => {
    const tokenText = `{${token}}`;
    const start = clampSelectionOffset(selectionRef.current.start, props.value);
    const end = clampSelectionOffset(selectionRef.current.end, props.value);
    const lower = Math.min(start, end);
    const upper = Math.max(start, end);
    const next = `${props.value.slice(0, lower)}${tokenText}${props.value.slice(upper)}`;
    if (props.maxLength !== undefined && next.length > props.maxLength) {
      return;
    }
    const nextCaret = lower + tokenText.length;
    props.onChange(next);
    window.requestAnimationFrame(() => {
      const target = textArea();
      target?.focus({ preventScroll: true });
      target?.setSelectionRange(nextCaret, nextCaret);
      selectionRef.current = { start: nextCaret, end: nextCaret };
    });
  };
  const conditionVariables = props.conditionVariables ?? [];
  const substitutionOnly = props.templateDialect === 'token-substitution-v1' && conditionVariables.length === 0;
  const samplePreview = substitutionOnly && props.variables.length > 0 && props.preview === undefined
    ? props.value.replace(/\{([A-Za-z][A-Za-z0-9_-]*)\}/gu, (match, token: string) =>
      props.variables.find(variable => variable.token === token)?.sampleValue ?? match)
    : '';
  const allowedTokens = useMemo(
    () => [...new Set([...props.variables, ...conditionVariables].map((variable) => variable.token))],
    [conditionVariables, props.variables]
  );
  const templateActivation = props.templateActivation ?? 'always';
  const templateActive = conditionVariables.length > 0 && (
    templateActivation === 'always'
    || (templateActivation === 'when-used' && conditionalTemplateIsActive(props.value, allowedTokens))
    || (templateActivation === 'when-condition-used' && conditionalTemplateHasCondition(props.value))
  );
  const syntaxIssue = templateActive
    ? validateConditionalTemplateSyntax(props.value)[0]?.message
    : undefined;
  const validationIssue = syntaxIssue
    ?? templateValidationIssues(props.value, allowedTokens, templateActive, templateActivation)[0]?.message;
  const conditions = useMemo(() => {
    if (!templateActive || syntaxIssue) return [];
    return listConditionalTemplateConditions(props.value);
  }, [props.value, syntaxIssue, templateActive]);
  const usedConditionTokens = [...new Set(conditions.map((condition) => condition.token))];
  const previewScenario = props.previewForConditions?.(Object.fromEntries(
    usedConditionTokens.map((token) => [token, conditionPresence[token] !== false])
  ));
  const guidedPreview = useMemo(() => {
    if (conditionVariables.length === 0 || validationIssue || usedConditionTokens.length === 0) return undefined;
    const values: Record<string, string | undefined> = previewScenario ? { ...previewScenario.values } : Object.fromEntries(props.variables.map((variable) => [
      variable.token,
      variable.sampleValue ?? variable.label
    ]));
    for (const variable of conditionVariables) {
      if (conditionPresence[variable.token] !== false) {
        if (!previewScenario) values[variable.token] = variable.sampleValue ?? values[variable.token] ?? variable.label;
      } else {
        delete values[variable.token];
      }
    }
    return renderConditionalTemplate(props.value, values);
  }, [conditionPresence, conditionVariables, props.value, props.variables, validationIssue, usedConditionTokens.length, previewScenario]);

  const startAddingCondition = () => {
    const start = clampSelectionOffset(selectionRef.current.start, props.value);
    const end = clampSelectionOffset(selectionRef.current.end, props.value);
    const lower = Math.min(start, end);
    const upper = Math.max(start, end);
    setRemovingPath(undefined);
    setConditionDraft({
      mode: 'add',
      token: conditionVariables[0]?.token ?? '',
      truthySource: props.value.slice(lower, upper),
      falsySource: '',
      hasElse: false,
      insertionStart: lower,
      insertionEnd: upper,
      activeBranch: 'truthy'
    });
  };
  const startEditingCondition = (path: ConditionalTemplateConditionPath) => {
    const condition = conditions.find((candidate) => templateConditionPathKey(candidate.path) === templateConditionPathKey(path));
    if (!condition) return;
    setRemovingPath(undefined);
    setConditionDraft({
      mode: 'edit',
      path,
      token: condition.token,
      truthySource: condition.truthySource,
      falsySource: condition.falsySource,
      hasElse: condition.hasElse,
      activeBranch: 'truthy'
    });
  };
  const applyConditionDraft = () => {
    if (!conditionDraft) return;
    try {
      const next = conditionDraft.mode === 'add'
        ? `${props.value.slice(0, conditionDraft.insertionStart)}${conditionalTemplateBlock({
            token: conditionDraft.token,
            truthySource: conditionDraft.truthySource,
            ...(conditionDraft.hasElse ? { falsySource: conditionDraft.falsySource } : {})
          })}${props.value.slice(conditionDraft.insertionEnd)}`
        : updateConditionalTemplateCondition(props.value, conditionDraft.path, {
            token: conditionDraft.token,
            truthySource: conditionDraft.truthySource,
            hasElse: conditionDraft.hasElse,
            ...(conditionDraft.hasElse ? { falsySource: conditionDraft.falsySource } : {})
          });
      const issue = templateValidationIssues(next, allowedTokens, true, 'always')[0];
      if (issue || (props.maxLength !== undefined && next.length > props.maxLength)) return;
      props.onChange(next);
      props.onCommit?.(next);
      setConditionDraft(undefined);
      window.requestAnimationFrame(() => textArea()?.focus({ preventScroll: true }));
    } catch {
      // The inline validation below keeps the draft available for correction.
    }
  };
  const conditionDraftIssue = conditionDraft
    ? templateConditionDraftIssue(conditionDraft, allowedTokens, props.value, props.maxLength)
    : undefined;
  const appendDraftToken = (token: string) => {
    setConditionDraft((current) => {
      if (!current) return current;
      return current.activeBranch === 'truthy'
        ? { ...current, truthySource: `${current.truthySource}{${token}}` }
        : { ...current, falsySource: `${current.falsySource}{${token}}` };
    });
  };
  const removeCondition = (path: ConditionalTemplateConditionPath, preserve: 'truthy' | 'falsy' | 'none') => {
    const next = unwrapConditionalTemplateCondition(props.value, path, preserve);
    props.onChange(next);
    props.onCommit?.(next);
    setRemovingPath(undefined);
  };
  return (
    <div
      className="guided-template-builder"
      data-template-builder
      data-operator-editor
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(event) => {
        const nextTarget = event.relatedTarget;
        if (!(nextTarget instanceof Node) || !event.currentTarget.contains(nextTarget)) {
          setFocused(false);
        }
      }}
    >
      <div className="guided-template-head">
        <Typography.Text strong>{props.label}</Typography.Text>
        {props.preview ? <Typography.Text type="secondary">{props.preview}</Typography.Text> : null}
      </div>
      <Input.TextArea
        ref={inputRef}
        disabled={props.disabled}
        maxLength={props.maxLength}
        showCount={substitutionOnly && props.maxLength !== undefined}
        className={['guided-template-editor', props.multiline ? 'guided-template-editor-multiline' : undefined].filter(Boolean).join(' ')}
        aria-label={props.label}
        autoSize={props.multiline ? { minRows: 4, maxRows: 10 } : { minRows: 1, maxRows: 3 }}
        placeholder={props.placeholder ?? 'Template'}
        value={props.value}
        onChange={(event) => {
          props.onChange(event.target.value);
          rememberSelection(event.target);
        }}
        onBlur={(event) => {
          rememberSelection(event.target);
          const active = templateActivation === 'always'
            || (templateActivation === 'when-used' && conditionalTemplateIsActive(event.target.value, allowedTokens))
            || (templateActivation === 'when-condition-used' && conditionalTemplateHasCondition(event.target.value));
          // Token substitutions leave all other text literal, including braces in rules and announcements.
          if (substitutionOnly || !templateValidationIssues(event.target.value, allowedTokens, active, templateActivation).length) {
            props.onCommit?.(event.target.value);
          }
        }}
        onKeyDown={onEditorKeyDown}
        onKeyUp={(event) => rememberSelection(event.currentTarget)}
        onMouseUp={(event) => rememberSelection(event.currentTarget)}
        onSelect={(event) => rememberSelection(event.currentTarget)}
      />
      <div className="guided-token-palette">
        {props.variables.map((variable) => (
          <Button
            key={variable.token}
            size="small"
            disabled={Boolean(props.disabled)}
            className="guided-token-button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => insertToken(variable.token)}
          >
            <span>{`{${variable.token}}`}</span>
            <small>{variable.label}</small>
          </Button>
        ))}
        {conditionVariables.length > 0 ? (
          <Button
            size="small"
            icon={<Plus size={14} />}
            disabled={Boolean(props.disabled) || Boolean(syntaxIssue)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={startAddingCondition}
          >
            Add condition
          </Button>
        ) : null}
      </div>
      {samplePreview ? <div className="guided-template-preview">
        <Typography.Text strong>Preview</Typography.Text>
        <div className="template-preview-output" aria-live="polite">{samplePreview}</div>
        <TextSurfaceCounter surface={props.surface} text={samplePreview} />
      </div> : props.surface && !conditionDraft && !guidedPreview ? <TextSurfaceCounter surface={props.surface} text={props.value} /> : null}
      {validationIssue ? <Alert type="error" showIcon message="Template needs attention" description={validationIssue} /> : null}
      {conditionDraft ? (
        <BuilderItemCard>
          <Space direction="vertical" size="small" className="full-width">
            <Typography.Text strong>{conditionDraft.mode === 'add' ? 'Add conditional text' : 'Edit conditional text'}</Typography.Text>
            <label className="guided-field">
              <span>When this value is available</span>
              <Select
                autoFocus
                showSearch={conditionVariables.length > 8}
                optionFilterProp="searchText"
                value={conditionDraft.token || null}
                options={conditionVariables.map((variable) => ({
                  value: variable.token,
                  label: variable.label,
                  searchText: `${variable.label} ${variable.token}`
                }))}
                onChange={(token: string) => setConditionDraft((current) => current ? { ...current, token } : current)}
              />
            </label>
            <label className="guided-field">
              <span>Then show</span>
              <Input.TextArea
                autoSize={{ minRows: 2, maxRows: 6 }}
                value={conditionDraft.truthySource}
                onFocus={() => setConditionDraft((current) => current ? { ...current, activeBranch: 'truthy' } : current)}
                onChange={(event) => setConditionDraft((current) => current ? { ...current, truthySource: event.target.value } : current)}
              />
            </label>
            <Checkbox
              checked={conditionDraft.hasElse}
              onChange={(event) => setConditionDraft((current) => current ? { ...current, hasElse: event.target.checked } : current)}
            >
              Add otherwise text
            </Checkbox>
            {conditionDraft.hasElse ? (
              <label className="guided-field">
                <span>Otherwise show</span>
                <Input.TextArea
                  autoSize={{ minRows: 2, maxRows: 6 }}
                  value={conditionDraft.falsySource}
                  onFocus={() => setConditionDraft((current) => current ? { ...current, activeBranch: 'falsy' } : current)}
                  onChange={(event) => setConditionDraft((current) => current ? { ...current, falsySource: event.target.value } : current)}
                />
              </label>
            ) : null}
            <div className="guided-token-palette guided-token-palette-compact">
              {props.variables.map((variable) => (
                <Button key={variable.token} size="small" onClick={() => appendDraftToken(variable.token)}>
                  {`{${variable.token}}`} · {variable.label}
                </Button>
              ))}
            </div>
            {conditionDraftIssue ? <Alert type="error" showIcon message={conditionDraftIssue} /> : null}
            <Space wrap>
              <Button type="primary" disabled={Boolean(conditionDraftIssue)} onClick={applyConditionDraft}>Apply condition</Button>
              <Button onClick={() => setConditionDraft(undefined)}>Cancel</Button>
            </Space>
          </Space>
        </BuilderItemCard>
      ) : null}
      {conditions.length > 0 ? (
        <div className="guided-condition-list">
          <Typography.Text strong>Conditions</Typography.Text>
          {conditions.map((condition) => {
            const pathKey = templateConditionPathKey(condition.path);
            const variable = conditionVariables.find((candidate) => candidate.token === condition.token);
            const removing = removingPath && templateConditionPathKey(removingPath) === pathKey;
            return (
              <div className="guided-condition-row" key={pathKey} style={{ marginInlineStart: condition.depth * 14 }}>
                <div>
                  <Typography.Text>When {variable?.label ?? condition.token} has a value</Typography.Text>
                  <Typography.Text type="secondary">{condition.hasElse ? 'With otherwise text' : 'No otherwise text'}</Typography.Text>
                </div>
                {removing ? (
                  <Space wrap>
                    <Button size="small" onClick={() => removeCondition(condition.path, 'truthy')}>Keep Then</Button>
                    {condition.hasElse ? <Button size="small" onClick={() => removeCondition(condition.path, 'falsy')}>Keep Otherwise</Button> : null}
                    <Button size="small" danger onClick={() => removeCondition(condition.path, 'none')}>Remove all text</Button>
                    <Button size="small" onClick={() => setRemovingPath(undefined)}>Cancel</Button>
                  </Space>
                ) : (
                  <Space>
                    <Button type="text" size="small" icon={<Pencil size={14} />} aria-label={`Edit ${condition.token} condition`} onClick={() => startEditingCondition(condition.path)} />
                    <Button type="text" danger size="small" icon={<Trash2 size={14} />} aria-label={`Remove ${condition.token} condition`} onClick={() => setRemovingPath(condition.path)} />
                  </Space>
                )}
              </div>
            );
          })}
        </div>
      ) : null}
      {usedConditionTokens.length > 0 ? (
        <div className="guided-template-preview" aria-live="polite">
          <Space wrap>
            {usedConditionTokens.map((token) => {
              const variable = conditionVariables.find((candidate) => candidate.token === token);
              return (
                <Checkbox
                  key={token}
                  checked={conditionPresence[token] !== false && !previewScenario?.unavailableTokens?.includes(token)}
                  disabled={Boolean(previewScenario?.unavailableTokens?.includes(token))}
                  onChange={(event) => setConditionPresence((current) => ({ ...current, [token]: event.target.checked }))}
                >
                  {variable?.label ?? token} available
                </Checkbox>
              );
            })}
          </Space>
          <Typography.Text type="secondary">
            Preview: {guidedPreview || (props.emptyResult === 'reject'
              ? 'No output — runtime rejects this result'
              : 'No output — message is suppressed')}
          </Typography.Text>
          <TextSurfaceCounter surface={props.surface} text={guidedPreview ?? ''} />
        </div>
      ) : null}
    </div>
  );
}

function templateValidationIssues(
  source: string,
  allowedTokens: string[],
  active: boolean,
  activation: 'always' | 'when-used' | 'when-condition-used'
): ReturnType<typeof validateConditionalTemplate> {
  if (active) return validateConditionalTemplate(source, allowedTokens);
  if (activation !== 'when-condition-used') return [];
  const allowed = new Set(allowedTokens);
  const unknown = [...source.matchAll(/\{([A-Za-z][A-Za-z0-9_-]*)\}/g)]
    .map((match) => match[1] ?? '')
    .filter((token) => !allowed.has(token));
  return [...new Set(unknown)].map((token) => ({ message: `unknown template variable {${token}}` }));
}

type TemplateConditionDraft = {
  token: string;
  truthySource: string;
  falsySource: string;
  hasElse: boolean;
  activeBranch: 'truthy' | 'falsy';
} & (
  | { mode: 'add'; insertionStart: number; insertionEnd: number }
  | { mode: 'edit'; path: ConditionalTemplateConditionPath }
);

function templateConditionDraftIssue(
  draft: TemplateConditionDraft,
  allowedTokens: string[],
  currentValue: string,
  maxLength: number | undefined
): string | undefined {
  if (!draft.token) return 'Choose a value for this condition.';
  try {
    const block = conditionalTemplateBlock({
      token: draft.token,
      truthySource: draft.truthySource,
      ...(draft.hasElse ? { falsySource: draft.falsySource } : {})
    });
    const next = draft.mode === 'add'
      ? `${currentValue.slice(0, draft.insertionStart)}${block}${currentValue.slice(draft.insertionEnd)}`
      : updateConditionalTemplateCondition(currentValue, draft.path, {
          token: draft.token,
          truthySource: draft.truthySource,
          hasElse: draft.hasElse,
          ...(draft.hasElse ? { falsySource: draft.falsySource } : {})
        });
    const issue = validateConditionalTemplate(next, allowedTokens)[0];
    if (issue) return issue.message;
    if (maxLength !== undefined && next.length > maxLength) return `Template must be ${maxLength} characters or fewer.`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return undefined;
}

function templateConditionPathKey(path: ConditionalTemplateConditionPath): string {
  return path.map((segment) => `${segment.index}:${segment.branch ?? 'node'}`).join('/');
}

function clampSelectionOffset(offset: number, value: string): number {
  return Math.max(0, Math.min(offset, value.length));
}
