import type { ReactElement } from 'react';
import { Collapse, Typography } from 'antd';

export function JsonDeveloperPanel(props: { title?: string; value: unknown; defaultOpen?: boolean }): ReactElement {
  return (
    <Collapse
      className="json-panel"
      ghost
      defaultActiveKey={props.defaultOpen ? ['json'] : []}
      items={[{
        key: 'json',
        label: props.title ?? 'Raw JSON',
        children: (
          <Typography.Paragraph className="json-block">
            <pre>{JSON.stringify(props.value, null, 2)}</pre>
          </Typography.Paragraph>
        )
      }]}
    />
  );
}
