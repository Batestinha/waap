import type { ReactElement } from 'react';
import { Typography } from '@m3/ui';
import type { OperatorConsoleManifest, OperatorConsolePageDescriptor } from '../types';

export function TopContextBar(props: {
  manifest: OperatorConsoleManifest;
  pages: OperatorConsolePageDescriptor[];
  activePageId: string;
}): ReactElement {
  const page = props.pages.find(candidate => candidate.id === props.activePageId);
  const title = page?.title ?? props.manifest.product.name;
  return <div className="top-context">
    {page?.workspace && page.workspace.label !== title ? <span className="top-context-workspace">{page.workspace.label}</span> : null}
    <Typography.Title level={1} className="top-context-title">{title}</Typography.Title>
    {page?.description ? <div className="top-context-description">{page.description}</div> : null}
  </div>;
}
