import type { ReactElement } from 'react';
import { Space, Tag, Typography } from 'antd';
import type { OperatorConsoleManifest, OperatorConsolePageDescriptor } from '../types';

export function TopContextBar(props: {
  manifest: OperatorConsoleManifest;
  pages: OperatorConsolePageDescriptor[];
  activePageId: string;
}): ReactElement {
  const page = props.pages.find((candidate) => candidate.id === props.activePageId);
  return (
    <Space direction="vertical" size={0} className="top-context">
      <Space size="small" wrap>
        <Typography.Title level={4}>{page?.title ?? 'Operator Console'}</Typography.Title>
        <Tag color={props.manifest.remote.mode === 'private' ? 'purple' : 'blue'}>{props.manifest.remote.mode}</Tag>
      </Space>
      <Typography.Text type="secondary">{page?.description ?? props.manifest.product.version}</Typography.Text>
    </Space>
  );
}
