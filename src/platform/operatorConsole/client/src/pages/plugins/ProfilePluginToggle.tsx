import { Switch } from '#ui';
import type { useOperatorActionRunner } from '../../app/useOperatorActionRunner';

export function ProfilePluginToggle(props: {
  pluginId: string; profileId: string; pluginName: string; profileName: string; active: boolean;
  runAction: ReturnType<typeof useOperatorActionRunner>['runAction'];
}) {
  const { pluginId, profileId } = props;
  const enabled = !props.active;
  const action = enabled ? 'Enable' : 'Disable';
  // USER 12-14: a profile's plugins are preferences, so each is a switch (still confirmed, as before).
  return <Switch checked={props.active} aria-label={`${props.pluginName} for ${props.profileName}`}
    onChange={() => void props.runAction({
      actionId: enabled ? 'plugin.enable' : 'plugin.disable',
      body: { pluginId, profileId }, confirm: true,
      confirmTitle: `${action} ${props.pluginName} for ${props.profileName}?`,
      successMessage: enabled ? 'Plugin enabled.' : 'Plugin disabled.'
    })} />;
}
