import { isWhatsAppTextSurface } from '../../../../../../packages/plugin-sdk/src/text-surfaces';
import { useMemo, type ReactElement } from 'react';
import { withQueryParams } from '../api/client';
import { useOptionalPageData } from '../app/hooks';
import { AsyncBoundary } from '../components/AsyncState';
import { asArray, asRecord, stringValue, type JsonRecord } from '../components/value';
import type { BuilderTemplateVariable } from '../components/GuidedBuilder';
import type { TemplateMentionCapabilities } from '../../../../../../packages/plugin-sdk/src/templates';
import { ConfiguredMessagesBuilder, type TextEditorCapabilities } from './ConfiguredMessagesBuilder';
import type { OperatorControlBuilderProps } from './operatorControlBuilderRegistry';

/**
 * generic.configured-messages.v1 (Core API 0.3.51): the configured-messages editor for any plugin. The plugin's
 * `capabilities` endpoint (a declared read operation) answers, for the selected scope, the language of its
 * community and what each authored text may use:
 *   { locale?: string, texts: [{ path: [...], variables: [...], mentions?, dialect?, activation?, maxLength? }] }
 * `path` is the text's path in the plugin configuration as the editor lists it (ending in "$text"). A text the
 * answer does not list offers the tokens it already contains.
 */
export interface PluginTextCapabilitiesResponse {
  locale?: string | undefined;
  texts: Array<TextEditorCapabilities & { path: Array<string | number> }>;
}

const DIALECTS = new Set(['token-substitution-v1', 'conditional-values-v2']);

export function parseTextCapabilities(raw: unknown): PluginTextCapabilitiesResponse {
  const value = asRecord(raw);
  const texts = asArray(value.texts).flatMap((entry) => {
    const row = asRecord(entry);
    const path = asArray(row.path).filter((part): part is string | number => typeof part === 'string' || typeof part === 'number');
    if (!path.length) return [];
    const variables = asArray(row.variables).map(asRecord).filter((variable) => typeof variable.token === 'string' && typeof variable.label === 'string')
      .map((variable) => variable as unknown as BuilderTemplateVariable);
    const preview = asRecord(row.choicePreview);
    return [{
      path, variables,
      ...(row.tokenChips === true ? { tokenChips: true } : {}),
      ...(typeof row.placeholder === 'string' ? { placeholder: row.placeholder } : {}),
      ...(row.hideEmptyPicker === true ? { hideEmptyPicker: true } : {}),
      ...(Array.isArray(preview.labels) ? { choicePreview: {
        labels: preview.labels.filter((entry): entry is string => typeof entry === 'string').slice(0, 25),
        more: preview.more === true, ...(typeof preview.scope === 'string' ? { scope: preview.scope } : {})
      } } : {}),
      ...(row.mentions && typeof row.mentions === 'object' ? { mentions: row.mentions as TemplateMentionCapabilities } : {}),
      ...(typeof row.dialect === 'string' && DIALECTS.has(row.dialect) ? { dialect: row.dialect as TextEditorCapabilities['dialect'] } : {}),
      ...(row.activation === 'always' || row.activation === 'when-used' ? { activation: row.activation as 'always' | 'when-used' } : {}),
      ...(typeof row.maxLength === 'number' && row.maxLength > 0 ? { maxLength: row.maxLength } : {}),
      ...(isWhatsAppTextSurface(row.surface) ? { surface: row.surface } : {}),
      ...(Array.isArray(row.integrationSets) && row.integrationSets.every((id) => typeof id === 'string') && row.integrationSets.length
        ? { integrationSets: row.integrationSets as string[] } : {})
    }];
  });
  return { ...(typeof value.locale === 'string' && value.locale ? { locale: value.locale } : {}), texts };
}

export const textPathKey = (path: ReadonlyArray<string | number>) => JSON.stringify(path.map((part) => String(part)));

export function GenericConfiguredMessagesBuilder(props: OperatorControlBuilderProps): ReactElement {
  const endpoint = props.control.descriptor.ui.builderEndpoints?.capabilities;
  const profileId = stringValue(props.context.profileId);
  const path = endpoint && profileId
    ? withQueryParams(endpoint.replace(':unitId', encodeURIComponent(stringValue(props.context.unitId) || '_target')).replace(':profileId', encodeURIComponent(profileId)), { profileId: profileId, runtimeBindingId: stringValue(props.context.runtimeBindingId) })
    : null;
  const state = useOptionalPageData<unknown>(path, props.refreshKey, props.onAuthLost);
  const parsed = useMemo(() => state.data === null || state.data === undefined ? undefined : parseTextCapabilities(state.data), [state.data]);
  const byPath = useMemo(() => new Map((parsed?.texts ?? []).map((text) => [textPathKey(text.path), text])), [parsed]);
  const editor = (locale: string) => <ConfiguredMessagesBuilder {...props} communityLocale={locale}
    textCapabilities={(_profile: JsonRecord | undefined, textPath: Array<string | number>) => byPath.get(textPathKey(textPath))} />;
  if (!path) return editor(stringValue(props.context.communityLocale, 'en'));
  return <AsyncBoundary state={state}>{() => editor(parsed?.locale ?? stringValue(props.context.communityLocale, 'en'))}</AsyncBoundary>;
}
