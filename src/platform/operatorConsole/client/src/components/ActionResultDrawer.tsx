import type { ReactElement } from 'react';
import { Drawer } from '@m3/ui';
import { ResourceView } from './ResourceView';

export function ActionResultDrawer(props: {
  title?: string;
  result: unknown | null;
  onClose: () => void;
}): ReactElement {
  return (
    <Drawer
      title={props.title ?? 'Action Result'}
      open={props.result !== null}
      onClose={props.onClose}
      width={760}
    >
      <ResourceView value={props.result} />
    </Drawer>
  );
}
