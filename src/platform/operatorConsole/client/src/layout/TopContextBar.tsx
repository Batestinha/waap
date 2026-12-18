import { headerLabel } from '../components/headerLabel';
import type { ReactElement } from 'react';
import { AdwaitaWindowTitle } from '#ui';
import type { OperatorConsoleManifest, OperatorConsolePageDescriptor } from '../types';

export function TopContextBar(props: {
  manifest: OperatorConsoleManifest;
  pages: OperatorConsolePageDescriptor[];
  activePageId: string;
}): ReactElement {
  const page = props.pages.find(candidate => candidate.id === props.activePageId);
  const title = page?.rendererOptions?.management === true && page.renderer === "chatArchive" ? "Archive" : page?.title ?? props.manifest.product.name;
  const subtitle = page?.workspace?.label === title ? undefined : page?.workspace?.label;
  return <AdwaitaWindowTitle title={page?.workspace && !page.navHidden ? headerLabel(title) : title} subtitle={subtitle} />;
}
