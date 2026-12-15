import { useState, type MouseEvent, type ReactNode } from "react";
import { ChevronDown, Ellipsis, Menu } from "lucide-react";
import { Button } from "./button.js";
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
  return <a data-roving-item href={destination.href} aria-current={destination.active ? "page" : undefined} onClick={destination.onClick}>
    {destination.icon && <span className="workspace-destination-icon" aria-hidden="true">{destination.icon}</span>}
    <span className="workspace-destination-label"><SkinLabel>{destination.label}</SkinLabel></span>
  </a>;
}

export function WorkspacePages({ destinations, label }: { destinations: readonly WorkspaceDestination[]; label: string }) {
  const { skin } = useSkin();
  if (!destinations.length) return null;
  return <nav data-roving-list data-ui={skin === "breeze" ? "workspace-categories" : "workspace-tabs"} aria-label={label}>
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
      <nav data-roving-list data-ui="workspace-page-menu" aria-label={label}>
        {destinations.map(destination => <Destination key={destination.id} destination={{
          ...destination,
          onClick: event => { destination.onClick?.(event); setOpen(false); },
        }} />)}
      </nav>
    </Drawer>
  </>;
}

export function WorkspaceNavigationRail({ destinations, label, open, onOpen, action }: {
  destinations: readonly WorkspaceDestination[];
  label: string;
  open: boolean;
  onOpen: () => void;
  action?: ReactNode;
}) {
  return <nav data-ui="workspace-navigation-rail" aria-label={label}>
    <Button type="text" icon={<Menu size={22} />} aria-label="Open navigation"
      aria-haspopup="dialog" aria-expanded={open} onClick={onOpen} />
    {action}
    <div data-roving-list data-ui="workspace-rail-destinations">
      {destinations.map(destination => <Destination key={destination.id} destination={destination} />)}
    </div>
  </nav>;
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
  return <nav data-roving-list data-ui="workspace-mobile-bar" aria-label={label}>
    {primary.map(destination => <Destination key={destination.id} destination={destination} />)}
    {showMore && <button type="button" data-roving-item aria-expanded={moreOpen} aria-haspopup="dialog"
      data-active={destinations.slice(4).some(destination => destination.active) || undefined} onClick={onMore}>
      <span className="workspace-destination-icon" aria-hidden="true"><Ellipsis size={22} /></span>
      <span className="workspace-destination-label">{moreLabel}</span>
    </button>}
  </nav>;
}

export function WorkspaceShell({
  className, mobile, detail, header, navigation, pages, chromePanel, mobileNavigation, drawer, mobileActions, desktopWindow, desktopRail, adwaita, children,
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
  desktopWindow?: { toolbar: ReactNode; statusBar: ReactNode } | undefined;
  desktopRail?: boolean | undefined;
  adwaita?: {
    sidebar: ReactNode;
    header: ReactNode;
    bottom?: ReactNode;
    mobileSidebar?: ReactNode;
    mobileSidebarOpen?: boolean | undefined;
  } | undefined;
  children: ReactNode;
}) {
  const { skin } = useSkin();
  const sidebarOpen = mobile && adwaita?.mobileSidebarOpen === true;
  if (skin === "adwaita" && adwaita) return <Layout className={className} data-workspace-shell={skin}
    data-workspace-detail={detail || undefined} data-workspace-desktop={mobile ? undefined : "split"}>
    {!mobile && <aside data-workspace-area="adwaita-sidebar">{adwaita.sidebar}</aside>}
    {sidebarOpen && <Layout data-workspace-area="adwaita-stack">{adwaita.mobileSidebar}</Layout>}
    <Layout data-workspace-area="main" hidden={sidebarOpen}>
      {adwaita.header}
      {chromePanel}
      <Layout data-workspace-area="body">{children}</Layout>
      {mobile && !detail && adwaita.bottom}
    </Layout>
  </Layout>;
  const breeze = skin === "breeze";
  const windowFrame = breeze && !mobile ? desktopWindow : undefined;
  const railFrame = !breeze && !mobile && desktopRail;
  return <Layout className={className} data-workspace-shell={skin} data-workspace-detail={detail || undefined}
    data-workspace-desktop={windowFrame ? "window" : railFrame ? "rail" : undefined}>
    {!mobile && !windowFrame && navigation}
    <Layout data-workspace-area="main">
      {header}
      {windowFrame?.toolbar}
      {breeze && <WorkspaceFeedback />}
      {!breeze && (!mobile || !detail) && pages}
      {chromePanel}
      <Layout data-workspace-area="body">
        {breeze && !mobile && !windowFrame && pages}
        {children}
      </Layout>
      {windowFrame?.statusBar}
      {mobile && (breeze ? mobileActions : !detail && mobileNavigation)}
    </Layout>
    {(mobile || windowFrame || railFrame) && drawer}
  </Layout>;
}
