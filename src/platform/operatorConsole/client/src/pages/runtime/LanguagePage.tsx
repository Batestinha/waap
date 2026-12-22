import type { ReactElement } from 'react';
import { ComboBox } from '#ui';
import { SettingRow } from '../../components/modern';
import { useOptionalPageData } from '../../app/hooks';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { ActionResultDrawer } from '../../components/ActionResultDrawer';
import { AsyncBoundary } from '../../components/AsyncState';
import { asArray, asRecord, stringValue, type JsonRecord } from '../../components/value';
import { withQueryParams } from '../../api/client';

function localeLabel(data: JsonRecord, locale: string): string {
  const pack = asArray(data.installedPacks).map(asRecord).find((candidate) => candidate.locale === locale);
  const name = stringValue(pack?.displayName);
  if (name) return name;
  try {
    const display = new Intl.DisplayNames(['en'], { type: 'language' }).of(locale);
    if (display && display !== locale) return display;
  } catch { /* unknown tags fall through */ }
  return locale;
}

function localeChoices(data: JsonRecord, selected = ''): string[] {
  return [...new Set([...asArray(data.installedLocales).map(String), selected, stringValue(data.defaultLocale)].filter(Boolean))];
}

export function ConversationLanguage(props: {
  runtimeBindingId: string; subjectKind: 'GROUP' | 'IDENTITY'; subjectId: string; name: string; refreshKey: number; onAuthLost: () => void;
}): ReactElement {
  const panel = useOptionalPageData<JsonRecord>(withQueryParams('/api/v1/language-packs/control-panel', { runtimeBindingId: props.runtimeBindingId }), props.refreshKey, props.onAuthLost);
  const actions = useOperatorActionRunner(panel.reload, props.runtimeBindingId);
  return <><AsyncBoundary state={panel}>{data => {
    const current = asArray(data.preferences).map(asRecord).find(row => row.subjectKind === props.subjectKind && row.subjectId === props.subjectId);
    return <SettingRow stacked label={'Language for ' + props.name}>
      <ComboBox className="full-width" aria-label="Conversation language" placeholder="Uses inherited language" value={current ? stringValue(current.locale) : undefined}
        options={localeChoices(data, stringValue(current?.locale)).map(locale => ({ value: locale, label: localeLabel(data, locale) }))}
        onChange={locale => void actions.runAction({ actionId: 'language.set', body: { subjectKind: props.subjectKind, subjectId: props.subjectId, locale },
          confirm: true, confirmTitle: 'Set the language for ' + props.name + '?', successMessage: 'Conversation language saved.' })} />
    </SettingRow>;
  }}</AsyncBoundary><ActionResultDrawer result={actions.result} onClose={() => actions.setResult(null)} /></>;
}
