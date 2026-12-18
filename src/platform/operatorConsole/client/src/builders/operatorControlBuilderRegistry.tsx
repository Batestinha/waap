import { useFeedback } from "#ui";
import { ActionIcon } from '../components/ActionIcon';
import type { ReactElement } from 'react';
import { Button, Card, Space } from '#ui';
import { Play } from '../components/ActionSymbols';
import { useOptionalPageData } from '../app/hooks';
import { api, errorMessage } from '../api/client';
import { AsyncBoundary } from '../components/AsyncState';
import { ResourceView } from '../components/ResourceView';
import { asRecord, stringValue, type JsonRecord } from '../components/value';
import type { ControlValueResponse } from '../types';
import { GenericConsoleView } from './GenericConsoleView';
import { GenericConfiguredMessagesBuilder } from './GenericConfiguredMessagesBuilder';
import { StructuredListEditor } from './StructuredListEditor';
import { PictureBuilder } from './PictureBuilder';

export interface OperatorControlBuilderSaveOptions {
  inlineSaveErrors?: boolean;
  fieldEdit?: { controlId: string; fieldPath: Array<string | number>; fieldGuards?: Array<{ path: Array<string | number>; expectedValue: string }>; translateFromSource?: boolean; sourceLocale?: string; expectedValue: unknown; value: unknown } | undefined;
  reloadControls?: boolean | undefined;
  changedConfigPaths?: readonly string[] | undefined;
}

export interface OperatorControlBuilderProps {
  context: JsonRecord;
  config: JsonRecord;
  controls: ControlValueResponse[];
  control: ControlValueResponse;
  refreshKey: number;
  onAuthLost: () => void;
  onChanged: () => void;
  onControlReadback?: ((control: ControlValueResponse) => void) | undefined;
  onConfigSaved: (nextConfig: JsonRecord, successMessage?: string, options?: OperatorControlBuilderSaveOptions) => void | Promise<void>;
}

export type OperatorControlBuilderRenderer = (props: OperatorControlBuilderProps) => ReactElement | null;

const operatorControlBuilders = new Map<string, OperatorControlBuilderRenderer>();

export function registerOperatorControlBuilder(id: string, renderer: OperatorControlBuilderRenderer): void {
  operatorControlBuilders.set(id, renderer);
}

export function operatorControlBuilder(id: string): OperatorControlBuilderRenderer | undefined {
  return operatorControlBuilders.get(id);
}

registerOperatorControlBuilder('generic.endpoint-action-panel.v1', (props) => <GenericEndpointActionPanel {...props} />);
// Core API 0.3.41: plugin views drawn by the host (console-view.v1).
registerOperatorControlBuilder('generic.console-view.v1', (props) => <GenericConsoleView {...props} />);
registerOperatorControlBuilder('generic.configured-messages.v1', (props) => <GenericConfiguredMessagesBuilder {...props} />);
registerOperatorControlBuilder('generic.structured-list.v1', (props) => <StructuredListEditor {...props} />);
// 12-08: a group's picture (catalog icon or uploaded photo) for plugins that make groups.
registerOperatorControlBuilder('generic.picture.v1', (props) => <PictureBuilder {...props} />);
registerOperatorControlBuilder('generic.endpoint-status-card.v1', (props) => <GenericEndpointStatusCard {...props} />);

function GenericEndpointActionPanel(props: OperatorControlBuilderProps): ReactElement {
  const { toast } = useFeedback();
  const endpoints = Object.entries(props.control.descriptor.ui.builderEndpoints ?? {});
  const run = async (key: string, endpoint: string) => {
    try {
      await api(resolveEndpoint(endpoint, props.context), { method: 'POST' });
      toast.success(`${labelForKey(key)} completed.`);
      props.onChanged();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };
  return (
    <Card title={props.control.descriptor.ui.label ?? props.control.descriptor.label}>
      <Space wrap>
        {endpoints.map(([key, endpoint]) => (
          <Button key={key} icon={<Play size={15} />} onClick={() => void run(key, endpoint)}>
            {labelForKey(key)}
          </Button>
        ))}
      </Space>
    </Card>
  );
}

function GenericEndpointStatusCard(props: OperatorControlBuilderProps): ReactElement {
  const endpoints = props.control.descriptor.ui.builderEndpoints ?? {};
  const stateEndpoint = typeof endpoints.state === 'string' ? resolveEndpoint(endpoints.state, props.context) : null;
  const state = useOptionalPageData<JsonRecord>(stateEndpoint, props.refreshKey, props.onAuthLost);
  return (
    <Card
      title={props.control.descriptor.ui.label ?? props.control.descriptor.label}
      extra={<Button size="small" icon={<ActionIcon name="refresh" />} onClick={state.reload}>Refresh</Button>}
    >
      <AsyncBoundary state={state}>{(data) => <ResourceView value={data} />}</AsyncBoundary>
    </Card>
  );
}

function resolveEndpoint(endpoint: string, context: JsonRecord): string {
  return Object.entries(asRecord(context)).reduce(
    (current, [key, value]) => current.replaceAll(`:${key}`, encodeURIComponent(stringValue(value))),
    endpoint
  );
}

function labelForKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[-_.]+/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase());
}
