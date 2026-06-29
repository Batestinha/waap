import type { ReactElement } from 'react';
import { Drawer } from 'antd';
import { JsonDeveloperPanel } from './JsonDeveloperPanel';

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
      <JsonDeveloperPanel value={props.result} defaultOpen />
    </Drawer>
  );
}
