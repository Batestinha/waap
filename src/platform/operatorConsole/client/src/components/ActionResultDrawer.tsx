import type { ReactElement } from 'react';
import { DrawerPanel } from '#ui';
import { ResourceView } from './ResourceView';

export function ActionResultDrawer(props: {
  title?: string;
  result: unknown | null;
  onClose: () => void;
}): ReactElement {
  return (
    <DrawerPanel
      title={props.title ?? 'Action Result'}
      open={props.result !== null}
      onDismiss={props.onClose}
      width={760}
    >
      <ResourceView value={props.result} />
    </DrawerPanel>
  );
}
