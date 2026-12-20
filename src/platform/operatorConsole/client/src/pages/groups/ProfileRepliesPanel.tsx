import type { ReactElement } from 'react';
import { withQueryParams } from '../../api/client';
import { useOptionalPageData } from '../../app/hooks';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { AsyncBoundary } from '../../components/AsyncState';
import type { ControlValueResponse, OperatorConsoleActionDescriptor } from '../../types';
import { PluginConfigEditor } from '../plugins/PluginConfigEditor';

const CORE_PLUGIN_ID = 'core';

/** The core's own replies and notices for one Bot Profile. Mounted only while its tab is open. */
export function ProfileRepliesPanel(props: {
  profileId: string;
  runtimeBindingId: string;
  actions: OperatorConsoleActionDescriptor[];
  refreshKey: number;
  onAuthLost: () => void;
}): ReactElement {
  const controls = useOptionalPageData<{ controls: ControlValueResponse[]; locale?: string }>(
    withQueryParams('/api/v1/operator-console/controls', {
      runtimeBindingId: props.runtimeBindingId, profileId: props.profileId, pluginId: CORE_PLUGIN_ID
    }), props.refreshKey, props.onAuthLost);
  const actions = useOperatorActionRunner(controls.reload, props.runtimeBindingId);
  return <AsyncBoundary state={controls}>{data => <PluginConfigEditor profileReplies
    pluginId={CORE_PLUGIN_ID} pluginName="Replies" profileId={props.profileId} runtimeBindingId={props.runtimeBindingId}
    sections={[]} communityLocale={data.locale ?? 'en'} actions={props.actions} runAction={actions.runAction}
    refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} onChanged={() => {}}
    controls={data.controls} reloadControls={controls.reload} />}</AsyncBoundary>;
}
