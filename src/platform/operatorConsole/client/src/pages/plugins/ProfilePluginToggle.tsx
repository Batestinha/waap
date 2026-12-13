import { Button } from '@m3/ui';
import type { useOperatorActionRunner } from '../../app/useOperatorActionRunner';

export function ProfilePluginToggle(props: {
  pluginId: string; scopeId: string; pluginName: string; profileName: string; active: boolean;
  runAction: ReturnType<typeof useOperatorActionRunner>['runAction'];
}) {
  const { pluginId, scopeId } = props;
  const enabled = !props.active;
  const action = enabled ? 'Enable' : 'Disable';
  return <Button size="small" danger={!enabled} aria-label={`${action} ${props.pluginName} for ${props.profileName}`}
    onClick={() => void props.runAction({
      actionId: enabled ? 'plugin.enable' : 'plugin.disable',
      body: { pluginId, scopeId }, confirm: true,
      confirmTitle: `${action} ${props.pluginName} for ${props.profileName}?`,
      successMessage: enabled ? 'Plugin enabled.' : 'Plugin disabled.'
    })}>{action}</Button>;
}
