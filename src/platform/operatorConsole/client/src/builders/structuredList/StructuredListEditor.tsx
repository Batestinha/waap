import { dateVariables } from '../../components/templateDates';
import { PictureContext, Walkthrough, WalkContext } from './FlowTools';
import { PictureBuilder } from '../PictureBuilder';
import { useFeedback, Alert, Button, Accordion, Empty, RecordList, DialogPanel, ConfirmAction, ComboBox, Space, Tag, BodyText, ListRow } from "#ui";
import { RequiresGate } from '../../components/PluginRequirements';
import { useContext, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';

import { Copy, Plus, Trash2 } from "#ui/icons";
import {
  parseStructuredListLayout, structuredGet, structuredLayoutFields, structuredPrune, structuredSet, structuredSlug, structuredTemplate,
  type StructuredListLayout, type StructuredSection, type StructuredStage
} from '../../../../../../../packages/plugin-sdk/src/structured-list';
import { describeTemplatePredicate, parseTemplatePredicate } from '../../../../../../../packages/plugin-sdk/src/templates';
import { api, ApiError, errorMessage } from '../../api/client';
import { useOptionalPageData } from '../../app/hooks';
import { useOperatorDraftActivity } from '../../app/editActivity';
import { useRowKeys } from '../../components/rowKeys';
import { AsyncBoundary } from '../../components/AsyncState';
import { BuilderTokenTemplateInput } from '../../components/GuidedBuilder';
import { ConfiguredTextContext, resolveSourceTextTree } from '../../components/ConfiguredTextContext';
import { asArray, asRecord, stringValue } from '../../components/value';
import { GenericConsoleView } from '../GenericConsoleView';
import { parseTextCapabilities } from '../GenericConfiguredMessagesBuilder';
import type { OperatorControlBuilderProps } from '../operatorControlBuilderRegistry';
import { controlConfigPath, endpointUrl, sharedFieldControlPath } from './endpoints';
import { FieldGroup, StructuredEditorContext, type RemoveRowRequest, type StructuredEditorContextValue } from './fields';
import {
  capabilityKey, draftIssues, fieldSites, isSettingsGroup, itemVariables, keepListDraft, keptListDraft, locateIssues, newRow, prepareListForSave, rebaseItems,
  rebaseShared, rowRoleEligible, sampleVariableLabeler, sharedValues, siteLabel, storedSourceLocale, structureSignature, unsavedEntries,
  preserveSourceTextTree, type Capabilities, type CapabilityVariable, type DraftIssue, type FieldSite, type Item, type SampleEvent, type ServerIssue
} from './model';
import { applyPlan, planRemoval, SafeDeleteDialog, type RemovalPlan } from './safeDelete';
import { TimelineView, unchangedTimelineAnswers, type TimelineSelection } from './timeline';

/**
 * generic.structured-list.v1 (Core API 0.3.52): edits a plugin configuration value that is a list of objects with a
 * layout the plugin serves from its `layout` endpoint. Token pickers of template fields come from the optional
 * `capabilities` endpoint (as generic.configured-messages.v1); `permission` fields use the host's permission editor for
 * the plugin's own action; a `panel` embeds the plugin's console view for a saved item. The whole list saves through the
 * ordinary configuration save, which validates it against the plugin's schema.
 * 12-09: edits save on their own, as every console setting does. Only new entries wait for Save, because their IDs are
 * fixed once saved. A draft that could not save yet survives leaving the page.
 * 12-09 (Core API 0.3.75): structured-list.v2 layouts draw an item as a timeline of stages with WhatsApp previews and a
 * sample event; `draftCapabilities` keeps the pickers current with the draft. The editor checks every text and condition
 * before it saves, a refused save lists its issues on their fields with Go to, and removing a row that texts use offers
 * to rewrite them (safe delete).
 */

const AUTOSAVE_DELAY_MS = 800;
const DRAFT_CAPABILITIES_DELAY_MS = 400;

export function useStructuredListLayout(props: OperatorControlBuilderProps): StructuredListLayout | undefined {
  const state = useOptionalPageData<unknown>(endpointUrl(props.control.descriptor.ui.builderEndpoints?.layout, props.context), props.refreshKey, props.onAuthLost);
  const parsed = state.data ? parseStructuredListLayout(state.data, Object.keys(props.control.descriptor.ui.builderEndpoints ?? {})) : undefined;
  return parsed?.ok ? parsed.layout : undefined;
}

export const capabilityMap = (raw: unknown): Capabilities =>
  new Map(parseTextCapabilities(raw).texts.map((text) => [capabilityKey(text.path), text]));

export function StructuredListEditor(props: OperatorControlBuilderProps): ReactElement {
  const endpoints = props.control.descriptor.ui.builderEndpoints ?? {};
  const layoutState = useOptionalPageData<unknown>(endpointUrl(endpoints.layout, props.context), props.refreshKey, props.onAuthLost);
  const capabilitiesState = useOptionalPageData<unknown>(endpointUrl(endpoints.capabilities, props.context), props.refreshKey, props.onAuthLost);
  const saved = useMemo(() => capabilitiesState.data ? capabilityMap(capabilitiesState.data) : new Map() as Capabilities, [capabilitiesState.data]);
  return <AsyncBoundary state={layoutState}>{(raw) => {
    const parsed = parseStructuredListLayout(raw, Object.keys(endpoints));
    if (!parsed.ok) return <Alert tone="error" withIcon title="This editor sent a layout the console cannot show" detail={parsed.reason} />;
    return <StructuredListBody {...props} layout={parsed.layout} endpoints={endpoints} savedCapabilities={saved} />;
  }}</AsyncBoundary>;
}

/** The issues of a refused save: the server's `issues`, or (from an older server) a message that is itself a JSON issue list. */
export function refusedIssues(reason: unknown): ServerIssue[] {
  const payload = reason instanceof ApiError ? asRecord(reason.payload) : {};
  const fromList = (list: unknown[]): ServerIssue[] => list.map(asRecord).filter((issue) => typeof issue.message === 'string')
    .map((issue) => ({ path: asArray(issue.path).filter((part): part is string | number => typeof part === 'string' || typeof part === 'number'), message: String(issue.message) }));
  if (Array.isArray(payload.issues)) return fromList(payload.issues);
  const message = errorMessage(reason).trim();
  if (message.startsWith('[') && message.endsWith(']')) {
    try {
      const parsed: unknown = JSON.parse(message);
      if (Array.isArray(parsed)) {
        // A plugin that re-wrapped its own issues as one message: unwrap one level, keeping the outer path.
        return fromList(parsed).flatMap((issue) => {
          const inner = issue.message.trim();
          if (!inner.startsWith('[')) return [issue];
          try { return fromList(JSON.parse(inner) as unknown[]).map((nested) => ({ path: [...issue.path, ...nested.path], message: nested.message })); }
          catch { return [issue]; }
        });
      }
    } catch { /* not JSON */ }
  }
  return [];
}

const emptyCapabilities: Capabilities = new Map();
const emptySample: SampleEvent = {};

/**
 * 12-11: the field data to hold on screen while a refresh is pending: the last answer this item had, for each field that is
 * still the same field (its rows have the same IDs at the same places), and only where the current answer has nothing.
 * The editor shows held data disabled, so nothing moves and nothing can be chosen from it.
 */
export function heldFieldData(layout: StructuredListLayout, held: { item: Item; map: Capabilities } | undefined, sites: readonly FieldSite[],
  itemIndex: number, configPath: string, current: Capabilities): Capabilities {
  const out: Capabilities = new Map();
  if (!held) return out;
  const rowId = (ref: FieldSite['rows'][number]) => String(structuredGet(ref.row, ref.item.idPath) ?? '');
  const previous = new Map(fieldSites(layout, held.item, itemIndex, configPath).map((site) => [capabilityKey(site.dataPath), site]));
  for (const site of sites) {
    const before = previous.get(capabilityKey(site.dataPath));
    if (!before || before.field.kind !== site.field.kind || before.rows.length !== site.rows.length
      || !site.rows.every((ref, index) => rowId(ref) === rowId(before.rows[index]!))) continue;
    for (const key of [capabilityKey(site.dataPath), capabilityKey([...site.dataPath, '$text'])]) {
      const caps = held.map.get(key);
      if (caps && !current.has(key)) out.set(key, caps);
    }
  }
  return out;
}

/**
 * The item to show after Discard changes: the one shown, if it is saved; else the saved item it was made from (Duplicate,
 * Add); else the nearest one.
 */
export function discardSelection(source: readonly Item[], idPath: string, itemId: string, origins: ReadonlyMap<string, string>, selected: number): number {
  const seen = new Set<string>();
  for (let id: string | undefined = itemId; id !== undefined && !seen.has(id); id = origins.get(id)) {
    seen.add(id);
    const index = source.findIndex((row) => String(structuredGet(row, idPath) ?? '') === id);
    if (index >= 0) return index;
  }
  return Math.min(selected, Math.max(0, source.length - 1));
}

function requestStructure(layout: StructuredListLayout, item: Item, index: number, configPath: string) {
  const sites = fieldSites(layout, item, index, configPath);
  const shape = structureSignature(item, sites, false);
  const labels = sites.filter(site => {
    const row = site.rows.at(-1)?.item;
    return !site.shared && row?.provides && row.labelPath === site.field.path && (site.field.kind === 'template' || site.field.kind === 'condition');
  }).map(site => structuredGet(site.owner, site.field.path));
  const rules = layout.draftSamples ? sites.filter(site => !site.shared && site.field.kind === 'condition')
    .map(site => structuredGet(site.owner, site.field.path)) : [];
  return { scope: JSON.stringify([shape, rules]), labels: JSON.stringify(labels) };
}

export function StructuredListBody(props: OperatorControlBuilderProps & {
  layout: StructuredListLayout; endpoints: Record<string, string>; savedCapabilities: Capabilities;
  singleItem?: { dataPath: string; footer(blocked: boolean): ReactNode };
}): ReactElement {
  const { toast } = useFeedback();
  const { layout } = props;
  const configPath = props.singleItem?.dataPath ?? controlConfigPath(props);
  const idPath = layout.item.idPath;
  const noun = layout.item.noun.toLowerCase();
  const draftKey = `${stringValue(props.context.runtimeBindingId)}:${stringValue(props.context.profileId)}:${props.control.descriptor.id}${
    props.singleItem ? ':' + stringValue(props.context.targetId) + ':' + String(structuredGet(asRecord(asArray(props.config[configPath])[0]), idPath) ?? '') : ''}`;
  const source = useMemo(() => asArray(asRecord(resolveSourceTextTree(props.config))[configPath]).map(asRecord) as Item[], [props.config, configPath]);
  const stored = useMemo(() => asArray(props.config[configPath]).map(asRecord) as Item[], [props.config, configPath]);
  const [draft, setDraft] = useState<Item[]>(() => keptListDraft(draftKey, source, idPath));
  const [selected, setSelected] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [serverIssues, setServerIssues] = useState<ServerIssue[]>([]);
  const [selection, setSelection] = useState<TimelineSelection>(() => ({ stage: layout.view.kind === 'timeline' ? layout.view.stages[0]?.id ?? '' : '' }));
  const [openSections, setOpenSections] = useState<string[]>(() => layout.sections.flatMap((section, index) => section.collapsed ? [] : [`section-${index}`]));
  const [focus, setFocus] = useState<{ key: string; nonce: number }>();
  const [samples, setSamples] = useState<{ owner: string; values: SampleEvent; lastEdited?: string | undefined }>({ owner: '', values: {} });
  const [plan, setPlan] = useState<RemovalPlan>();
  const [draftCaps, setDraftCaps] = useState<{ signature: string; owner: string; scope: string; structure: string; index: number; map: Capabilities; item: Item; samples: Record<string, string | null> }>();
  const [capabilityError, setCapabilityError] = useState('');
  const [retry, setRetry] = useState(0);
  const savedIds = useMemo(() => new Set(source.map((item) => String(structuredGet(item, idPath) ?? ''))), [source, idPath]);
  const allFields = useMemo(() => structuredLayoutFields(layout), [layout]);
  // Core API 0.3.80: shared fields are the same for every item; they live in another control's part of the settings.
  const sharedFields = useMemo(() => allFields.filter((field) => field.shared), [allFields]);
  const sharedSource = useMemo(() => sharedValues(asRecord(resolveSourceTextTree(props.config)), sharedFields), [props.config, sharedFields]);
  const [sharedDraft, setSharedDraft] = useState<Item>(sharedSource);
  const sharedBaseline = useRef(sharedSource);
  const sharedSent = useRef<Item | undefined>(undefined);
  useEffect(() => {
    const before = sharedSent.current ?? sharedBaseline.current;
    sharedBaseline.current = sharedSource;
    sharedSent.current = undefined;
    setSharedDraft((current) => rebaseShared(current, before, sharedSource, sharedFields));
  }, [sharedSource]);
  const baseline = useRef(source);
  // The draft this editor last sent: after its own save, edits made while saving stay and the rest takes the saved value.
  const sent = useRef<Item[] | undefined>(undefined);
  const pendingExternalItemChange = useRef<string | undefined>(undefined);
  useEffect(() => {
    const before = sent.current ?? baseline.current;
    baseline.current = source;
    sent.current = undefined;
    const externalItemId = pendingExternalItemChange.current;
    const externalItemBefore = externalItemId ? before.find((row) => String(structuredGet(row, idPath) ?? '') === externalItemId) : undefined;
    const externalItemAfter = externalItemId ? source.find((row) => String(structuredGet(row, idPath) ?? '') === externalItemId) : undefined;
    const adoptedExternalChange = Boolean(externalItemId && externalItemBefore && externalItemAfter
      && JSON.stringify(externalItemBefore) !== JSON.stringify(externalItemAfter));
    if (adoptedExternalChange && externalItemId && externalItemAfter) pendingExternalItemChange.current = undefined;
    const next = rebaseItems(draft, before, source, idPath);
    const adopted = adoptedExternalChange && externalItemId && externalItemAfter
      ? next.map((row) => String(structuredGet(row, idPath) ?? '') === externalItemId ? externalItemAfter : row)
      : next;
    setDraft(adopted); setSelected((current) => Math.min(current, Math.max(0, adopted.length - 1)));
  }, [source]);
  const dirty = JSON.stringify(draft) !== JSON.stringify(source) || JSON.stringify(sharedDraft) !== JSON.stringify(sharedSource);
  const newEntries = props.singleItem ? 0 : unsavedEntries(draft, source, { idPath, fields: allFields });
  const item = draft[selected];
  const itemId = item ? String(structuredGet(item, idPath) ?? '') : '';
  const itemKeys = useRowKeys(draft.map(entry => String(structuredGet(entry, idPath) ?? '')));
  const sampleOwner = JSON.stringify([draftKey, itemKeys[selected]]);
  const sample = samples.owner === sampleOwner ? samples.values : emptySample;
  const setSample = (values: SampleEvent) => setSamples({ owner: sampleOwner, values,
    lastEdited: Object.keys(values).find(key => sample[key] !== values[key]) });
  const savedIndex = source.findIndex((row) => String(structuredGet(row, idPath) ?? '') === itemId);
  const savedItem = savedIndex >= 0 ? source[savedIndex] : undefined;
  const storedItem = savedIndex >= 0 ? stored[savedIndex] : undefined;
  const sourceLocale = storedSourceLocale(stored) ?? stringValue(props.context.communityLocale, 'en');

  // Which texts may use what: the plugin's answer for the draft (draftCapabilities), else for the saved settings.
  const sites = useMemo(() => item ? fieldSites(layout, item, selected, configPath, sharedDraft) : [], [layout, item, selected, configPath, sharedDraft]);
  const requestItem = useMemo(() => item && structuredPrune(item, allFields), [item, allFields]);
  const structure = useMemo(() => requestItem && requestStructure(layout, requestItem, selected, configPath), [layout, requestItem, selected, configPath]);
  // Only the plugin's declared row variables participate. Other sample inputs can contain unrelated text.
  const sampleAnswers: Record<string, string | null> = {};
  if (layout.draftSamples && item) {
    for (const field of allFields) {
      const provides = field.item?.provides;
      if (!provides || !('variable' in provides)) continue;
      for (const row of asArray(structuredGet(item, field.path)).map(asRecord)) {
        const name = stringValue(structuredGet(row, provides.variable));
        const answer = sample[name];
        if (answer?.selectedOption && (!answer.available || typeof answer.value === 'string')) {
          sampleAnswers[name] = answer.available && !answer.literal ? String(answer.value) : null;
        }
      }
    }
  }
  const scope = JSON.stringify([sampleOwner, structure?.scope, sampleAnswers]);
  const requestSignature = JSON.stringify([scope, structure?.labels]);
  const draftEndpoint = endpointUrl(props.endpoints.draftCapabilities, props.context);
  const ownDraftCaps = draftCaps?.signature === requestSignature && draftCaps.index === selected ? draftCaps : undefined;
  // The check holds a save only when it knows the draft's structure: draft capabilities for it, or a structure as saved.
  const savedStructure = useMemo(() => savedItem && savedIndex === selected ? requestStructure(layout, structuredPrune(savedItem, allFields), savedIndex, configPath) : undefined,
    [savedItem, savedIndex, selected, layout, configPath, allFields]);
  const sameSavedScope = Boolean(savedStructure && savedStructure.scope === structure?.scope) && !Object.keys(sampleAnswers).length;
  const sameAsSaved = sameSavedScope && savedStructure?.labels === structure?.labels;
  useEffect(() => {
    if (!draftEndpoint || !requestItem || (sameAsSaved && props.savedCapabilities.size > 0) || (draftCaps?.signature === requestSignature && draftCaps.index === selected)) return;
    let current = true;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      api<unknown>(draftEndpoint, { method: 'POST', signal: controller.signal, bodyJson: { item: requestItem, index: selected, ...(layout.draftSamples ? { sample: sampleAnswers } : {}) } })
        .then((raw) => { if (current) setDraftCaps({ signature: requestSignature, owner: sampleOwner, scope, structure: structure?.scope ?? '', index: selected, map: capabilityMap(raw), item: requestItem, samples: sampleAnswers }); })
        .catch(() => { if (current) setCapabilityError(requestSignature); });
    }, DRAFT_CAPABILITIES_DELAY_MS);
    return () => { current = false; window.clearTimeout(timer); controller.abort(); };
  }, [draftEndpoint, requestSignature, selected, retry, sameAsSaved, props.savedCapabilities.size]);
  const trusted = Boolean(ownDraftCaps) || (sameAsSaved && props.savedCapabilities.size > 0);
  // A wording edit refreshes labels in place. A different source, rule, sample or profile must supply its own records.
  const sameScopeCaps = draftCaps?.scope === scope ? draftCaps.map : sameSavedScope ? props.savedCapabilities : emptyCapabilities;
  const rawCapabilities = ownDraftCaps?.map ?? (layout.draftSamples && draftEndpoint ? sameScopeCaps : props.savedCapabilities);
  // Text edits do not fetch fresh capabilities. Resolve per-occurrence formats for validation and timeline previews here.
  const capabilities = useMemo(() => {
    let expanded: Capabilities | undefined;
    for (const site of sites) {
      if (site.field.kind !== 'template') continue;
      const key = capabilityKey([...site.dataPath, '$text']);
      const caps = rawCapabilities.get(key);
      if (!caps) continue;
      const variables = dateVariables(caps.variables, stringValue(structuredGet(site.owner, site.field.path)));
      if (variables !== caps.variables) (expanded ??= new Map(rawCapabilities)).set(key, {...caps,variables});
    }
    return expanded ?? rawCapabilities;
  }, [sites,rawCapabilities]);
  // 12-11: while a changed rule, sample or structure waits for its own field data, the fields keep this item's last data
  // in place, disabled (a rule editor that turned into a loading line or raw text moved the page).
  const lastTrusted = useRef<{ owner: string; item: Item; map: Capabilities } | undefined>(undefined);
  useEffect(() => {
    if (trusted && requestItem && capabilities.size) lastTrusted.current = { owner: sampleOwner, item: requestItem, map: capabilities };
  }, [trusted, requestItem, capabilities, sampleOwner]);
  const heldSource = Boolean(draftEndpoint) && !trusted && lastTrusted.current?.owner === sampleOwner ? lastTrusted.current : undefined;
  const heldFields = useMemo(() => heldSource ? heldFieldData(layout, heldSource, sites, selected, configPath, capabilities) : emptyCapabilities,
    [heldSource, layout, sites, selected, configPath, capabilities]);
  // The timeline's cards draw held data too, so the column beside the editor stays still; its choices read `capabilities`.
  const timelineCapabilities = useMemo(() => heldFields.size ? new Map([...heldFields, ...capabilities]) : undefined, [heldFields, capabilities]);
  // Texts may use other plugins' variables (integrationSets): the console's offers of them, as the text editor uses.
  const variableSets = useContext(ConfiguredTextContext)?.textVariableSets;
  const editorIssues = useMemo(() => item ? draftIssues(sites, capabilities, selected, variableSets ?? []) : [], [item, sites, capabilities, selected, variableSets]);
  const blocking = trusted ? editorIssues : [];
  const located = useMemo(() => locateIssues(serverIssues, layout, draft, configPath, sharedDraft), [serverIssues, layout, draft, configPath, sharedDraft]);
  const issueMap = useMemo(() => {
    const map = new Map<string, DraftIssue[]>();
    for (const issue of [...located, ...editorIssues]) {
      // A shared field's issue belongs to no one item (itemIndex undefined): it shows whichever item is open.
      if (!issue.site || (issue.itemIndex !== undefined && issue.itemIndex !== selected)) continue;
      const key = capabilityKey(issue.site.dataPath);
      map.set(key, [...(map.get(key) ?? []), issue]);
    }
    return map;
  }, [located, editorIssues, selected]);
  const variables = useMemo(() => itemVariables(sites, capabilities), [sites, capabilities]);
  // The initiating combobox must keep its DOM identity and keyboard focus while its dependent records reload.
  const sameSampleStructure = draftCaps?.owner === sampleOwner ? draftCaps.structure === structure?.scope : savedStructure?.scope === structure?.scope;
  const priorSampleCaps = sameSampleStructure ? (draftCaps?.owner === sampleOwner ? draftCaps.map : props.savedCapabilities) : undefined;
  const sampleVariables = useMemo(() => capabilities === emptyCapabilities && priorSampleCaps
    ? itemVariables(sites, priorSampleCaps) : variables, [capabilities, priorSampleCaps, sites, variables]);

  // The pending answer belongs to this profile only. Keep earlier previews for the same
  // sequence and input values, without offering records from a different parent or source.
  const prior = draftCaps?.owner === sampleOwner ? draftCaps : undefined;
  const priorItem = prior?.item ?? (savedItem && savedIndex === selected ? savedItem : undefined);
  const priorCaps = prior?.map ?? props.savedCapabilities;
  // A wording edit (same scope) keeps the answer it has: only a different rule, sample, structure or profile waits.
  const waitingForUnit = Boolean(layout.draftSamples && draftEndpoint && !ownDraftCaps && draftCaps?.scope !== scope
    && (!sameSavedScope || !props.savedCapabilities.size));
  const pendingAnswers = useMemo(() => {
    if (!waitingForUnit || !priorItem || !requestItem) return [];
    const retained = unchangedTimelineAnswers(layout, structuredPrune(priorItem, allFields), requestItem, prior?.samples ?? {}, sampleAnswers);
    return itemVariables(fieldSites(layout, priorItem, selected, configPath), priorCaps).filter(variable => retained.has(variable.token));
  }, [waitingForUnit, priorItem, requestItem, requestSignature, layout, allFields, prior, selected, configPath, priorCaps]);
  // Keep the prompt toolbar and its earlier-answer chips on the same row while its rule refreshes.
  // Picker options and record-specific fields still come from the matching response.
  const pendingFields = useMemo((): Capabilities => {
    const texts: Capabilities = new Map();
    if (!waitingForUnit || !priorItem) return texts;
    const tokens = new Set(pendingAnswers.map(variable => variable.token));
    const previousSites = new Map(fieldSites(layout, priorItem, selected, configPath).map(site => [capabilityKey(site.dataPath), site]));
    for (const site of sites) {
      if (!site.visible || !['template', 'variable'].includes(site.field.kind) || site.shared) continue;
      const previous = previousSites.get(capabilityKey(site.dataPath));
      if (!previous?.visible || !site.rows.length || !site.rows.every((ref, i) =>
        previous.rows[i] && structuredGet(ref.row, ref.item.idPath) === structuredGet(previous.rows[i]!.row, ref.item.idPath))) continue;
      if (site.field.kind === 'variable') {
        const key = capabilityKey(site.dataPath);
        const caps = priorCaps.get(key);
        if (!caps) continue;
        // Hold the wording and disclosure on screen. Only a fresh response can offer records.
        const chosen = structuredGet(site.owner, site.field.path);
        const editingPicker = structuredGet(previous.owner, site.field.path) !== chosen;
        const offered = editingPicker ? caps.variables : caps.variables.filter(variable => variable.token === chosen);
        texts.set(key, { path: caps.path, variables: offered.map(variable => ({
          token: variable.token, label: variable.label,
          ...(variable.valueType ? { valueType: variable.valueType } : {})
        })),
          ...(caps.placeholder ? { placeholder: caps.placeholder } : {}),
          ...(caps.hideEmptyPicker && !caps.variables.length ? { hideEmptyPicker: true } : {}),
          ...(caps.choicePreview ? { choicePreview: { labels: [], more: false } } : {}) });
        continue;
      }
      const key = capabilityKey([...site.dataPath, '$text']);
      const caps = priorCaps.get(key);
      if (caps) texts.set(key, { path: caps.path, variables: caps.variables.filter(variable => tokens.has(variable.token)),
        mentions: caps.mentions, dialect: caps.dialect, activation: caps.activation, maxLength: caps.maxLength, surface: caps.surface });
    }
    return texts;
  }, [waitingForUnit, priorItem, pendingAnswers, layout, selected, configPath, sites, priorCaps]);
  const availableVariables = waitingForUnit ? pendingAnswers : variables;
  const display = useMemo(() => {
    const sampleFields = sampleVariables.length ? sampleVariables : availableVariables;
    const label = sampleVariableLabeler(sampleFields, sample);
    const labelMap = (map: Capabilities): Capabilities => new Map([...map].map(([key, text]) =>
      [key, { ...text, variables: text.variables.map(label) }]));
    return { capabilities: labelMap(capabilities), heldFields: labelMap(heldFields), pendingFields: labelMap(pendingFields),
      pendingAnswers: pendingAnswers.map(label), variables: availableVariables.map(label), sampleVariables: sampleFields.map(label),
      timelineCapabilities: timelineCapabilities ? labelMap(timelineCapabilities) : undefined };
  }, [sample, sampleVariables, availableVariables, capabilities, heldFields, pendingFields, pendingAnswers, timelineCapabilities]);

  const savingRequest = useRef<{ draft: Item[]; shared: Item; result: Promise<boolean> } | undefined>(undefined);
  const reviewSwitches = allFields.filter(field => field.reviewSwitch);
  const savedById = new Map(source.map(row => [structuredGet(row, idPath), row]));
  const effectsToReview = draft.flatMap(row => {
    const original = savedById.get(structuredGet(row, idPath));
    if (!original) return [];
    const label = String(structuredGet(row, layout.item.labelPath) || structuredGet(row, idPath));
    return reviewSwitches.flatMap(field => {
      const value = structuredGet(row, field.path);
      if (typeof value !== 'boolean' || value === structuredGet(original, field.path)) return [];
      return [{ label, action: field.label, impact: field.reviewSwitch![value ? 'on' : 'off'] }];
    });
  });
  const save = (reviewed = false): Promise<boolean> => {
    if (effectsToReview.length && !reviewed) return Promise.resolve(false);
    const pending = savingRequest.current;
    if (pending) return pending.draft === draft && pending.shared === sharedDraft ? pending.result : Promise.resolve(false);
    const next = prepareListForSave(draft, source, stored, idPath, allFields);
    let nextConfig: Item = { ...props.config, [configPath]: next };
    const paths = new Set([configPath]);
    // Shared values go to the control that owns them, in the same save.
    for (const field of sharedFields) {
      const owner = sharedFieldControlPath(props, field.path);
      if (!owner) continue;
      nextConfig = structuredSet(nextConfig, field.path, structuredGet(sharedDraft, field.path));
      paths.add(owner);
    }
    setSaving(true); sent.current = draft; sharedSent.current = sharedDraft;
    const result = Promise.resolve().then(() => props.onConfigSaved(asRecord(preserveSourceTextTree(nextConfig, props.config)),
      '', { reloadControls: false, inlineSaveErrors: true, changedConfigPaths: [...paths] })).then(() => {
      setError(''); setServerIssues([]);
      return true;
    }, (reason: unknown) => {
      sent.current = undefined; sharedSent.current = undefined;
      const issues = refusedIssues(reason);
      setServerIssues(issues);
      setError(issues.length ? issues[0]!.message : errorMessage(reason));
      return false;
    }).finally(() => {
      savingRequest.current = undefined;
      setSaving(false);
    });
    savingRequest.current = { draft, shared: sharedDraft, result };
    return result;
  };
  // Field edits save on their own once typing pauses; new entries, refused drafts and drafts the check holds wait.
  const ready = dirty && !saving && !error && !newEntries && !blocking.length && !effectsToReview.length;
  useEffect(() => {
    if (!ready) return;
    const timer = window.setTimeout(() => void save(), AUTOSAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [draft, sharedDraft, ready]);
  useEffect(() => keepListDraft(draftKey, draft, source), [draftKey, draft, source]);
  useOperatorDraftActivity({ dirty, saving });
  // Leaving the page while an edit waits for its save still saves it.
  const pending = useRef({ ready: false, save });
  pending.current = { ready, save };
  useEffect(() => () => { if (pending.current.ready) void pending.current.save(); }, []);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const edit = (change: (current: Item[]) => Item[]) => { setError(''); setServerIssues([]); setDraft(change); };
  const [testing,setTesting]=useState(false);
  const [active,setActive]=useState<number>();
  const history=useRef<{past:Item[];future:Item[]}>({past:[],future:[]});
  useEffect(()=>{history.current={past:[],future:[]};setTesting(false);setActive(undefined);},[draftKey]);
  const walkUrl=endpointUrl(props.endpoints.walkthrough,props.context);
  const tools=asRecord(item?.flowTools);
  const picture=asRecord(tools.picture);
  const path=/^[a-zA-Z][a-zA-Z0-9_]*$/.test(stringValue(picture.path))?stringValue(picture.path):'';
  const upgrade=asRecord(tools.upgrade);
  const changes=asRecord(upgrade.changes);
  const replace=(next:Item)=>edit(current=>current.map((row,index)=>index===selected?next:row));
  const update=(next:Item)=>{
    if(item && walkUrl) {history.current.past=[...history.current.past.slice(-49),item]; history.current.future=[];}
    replace(next);
  };
  const travel=(from:'past'|'future')=>{
    const next=history.current[from].pop();
    if(item && next){history.current[from==='past'?'future':'past'].push(item);replace({...next,serial:item.serial});}
  };
  // New items remember the item that was open, so Discard changes returns to it.
  const origins = useRef(new Map<string, string>());
  const add = () => {
    const row = newRow(layout.item, draft, layout.item.noun.toLowerCase().replace(/[^a-z0-9]+/g, '-'));
    origins.current.set(String(structuredGet(row, idPath) ?? ''), itemId);
    edit((current) => [...current, row]); setSelected(draft.length);
  };
  const duplicate = () => {
    if (!item) return;
    const label = String(structuredGet(item, layout.item.labelPath) ?? '');
    const taken = draft.map((row) => String(structuredGet(row, idPath) ?? ''));
    let copy = structuredSet(structuredClone(item), layout.item.labelPath, label ? `${label} (copy)` : label);
    copy = structuredSet(copy, idPath, structuredSlug(`${label || itemId} copy`, taken, structuredSlug(layout.item.noun, [])));
    origins.current.set(String(structuredGet(copy, idPath) ?? ''), itemId);
    edit((current) => [...current, copy]); setSelected(draft.length);
  };
  const remove = () => {
    if (draft.length <= (layout.item.minItems ?? 0)) { toast.error(`Keep at least ${layout.item.minItems} ${noun}.`); return; }
    const next = draft.filter((_row, index) => index !== selected);
    edit(() => next); setSelected(Math.max(0, selected - 1));
  };
  const goTo = (site: FieldSite | undefined, itemIndex: number | undefined) => {
    if (itemIndex !== undefined) setSelected(itemIndex);
    if (!site) return;
    // A row-backed role is edited on an eligible row, including errors naming the historical select.
    const flag = site.field.rowRole?.flagPath;
    const index = itemIndex ?? selected;
    const candidates = flag && draft[index] ? fieldSites(layout, draft[index]!, index, configPath) : [];
    const target = candidates.find(s => s.group === site.group && s.field.path === flag && s.visible &&
      s.rows[0]?.list === site.field.optionsFrom?.list && rowRoleEligible(site.field, s.owner)) ?? site;
    if (layout.view.kind === 'timeline') { if (!isSettingsGroup(target.group)) setSelection({ stage: target.group, step: target.step, branch: target.branch }); }
    else setOpenSections((open) => open.includes(target.group) ? open : [...open, target.group]);
    setFocus((current) => ({ key: capabilityKey(target.dataPath), nonce: (current?.nonce ?? 0) + 1 }));
  };
  const describeCondition = (conditionSource: string, own?: readonly CapabilityVariable[]) => {
    try { return describeTemplatePredicate(parseTemplatePredicate(conditionSource), own ?? display.variables).replace(/^\((.*)\)$/su, '$1'); }
    catch { return undefined; }
  };
  const removeRow = (request: RemoveRowRequest) => {
    if (item) setPlan(planRemoval(request, layout, item, selected, configPath, sourceLocale, storedItem));
  };
  const variablesList = layout.item.variables;
  const context: StructuredEditorContextValue = { builder: props, endpoints: props.endpoints, capabilities: display.capabilities, issues: issueMap, focus,
    ...(waitingForUnit ? { pendingAnswers: display.pendingAnswers, pendingFields: display.pendingFields } : {}),
    ...(heldFields.size ? { heldFields: display.heldFields } : {}),
    ...(layout.draftSamples && draftEndpoint && !trusted ? {
      loadingFields: capabilityError !== requestSignature,
      ...(capabilityError === requestSignature ? { retryFields: () => { setCapabilityError(''); setRetry(n => n + 1); } } : {})
    } : {}),
    revealField: key => setFocus(current => ({ key, nonce: (current?.nonce ?? 0) + 1 })),
    acceptExternalItemChange: itemId => { if (itemId) pendingExternalItemChange.current = itemId; },
    removeRow: (request) => removeRow(request), describeCondition,
    shared: { values: sharedDraft, noun: layout.item.noun, owner: (path) => sharedFieldControlPath(props, path),
      set: (path, value) => { setError(''); setServerIssues([]); setSharedDraft((current) => structuredSet(current, path, value)); } } };
  const issueCount = (index: number) => located.filter((issue) => issue.itemIndex === index).length + (index === selected ? blocking.length : 0);
  const panel = (definition: StructuredSection['panel'] | StructuredStage['panel']): ReactNode => !definition || !item ? null : savedIds.has(itemId)
    ? <SectionPanel {...props} panel={definition} item={item} />
    : <BodyText type="secondary">Save this {noun} first.</BodyText>;
  const fieldProps = item ? { value: item, root: item, saved: savedIds.has(itemId), onChange: update, textPath: [configPath, selected],
    parentIds: [itemId], savedItem, onBeforeApply: () => dirty ? save() : Promise.resolve(true) } : undefined;

  let body: ReactNode;
  if (!item || !fieldProps) body = <Empty description={`No ${noun} yet.`} />;
  else if (layout.view.kind === 'timeline') {
    body = <TimelineView key={sampleOwner} layout={layout as StructuredListLayout & { view: { kind: 'timeline'; stages: StructuredStage[] } }} item={item} itemIndex={selected}
      configPath={configPath} saved={savedIds.has(itemId)} savedItem={savedItem} capabilities={display.capabilities} displayCapabilities={display.timelineCapabilities} variables={display.variables} sampleVariables={display.sampleVariables} refreshingSample={Boolean(layout.draftSamples && draftEndpoint && !trusted)}
      pendingSample={capabilities === emptyCapabilities && sameSampleStructure && samples.owner === sampleOwner ? samples.lastEdited : undefined}
      sample={sample} onSample={setSample}
      issues={[...located.filter((issue) => issue.itemIndex === selected), ...editorIssues]} selection={selection}
      onSelect={next => { setFocus(undefined); setSelection(next); }}
      onChange={update} onBeforeApply={fieldProps.onBeforeApply} removeRow={removeRow} describeCondition={describeCondition} panel={panel} />;
  } else {
    body = <Accordion className="structured-list-sections" value={openSections} onValueChange={(keys) => setOpenSections(keys as string[])}
      sections={layout.view.sections.map((section, sectionIndex) => ({ key: `section-${sectionIndex}`, label: section.title, children:
        <RequiresGate requires={section.requires}><Space direction="vertical" size="middle" className="full-width">
          {section.help ? <BodyText type="secondary">{section.help}</BodyText> : null}
          <FieldGroup {...fieldProps} fields={section.fields} />
          {panel(section.panel)}
        </Space></RequiresGate> }))} />;
  }
  const statusIssues: DraftIssue[] = error ? located : blocking;
  const feedback = useRef<HTMLDivElement>(null);
  const showFeedback = () => feedback.current?.focus();
  return <StructuredEditorContext.Provider value={context}><div className="structured-list-frame">
    <Space direction="vertical" size="middle" className="full-width structured-list-editor">
      {!props.singleItem ? <Space wrap className="structured-list-items">
        <ComboBox aria-label={layout.item.noun} style={{ minWidth: 280 }} searchable searchField="label" {...(draft.length ? { value: selected } : {})}
          placeholder={`No ${noun}`} onChange={(value: number) => setSelected(value)}
          options={draft.map((row, index) => {
            const id = String(structuredGet(row, idPath) ?? '');
            const count = issueCount(index);
            return { value: index, label: `${String(structuredGet(row, layout.item.labelPath) || id || `${layout.item.noun} ${index + 1}`)}${savedIds.has(id) ? '' : ' (new)'}${count ? ` · ${count} to fix` : ''} ${id}` };
          })}
          renderSelection={({ value }) => {
            const row = draft[Number(value)];
            if (!row) return null;
            const id = String(structuredGet(row, idPath) ?? '');
            return <span>{String(structuredGet(row, layout.item.labelPath) || id)}{savedIds.has(id) ? '' : ' (new)'}</span>;
          }} />
        <Button icon={<Plus size={15} />} onClick={add}>Add {noun}</Button>
        {item ? <Button icon={<Copy size={15} />} onClick={duplicate}>Duplicate</Button> : null}
        {item ? <ConfirmAction confirm={{ onPress: remove }} title={`Remove this ${noun}?`} detail="Its settings are removed with it.">
          <Button destructive icon={<Trash2 size={15} />}>Remove</Button></ConfirmAction> : null}
      </Space> : null}
      <StructuredListSaveStrip dirty={dirty} saving={saving} failed={Boolean(error)} blocked={blocking.length > 0}
        onSave={() => void save(true)} onDiscard={() => {
          edit(() => source); setSharedDraft(sharedSource);
          setSelected(discardSelection(source, idPath, itemId, origins.current, selected));
        }}
        newEntries={newEntries > 0} onReview={showFeedback} />
      {effectsToReview.length ? <Alert tone="warning" withIcon title="Review changes to automatic actions before saving"
        detail={<ul>{effectsToReview.map(({ label, action, impact }, index) => <li key={index}><strong>{label} · {action}.</strong> {impact}</li>)}</ul>} /> : null}
      {item && walkUrl && item.flowTools ? <>
        <Space wrap>
          <Button onClick={()=>setTesting(!testing)}>{testing?'Close test':'Test conversation'}</Button>
          <Button disabled={!history.current.past.length} onClick={()=>travel('past')}>Undo</Button>
          <Button disabled={!history.current.future.length} onClick={()=>travel('future')}>Redo</Button>
          <ConfirmAction title={stringValue(tools.presetConfirm)} confirm={{onPress:()=>update({...item,...asRecord(tools.preset)})}}>
            <Button>{stringValue(tools.presetName)}</Button>
          </ConfirmAction>
        </Space>
        {tools.upgrade?<details><summary>Review proposed changes</summary>
          {upgrade.ambiguous?<Alert tone="warning" title="Custom content needs manual review. Your messages are unchanged."/>:<Button onClick={()=>update({...item,...changes})}>Apply proposed changes</Button>}
          <strong>Before</strong><pre>{stringValue(upgrade.before)}</pre>
          <strong>After</strong><pre>{stringValue(changes.template)}</pre>
          <strong>Additional message</strong><pre>{stringValue(changes.subgroupMessage)}</pre>
        </details>:null}
        <PictureContext.Provider value={{stage:stringValue(picture.stage),picker:path && item[stringValue(picture.enabled)] && item[stringValue(picture.mode)]==='custom'?<PictureBuilder {...props}
            inlinePath={path} config={{[path]:item[stringValue(picture.value)]}}
            inlineEndpoints={{icons:props.endpoints.pictureIcons!,upload:props.endpoints.pictureUpload!,photo:props.endpoints.picturePhoto!}}
            onConfigSaved={config=>update({...item,[stringValue(picture.value)]:config[path]})}/>:null}}>
        <div className={testing?'flow-split':''}><WalkContext.Provider value={testing?active:undefined}><div>{body}
        </div></WalkContext.Provider>
        {testing?<Walkthrough item={item} url={walkUrl} active={setActive} close={()=>setTesting(false)}/>:null}</div></PictureContext.Provider>
      </>:body}
      {props.singleItem?.footer(dirty || saving)}
      {error || blocking.length > 0 || newEntries > 0 ? <div ref={feedback} tabIndex={-1} aria-label="Save details">
        {error ? <Alert tone="error" withIcon title="Not saved. Your changes are kept."
          detail={statusIssues.length ? <IssueList issues={statusIssues} layout={layout} draft={draft} onGoTo={goTo} /> : error} /> : null}
        {!error && blocking.length ? <Alert tone="warning" withIcon
          title={blocking.length === 1 ? 'One field needs attention before this saves.' : `${blocking.length} fields need attention before this saves.`}
          detail={<IssueList issues={blocking} layout={layout} draft={draft} onGoTo={goTo} />} /> : null}
        {newEntries > 0 ? <Alert tone="info" withIcon title={newEntries === 1
          ? 'Check the new entry’s ID before saving. It cannot change once saved.'
          : 'Check the new entries’ IDs before saving. They cannot change once saved.'} /> : null}
      </div> : null}
    </Space>
    <SafeDeleteDialog plan={plan} layout={layout} sourceLocale={sourceLocale} onCancel={() => setPlan(undefined)}
      onGoTo={(site) => { setPlan(undefined); goTo(site, selected); }}
      onConfirm={(decisions) => {
        if (!plan || !item) return;
        update(applyPlan(item, plan, decisions, layout, selected, configPath));
        if (selection.step !== undefined && plan.request.listPath.length === 1 && plan.request.index <= selection.step) {
          setSelection({ ...selection, step: selection.step > 0 ? selection.step - 1 : undefined });
        }
        setPlan(undefined);
      }} />
  </div></StructuredEditorContext.Provider>;
}

export function StructuredListSaveStrip(props: {
  dirty: boolean; saving: boolean; failed: boolean; blocked: boolean; newEntries?: boolean; onReview?(): void; onSave(): void; onDiscard(): void;
}): ReactElement {
  const { dirty, saving, failed, blocked, onSave, onDiscard } = props;
  const status = saving ? 'Saving…' : failed ? 'Save failed' : blocked ? 'Needs attention' : props.newEntries ? 'Check new ID' : dirty ? 'Unsaved changes' : 'All changes saved';
  return <div className="structured-list-savebar">
    <BodyText type="secondary" role="status" className="structured-list-savebar-status">
      {props.onReview && (failed || blocked || props.newEntries)
        ? <Button variant="link" size="small" onClick={props.onReview}>{status}</Button> : status}</BodyText>
    <div className="structured-list-savebar-actions">
      <Button variant="primary" disabled={saving || blocked || (!dirty && !failed)} onClick={onSave}>{failed ? 'Try again' : 'Save'}</Button>
      <Button disabled={saving || !dirty} onClick={onDiscard}>Discard changes</Button>
    </div>
  </div>;
}

/** Issues as readable lines, each with where it is and Go to; never raw JSON. */
function IssueList(props: { issues: readonly DraftIssue[]; layout: StructuredListLayout; draft: Item[]; onGoTo(site: FieldSite | undefined, itemIndex: number | undefined): void }): ReactElement {
  const language = (locale: string) => { try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(locale) ?? locale; } catch { return locale; } };
  const where = (issue: DraftIssue) => {
    const itemLabel = issue.itemIndex !== undefined && props.draft[issue.itemIndex]
      ? String(structuredGet(props.draft[issue.itemIndex]!, props.layout.item.labelPath) || structuredGet(props.draft[issue.itemIndex]!, props.layout.item.idPath) || '') : '';
    return [props.draft.length > 1 ? itemLabel : '', issue.site ? siteLabel(issue.site, props.layout) : ''].filter(Boolean).join(' · ');
  };
  return <RecordList size="small" className="structured-issue-list" records={props.issues.slice(0, 20) as DraftIssue[]} renderRow={(issue) => <ListRow
    actions={issue.site || issue.itemIndex !== undefined ? [<Button key="go" size="small" variant="link" onClick={() => props.onGoTo(issue.site, issue.itemIndex)}>Go to</Button>] : []}>
    <Space direction="vertical" size={0}>
      {where(issue) ? <BodyText strong>{where(issue)}</BodyText> : null}
      <BodyText>{issue.locale ? <Tag color="orange">{language(issue.locale)}</Tag> : null}{issue.message}</BodyText>
    </Space>
  </ListRow>} />;
}

function SectionPanel(props: OperatorControlBuilderProps & { panel: NonNullable<StructuredSection['panel']>; endpoints: Record<string, string>; item: Item }): ReactElement {
  const params = Object.fromEntries(Object.entries(props.panel.params ?? {}).map(([key, template]) => [key, structuredTemplate(template, props.item) ?? '']));
  const template = props.endpoints[props.panel.endpoint] ?? '';
  const state = template.replace(/:([A-Za-z][A-Za-z0-9_]*)/g, (match, name: string) => Object.hasOwn(params, name) ? encodeURIComponent(params[name]!) : match);
  // The embedded view acts only through the control's own endpoints, as any console view.
  const control = { ...props.control, descriptor: { ...props.control.descriptor, ui: { ...props.control.descriptor.ui, builderEndpoints: { ...props.endpoints, state } } } };
  return <GenericConsoleView {...props} control={control} />;
}
