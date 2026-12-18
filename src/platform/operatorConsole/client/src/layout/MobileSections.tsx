import { DrawerPanel, WorkspaceMobileBar, type WorkspaceDestination } from '#ui';
import { useState } from 'react';

/** This bar never receives workspace links or page actions. */
export function MobileSections({ sections, label }: { sections: WorkspaceDestination[]; label: string }) {
  const [more, setMore] = useState(false);
  if (sections.length < 2) return null;
  const overflow = sections.length > 5 ? sections.slice(4) : [];
  return <>
    <WorkspaceMobileBar label={label} destinations={sections} moreLabel="More"
      moreOpen={more} onMore={() => setMore(true)} />
    {overflow.length > 0 && <DrawerPanel side="bottom" height="auto" title={label} open={more}
      onDismiss={() => setMore(false)} unmountOnClose>
      <nav data-ui="workspace-page-menu" aria-label={label}>
        {overflow.map(section => <a key={section.id} href={section.href} aria-current={section.active ? 'page' : undefined}
          onClick={event => { section.onClick?.(event); setMore(false); }}>{section.icon}{section.label}</a>)}
      </nav>
    </DrawerPanel>}
  </>;
}
