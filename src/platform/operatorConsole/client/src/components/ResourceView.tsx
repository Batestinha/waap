import type { ReactElement } from 'react';
import { Descriptions, Empty, Space } from 'antd';
import { JsonDeveloperPanel } from './JsonDeveloperPanel';
import { ResourceTable } from './ResourceTable';
import { asArray, asRecord, formatCell, titleCase } from './value';

export function ResourceView(props: { value: unknown; title?: string }): ReactElement {
  if (Array.isArray(props.value)) {
    return <ResourceTable rows={props.value} />;
  }
  const record = asRecord(props.value);
  const entries = Object.entries(record);
  if (!entries.length) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No data" />;
  }
  const arrays = entries.filter(([, value]) => Array.isArray(value));
  const scalars = entries.filter(([, value]) => !Array.isArray(value) && (typeof value !== 'object' || value === null));
  const objects = entries.filter(([, value]) => value && typeof value === 'object' && !Array.isArray(value));

  return (
    <Space direction="vertical" size="large" className="full-width">
      {scalars.length ? (
        <Descriptions bordered size="small" column={{ xs: 1, sm: 1, md: 2, xl: 3 }}>
          {scalars.map(([key, value]) => (
            <Descriptions.Item key={key} label={titleCase(key)}>
              {formatCell(value)}
            </Descriptions.Item>
          ))}
        </Descriptions>
      ) : null}
      {arrays.map(([key, value]) => (
        <section key={key}>
          <h3>{titleCase(key)}</h3>
          <ResourceTable rows={asArray(value)} />
        </section>
      ))}
      {objects.map(([key, value]) => (
        <JsonDeveloperPanel key={key} title={titleCase(key)} value={value} />
      ))}
      <JsonDeveloperPanel value={props.value} />
    </Space>
  );
}
