import { useFeedback } from "#ui";
import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { Alert, Form } from '#ui';
import { ExpanderRow, Section } from '../../components/modern';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { SchemaForm } from '../../components/SchemaForm';
import { PreferenceSession } from '../../components/PreferenceSession';
import type { ControlValueResponse, OperatorConsoleControlFilter } from '../../types';
import { withQueryParams } from '../../api/client';

type ControlLayout = {
  groups?: Array<{ title: string; collapsed?: boolean; description?: string; ids: string[] }>;
  preferenceRows?: boolean;
};

export function ControlsPage(props: RoutedPageProps): ReactElement {
  const runtimeBindingId = props.page.runtimeContext === 'hidden' ? undefined : props.runtimeContext.selectedRuntimeBindingId || undefined;
  const requiresRuntime = props.page.runtimeContext === 'single-required';
  const controlsPath = requiresRuntime && !runtimeBindingId ? null
    : withQueryParams('/api/v1/operator-console/controls', { runtimeBindingId });
  const state = useOptionalPageData<{ controls: ControlValueResponse[] }>(controlsPath, props.refreshKey, props.onAuthLost);
  return <div className="m-page m-page-narrow controls-page">
    {requiresRuntime && !runtimeBindingId
      ? <Alert tone="info" withIcon title="Choose a bot at the top of the page to edit these settings." />
      : <AsyncBoundary state={state}>{(data) => <ConfiguredControls key={runtimeBindingId ?? 'console'}
          controls={data.controls.filter((control) => controlMatchesFilter(control, props.page.controlFilter))}
          layout={props.page.rendererOptions as ControlLayout | undefined}
          runtimeBindingId={runtimeBindingId} />}</AsyncBoundary>}
  </div>;
}

function ConfiguredControls(props: { controls: ControlValueResponse[]; layout?: ControlLayout | undefined; runtimeBindingId?: string | undefined }): ReactElement {
  const { toast } = useFeedback();
  const [controls, setControls] = useState(props.controls);
  useEffect(() => setControls(props.controls), [props.controls]);
  const saved = (control: ControlValueResponse) => setControls((current) => current.map((item) => item.descriptor.id === control.descriptor.id ? control : item));
  const preferenceRows = props.layout?.preferenceRows !== false;
  const form = (rows: ControlValueResponse[]) => {
    const fields = <SchemaForm controls={rows}
      {...(props.runtimeBindingId ? { runtimeBindingId: props.runtimeBindingId } : {})}
      preferenceRows={preferenceRows}
      showSectionTitles={!props.layout?.groups}
      onSaved={saved} onChanged={() => undefined} onMessage={(type, text) => void toast[type](text)} />;
    return preferenceRows ? <div className="operator-preferences">{fields}</div>
      : <Form layout="vertical" asGroup className="settings-form">{fields}</Form>;
  };
  const groups = props.layout?.groups;
  const renderGroup = (group: NonNullable<ControlLayout['groups']>[number]) => {
    const rows = controls.filter(control => group.ids.includes(control.descriptor.id));
    const title = group.title;
    return group.collapsed
      ? <CollapsibleSection key={group.title} title={title} description={group.description} preferences={preferenceRows}>{form(rows)}</CollapsibleSection>
      : <Section key={group.title} className={preferenceRows ? "operator-preference-section" : undefined} title={title}
          description={group.description} flush={preferenceRows}>{form(rows)}</Section>;
  };
  const content = groups
    ? <div className="operator-groups">{groups.map(renderGroup)}</div>
    : <Section flush={preferenceRows}>{form(controls)}</Section>;
  return preferenceRows ? <PreferenceSession>{content}</PreferenceSession> : content;
}

function CollapsibleSection(props: { title: string; description?: string | undefined; children: ReactElement; preferences: boolean }): ReactElement {
  return <Section boxed className={props.preferences ? "collapsible-section operator-preference-section" : "collapsible-section"}>
    <ExpanderRow title={<span>{props.title}<span className="m-row-subtitle">{props.description}</span></span>}>
      {props.children}
    </ExpanderRow>
  </Section>;
}

function controlMatchesFilter(control: ControlValueResponse, filter: OperatorConsoleControlFilter | undefined): boolean {
  return !filter || Boolean(filter.ids?.includes(control.descriptor.id) || filter.sections?.includes(control.descriptor.section) || filter.domains?.includes(control.descriptor.domain));
}
