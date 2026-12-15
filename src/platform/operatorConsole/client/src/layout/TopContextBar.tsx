import type { ReactElement } from 'react';
import { AdwaitaWindowTitle, Typography } from '@m3/ui';
import type { OperatorConsoleManifest, OperatorConsolePageDescriptor } from '../types';

export function TopContextBar(props: {
  manifest: OperatorConsoleManifest;
  pages: OperatorConsolePageDescriptor[];
  activePageId: string;
  adwaita?: boolean;
}): ReactElement {
  const page = props.pages.find(candidate => candidate.id === props.activePageId);
  const title = page?.rendererOptions?.management === true && page.renderer === "chatArchive" ? "Archive" : page?.title ?? props.manifest.product.name;
  const subtitle = page?.workspace?.label === title ? undefined : page?.workspace?.label;
  if (props.adwaita) return <AdwaitaWindowTitle title={title} subtitle={subtitle} />;
  return <div className="top-context">
    {subtitle && <span className="top-context-workspace">{subtitle}</span>}
    <Typography.Title level={1} className="top-context-title">{title}</Typography.Title>
  </div>;
}
