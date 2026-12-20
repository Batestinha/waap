import { structuredGet, structuredSet } from '../../../../../../packages/plugin-sdk/src/structured-list';
import { RequirementScopeProvider, RequiresGate } from '../components/PluginRequirements';
import { ConfiguredTextOwnerContext, resolveSourceTextTree } from '../components/ConfiguredTextContext';
import { MessageCatalogBuilder } from './MessageCatalogBuilder';
import { TemplateMentionScopeContext, TemplateBuilderCapabilitiesContext } from '../components/TemplateMentionEditor';
import type { ReactElement } from 'react';
import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Checkbox, Accordion, Empty, Input, Radio, Space, Tooltip } from '#ui';
import { ShieldAlert, Upload } from "../components/ActionSymbols";
import { Search } from "#ui/icons";
import { AssistantPersonalityPanel } from './AssistantPersonalityPanel';
import { AssistantReplyMode } from './AssistantReplyMode';
import { StickerGalleryPanel } from './StickerGalleryPanel';
import { useOptionalPageData } from '../app/hooks';
import { api, errorMessage, runOperatorAction, withQueryParams } from '../api/client';
import { AsyncBoundary } from '../components/AsyncState';
import { asArray, asRecord, displayNameForRecord, readableDisplayNameForRecord, stringValue, type JsonRecord } from '../components/value';
import type { ControlValueResponse } from '../types';
import {
  operatorControlBuilder,
  registerOperatorControlBuilder,
  type OperatorControlBuilderProps,
  type OperatorControlBuilderSaveOptions
} from './operatorControlBuilderRegistry';

registerOperatorControlBuilder('generic.message-catalog.v1', props => <MessageCatalogBuilder {...props} />);

registerOperatorControlBuilder('official.sticker-thief.gallery.v1', (props) => (
  <StickerGalleryPanel
    config={props.config}
    profileId={builderContextValue(props.context, 'profileId')}
    runtimeBindingId={builderContextValue(props.context, 'runtimeBindingId')}
    refreshKey={props.refreshKey}
    onConfigSaved={props.onConfigSaved}
  />
));

registerOperatorControlBuilder('official.nl-assistant.personality.v1', props => <AssistantPersonalityPanel {...props} />);

registerOperatorControlBuilder('official.nl-assistant.reply-mode.v1', props => <AssistantReplyMode {...props} />);
// Older installed descriptors still use the original builder ID.
registerOperatorControlBuilder('official.nl-assistant.accounts.v1', props => <AssistantReplyMode {...props} />);

export function OperatorControlBuilderHost(props: {
  context: JsonRecord;
  config: JsonRecord;
  controls: ControlValueResponse[];
  builderControls: ControlValueResponse[];
  refreshKey: number;
  onAuthLost: () => void;
  onChanged: () => void;
  onControlReadback?: ((control: ControlValueResponse) => void) | undefined;
  onConfigSaved: (nextConfig: JsonRecord, successMessage?: string, options?: OperatorControlBuilderSaveOptions) => void | Promise<void>;
}): ReactElement | null {
  const rendered = uniqueBuilderControls(props.builderControls)
    .map((control) => {
      const builderId = control.descriptor.ui.builderId;
      const Builder = builderId ? operatorControlBuilder(builderId) : undefined;
      if (!builderId) return null;
      if (!Builder) return <Alert key={control.descriptor.id} tone="error" title={"This editor requires a compatible platform version."} detail={control.descriptor.label} />;
      return (
        <TemplateBuilderCapabilitiesContext.Provider key={operatorControlBuilderKey(builderId, props.context)} value={{
          dialect: control.descriptor.ui.builderTemplateDialect, mentions: control.descriptor.ui.builderTemplateMentions
        }}><ConfiguredTextOwnerContext.Provider value={control.descriptor.id}><RequiresGate requires={control.descriptor.ui.requires}><Builder
          context={props.context}
          config={props.config}
          controls={props.controls}
          control={control}
          refreshKey={props.refreshKey}
          onAuthLost={props.onAuthLost}
          onChanged={props.onChanged}
          onControlReadback={props.onControlReadback}
          onConfigSaved={props.onConfigSaved}
        /></RequiresGate></ConfiguredTextOwnerContext.Provider></TemplateBuilderCapabilitiesContext.Provider>
      );
    })
    .filter((element): element is ReactElement => Boolean(element));
  return rendered.length ? <RequirementScopeProvider profileId={builderContextValue(props.context, 'profileId')}
    runtimeBindingId={builderContextValue(props.context, 'runtimeBindingId')} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost}>
    <TemplateMentionScopeContext.Provider value={{
    runtimeBindingId: builderContextValue(props.context, 'runtimeBindingId'), profileId: builderContextValue(props.context, 'profileId'),
    pluginId: builderContextValue(props.context, 'pluginId')
  }}>{rendered}</TemplateMentionScopeContext.Provider></RequirementScopeProvider> : null;
}

export function builderControlsFor(controls: ControlValueResponse[]): ControlValueResponse[] {
  return controls.filter((control) => Boolean(control.descriptor.ui.builderId) && !builderRendersInline(control));
}

export function inlineBuilderControlsFor(controls: ControlValueResponse[]): ControlValueResponse[] {
  return controls.filter(builderRendersInline);
}

function builderRendersInline(control: ControlValueResponse): boolean {
  return Boolean(control.descriptor.ui.builderId && control.descriptor.ui.widget !== 'builder' && !control.descriptor.ui.hideWhenBuilderMounted);
}

function uniqueBuilderControls(controls: ControlValueResponse[]): ControlValueResponse[] {
  const seen = new Set<string>();
  const result: ControlValueResponse[] = [];
  for (const control of controls) {
    const builderId = control.descriptor.ui.builderId;
    if (!builderId || seen.has(builderId)) {
      continue;
    }
    seen.add(builderId);
    result.push(control);
  }
  return result;
}

function builderContextValue(context: JsonRecord, key: string): string {
  return stringValue(context[key]);
}

function operatorControlBuilderKey(builderId: string, context: JsonRecord): string {
  return [
    builderId,
    builderContextValue(context, 'runtimeBindingId'),
    builderContextValue(context, 'profileId'),
    builderContextValue(context, 'pluginId')
  ].join(':');
}
