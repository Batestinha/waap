import { useState, type MouseEvent, type ReactNode } from "react";
import { ChevronDown, Ellipsis } from "lucide-react";
import { Layout } from "./layout.js";
import { Drawer, WorkspaceFeedback } from "./overlays.js";
import { useSkin } from "../skin.js";
import { SkinLabel } from "../lib/title-case.js";

export interface WorkspaceDestination {
  id: string;
  label: string;
  href: string;
  active?: boolean | undefined;
  icon?: ReactNode;
  onClick?: ((event: MouseEvent<HTMLAnchorElement>) => void) | undefined;
}

function Destination({ destination }: { destination: WorkspaceDestination }) {
  return <a href={destination.href} aria-current={destination.active ? "page" : undefined} onClick={destination.onClick}>
    {destination.icon && <span className="workspace-destination-icon" aria-hidden="true">{destination.icon}</span>}
    <span className="workspace-destination-label"><SkinLabel>{destination.label}</SkinLabel></span>
  </a>;
}

export function WorkspacePages({ destinations, label }: { destinations: readonly WorkspaceDestination[]; label: string }) {
  const { skin } = useSkin();
  if (!destinations.length) return null;
  return <nav data-ui={skin === "breeze" ? "workspace-categories" : "workspace-tabs"} aria-label={label}>
    {destinations.map(destination => <Destination key={destination.id} destination={destination} />)}
  </nav>;
}

export function WorkspacePageMenu({ destinations, label }: { destinations: readonly WorkspaceDestination[]; label: string }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="workspace-page-menu" aria-label={label}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      <ChevronDown size={18} aria-hidden="true" />
    </button>
    <Drawer open={open} onClose={() => setOpen(false)} placement="bottom" height="auto" title={label} destroyOnClose>
      <nav data-ui="workspace-page-menu" aria-label={label}>
        {destinations.map(destination => <Destination key={destination.id} destination={{
          ...destination,
          onClick: event => { destination.onClick?.(event); setOpen(false); },
        }} />)}
      </nav>
    </Drawer>
  </>;
}

export function WorkspaceMobileBar({ destinations, label, moreLabel, moreOpen, allowMore, onMore }: {
  destinations: readonly WorkspaceDestination[];
  label: string;
  moreLabel: string;
  moreOpen: boolean;
  allowMore?: boolean | undefined;
  onMore: () => void;
}) {
  const showMore = allowMore || destinations.length > 5;
  const primary = showMore ? destinations.slice(0, 4) : destinations;
  return <nav data-ui="workspace-mobile-bar" aria-label={label}>
    {primary.map(destination => <Destination key={destination.id} destination={destination} />)}
    {showMore && <button type="button" aria-expanded={moreOpen} aria-haspopup="dialog"
      data-active={destinations.slice(4).some(destination => destination.active) || undefined} onClick={onMore}>
      <span className="workspace-destination-icon" aria-hidden="true"><Ellipsis size={22} /></span>
      <span className="workspace-destination-label">{moreLabel}</span>
    </button>}
  </nav>;
}

export function WorkspaceShell({
  className, mobile, detail, header, navigation, pages, chromePanel, mobileNavigation, drawer, mobileActions, children,
}: {
  className?: string | undefined;
  mobile: boolean;
  detail?: boolean | undefined;
  header: ReactNode;
  navigation?: ReactNode;
  pages?: ReactNode;
  chromePanel?: ReactNode;
  mobileNavigation?: ReactNode;
  drawer?: ReactNode;
  mobileActions?: ReactNode;
  children: ReactNode;
}) {
  const { skin } = useSkin();
  const breeze = skin === "breeze";
  return <Layout className={className} data-workspace-shell={skin} data-workspace-detail={detail || undefined}>
    {!mobile && navigation}
    <Layout data-workspace-area="main">
      {header}
      {breeze && <WorkspaceFeedback />}
      {!breeze && (!mobile || !detail) && pages}
      {chromePanel}
      <Layout data-workspace-area="body">
        {breeze && !mobile && pages}
        {children}
      </Layout>
      {mobile && (breeze ? mobileActions : !detail && mobileNavigation)}
    </Layout>
    {mobile && drawer}
  </Layout>;
}
