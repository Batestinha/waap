import { useConversationSplit } from '../../../../integrations/archiveClient';
import { WabpMark } from '../components/WabpMark';
import type { ReactElement, ReactNode } from 'react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AdwaitaHeaderBar, AdwaitaNavigation, Button, Drawer, Grid, KeyboardShortcuts, Layout, Menu, Space, Typography, WorkspaceMobileBar, WorkspacePages, WorkspaceShell, useSkin, type WorkspaceDestination } from '@m3/ui';
import { ArrowLeft, Ellipsis, List, Menu as MenuIcon, PanelLeft } from 'lucide-react';
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import type { OperatorConsoleManifest, OperatorConsolePageDescriptor, OperatorConsoleSession, RuntimeContextSelection } from '../types';
import { ChangePasswordModal } from '../components/ChangePasswordModal';
import { inboxListSearch, pageIdForPath, routeForPage } from '../app/paths';
import { useAccountContext } from '../app/AccountContext';
import { TopContextBar } from './TopContextBar';
import { NotificationBell } from './NotificationBell';
import { CrewBar } from './CrewBar';
import { crewAnchor } from '../app/accountSelection';
import { orderedWorkspaces, readWorkspaceOrder, WorkspaceMenu } from './WorkspaceMenu';
import { navIcon } from '../components/NavigationIcon';
import { AccountMenu } from './AccountMenu';
import { HeaderSlotContext } from './HeaderSlots';

const { Header, Content } = Layout;

export function OperatorLayout(props: {
  manifest: OperatorConsoleManifest;
  pages: OperatorConsolePageDescriptor[];
  refresh: () => void;
  logout: () => void;
  session?: OperatorConsoleSession | undefined;
  runtimeContext: RuntimeContextSelection;
  children: ReactNode;
}): ReactElement {
  const [passwordOpen, setPasswordOpen] = useState(false);
  const localSignIn = props.session?.provider === 'local';
  const [mobileNav, setMobileNav] = useState(false);
  const [mainMenuOpen, setMainMenuOpen] = useState(false);
  const { skin, density } = useSkin();
  const breeze = skin === 'breeze';
  const adwaita = skin === 'adwaita';
  const [mobileOrder, setMobileOrder] = useState<readonly string[]>();
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null);
  const [menuActionsSlot, setMenuActionsSlot] = useState<HTMLElement | null>(null);
  const [toolsSlot, setToolsSlot] = useState<HTMLElement | null>(null);
  const [chromeSlot, setChromeSlot] = useState<HTMLElement | null>(null);
  const [searchActionSlot, setSearchActionSlot] = useState<HTMLElement | null>(null);
  const [detailHeadingSlot, setDetailHeadingSlot] = useState<HTMLElement | null>(null);
  const [detailActionsSlot, setDetailActionsSlot] = useState<HTMLElement | null>(null);
  const [filtersSlot, setFiltersSlot] = useState<HTMLElement | null>(null);
  const [searchSlot, setSearchSlot] = useState<HTMLElement | null>(null);
  const [statusSlot, setStatusSlot] = useState<HTMLElement | null>(null);
  const [bannerSlot, setBannerSlot] = useState<HTMLElement | null>(null);
  const screens = Grid.useBreakpoint();
  const isMobile = screens.lg === false || (screens.lg === undefined && window.innerWidth < 992);
  const mobileBreeze = isMobile && breeze;
  const desktopBreeze = !isMobile && breeze;
  const compactAdwaita = isMobile && adwaita;
  const conversationSplit = useConversationSplit();
  const compactM3 = isMobile && skin === 'm3';
  const compactMenu = compactAdwaita || compactM3;
  const headerRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const header = headerRef.current;
    if (!header || typeof ResizeObserver === 'undefined') return undefined;
    const publish = () => document.documentElement.style.setProperty('--operator-header-height', `${Math.ceil(header.getBoundingClientRect().height)}px`);
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(header);
    return () => observer.disconnect();
  }, [desktopBreeze, adwaita, compactM3, isMobile]);
  const slots = useMemo(() => ({
    actions: actionsSlot, menuActions: menuActionsSlot, tools: toolsSlot, chrome: chromeSlot,
    searchAction: searchActionSlot, detailHeading: detailHeadingSlot, detailActions: detailActionsSlot,
    filters: filtersSlot, search: searchSlot, status: statusSlot, banner: bannerSlot,
    dismissMenu: compactMenu ? () => setMainMenuOpen(false) : undefined,
  }), [actionsSlot, menuActionsSlot, toolsSlot, chromeSlot, searchActionSlot, detailHeadingSlot, detailActionsSlot, filtersSlot, searchSlot, statusSlot, bannerSlot, compactMenu]);
  const location = useLocation();
  useEffect(() => setMainMenuOpen(false), [location.key, compactMenu]);
  const navigate = useNavigate();
  const accounts = useAccountContext();
  const selected = accounts.selectedAccount;
  const activePageId = pageIdForPath(location.pathname, props.pages) || props.pages[0]?.id || '';
  const activePage = props.pages.find(page => page.id === activePageId);
  const machineRead = props.pages.length > 0 && props.pages.every(page => page.rendererOptions?.machineRead === true);
  const navigationType = useNavigationType();
  const trail = useRef<Array<{ key: string; url: string }>>([]);
  const url = location.pathname + location.search;
  const [origin, setOrigin] = useState('');
  useLayoutEffect(() => {
    const index = trail.current.findIndex(entry => entry.key === location.key);
    if (index >= 0) trail.current.splice(index + 1);
    else {
      if (navigationType === 'REPLACE') trail.current.pop();
      if (navigationType === 'POP') trail.current.length = 0;
      trail.current.push({ key: location.key, url });
      if (trail.current.length > 100) trail.current.shift();
    }
    setOrigin(trail.current.at(-2)?.url ?? '');
  }, [location.key, navigationType, url]);
  const params = new URLSearchParams(location.search);
  const target = params.get('returnTo') ?? '';
  const fallback = new URLSearchParams();
  for (const key of ['account','runtimeBindingId']) if (params.get(key)) fallback.set(key, params.get(key)!);
  const standaloneArchive = activePage?.rendererOptions?.management === true && activePage.renderer === 'chatArchive';
  const returnPage = props.pages.find(page => page.path === target.split('?')[0]);
  let parent = '';
  if (returnPage && (!standaloneArchive || returnPage.renderer === 'conversations')) parent = target;
  else if (standaloneArchive) parent = '';
  else if (activePage?.renderer === 'conversations' && params.has('chatId')) {
    if (!conversationSplit) parent = activePage.path + '?' + inboxListSearch(params);
  } else if (activePage?.renderer === 'pluginTool') {
    const settings = props.pages.find(page => page.renderer === 'pluginSettings' && page.rendererOptions?.pluginId === activePage.rendererOptions?.pluginId);
    if (settings) { fallback.set('tab', 'tools'); if (params.has('scopeId')) fallback.set('scopeId', params.get('scopeId')!); parent = settings.path + '?' + fallback; }
  } else if (activePage?.rendererOptions?.accountSetting && accounts.settingsPage) parent = accounts.settingsPage.path + '?' + fallback;
  else if (activePage?.renderer === 'pluginCatalog' && params.has('plugin')) {
    const directory = new URLSearchParams(params);
    directory.delete('plugin');
    directory.delete('tab');
    parent = activePage.path + (directory.size ? '?' + directory : '');
  }
  else if (activePage && ['unitId','scopeId','chatId','person','operationId','crewId'].some(key => params.has(key))) parent = activePage.path + '?' + fallback;
  else if (activePage?.navHidden && activePage.navParentId) {
    const parentPage = props.pages.find(page => page.id === activePage.navParentId);
    if (parentPage) parent = routeForPage(parentPage) + (fallback.size ? '?' + fallback : '');
  }
  const accountDetailHasBack = activePage?.renderer === 'whatsAppAccountsProviders' && selected &&
    ['account', 'session', 'runtimeBindingId', 'tab'].some(key => params.has(key));
  const back = standaloneArchive ? parent : accountDetailHasBack ? '' : origin || parent;
  const isDetail = Boolean(parent || activePage?.navHidden && activePage.navParentId || accountDetailHasBack);
  const backLabel = props.pages.find(page => page.path === back.split('?')[0])?.navLabel ?? 'previous page';
  const returnFocus = useRef(false);
  const dismissDetail = () => {
    const next = new URLSearchParams(window.location.search);
    if (activePage?.renderer === 'conversations' && next.has('chatId')) {
      returnFocus.current = true;
      navigate({ pathname: location.pathname, search: inboxListSearch(next).toString() }, { replace: true });
      return true;
    }
    if ((activePage?.renderer === 'pluginCatalog' && next.has('plugin')) || (activePage?.renderer === 'scopes' && next.has('scopeId'))) {
      for (const key of ['scopeId', 'plugin', 'tab']) next.delete(key);
      if (activePage.renderer === 'scopes') next.set('view', 'list');
      returnFocus.current = true;
      navigate({ pathname: location.pathname, search: next.toString() }, { replace: true });
      return true;
    }
    return false;
  };
  const focus = useRef(new Map<string, string>());
  const positions = useRef(new Map<string, number>());
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = content.current;
    const key = location.pathname + location.search;
    if (!element) return;
    const previous = positions.current.get(key) ?? 0;
    element.scrollTop = previous;
    const restoreList = returnFocus.current;
    returnFocus.current = false;
    const frame = restoreList ? requestAnimationFrame(() => {
      const rows = [...element.querySelectorAll<HTMLElement>('[data-roving-item]')].filter(row => row.getClientRects().length > 0);
      const row = rows.find(row => row.tabIndex === 0) ?? rows[0];
      row?.focus({ preventScroll: true });
    }) : undefined;
    const focusSelector = restoreList ? undefined : focus.current.get(key);
    if (focusSelector) element.querySelector<HTMLElement>(focusSelector)?.focus({ preventScroll: true });
    const child = element.lastElementChild;
    const observer: ResizeObserver | undefined = previous > 0 && child && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => {
      element.scrollTop = previous;
      if (element.scrollTop >= previous) observer?.disconnect();
    }) : undefined;
    if (observer && child) observer.observe(child);
    const stop = () => observer?.disconnect();
    element.addEventListener('pointerdown', stop);
    element.addEventListener('wheel', stop);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      positions.current.set(key, element.scrollTop);
      observer?.disconnect();
      element.removeEventListener('wheel', stop);
      element.removeEventListener('pointerdown', stop);
    };
  }, [location.pathname, location.search]);
  const visiblePages = props.pages.filter(page => !page.navHidden).sort(pageSort);
  const localPages = visiblePages.filter(page => page.workspace?.id === activePage?.workspace?.id);
  const visited = useRef(new Map<string, string>());
  const workspaceId = activePage?.workspace?.id;
  useEffect(() => {
    if (!workspaceId) return;
    // A legacy package bookmark redirects to Platform. Reopening Bots must stay in the profile editor.
    const next = new URLSearchParams(location.search);
    if (activePage?.renderer === 'pluginSettings' && ['package', 'health', 'info'].includes(next.get('tab') ?? '')) {
      next.delete('tab');
    }
    visited.current.set(workspaceId, location.pathname + (next.size ? '?' + next : ''));
  }, [workspaceId, activePage?.renderer, location.pathname, location.search]);
  const hrefFor = (page: OperatorConsolePageDescriptor, reopen = false) => {
    if (page.accountNavigation || page.rendererOptions?.reopenAtRoot === true) return routeForPage(page);
    if (!reopen && activePage?.navParentId === page.id && params.has('scopeId')) {
      const parentParams = new URLSearchParams(fallback);
      parentParams.set('scopeId', params.get('scopeId')!);
      return routeForPage(page) + '?' + parentParams;
    }
    const saved = page.workspace && (page.workspace.id === workspaceId ? url : visited.current.get(page.workspace.id));
    const query = new URLSearchParams();
    if (page.contextPicker && selected) query.set('account', selected.id);
    if (page.contextPicker && props.runtimeContext.selectedRuntimeBindingId) query.set('runtimeBindingId', props.runtimeContext.selectedRuntimeBindingId);
    return reopen && page.workspace?.id !== 'whatsapp' && saved ? saved : routeForPage(page) + (query.size ? `?${query}` : '');
  };
  const navigateToPage = (page: OperatorConsolePageDescriptor) => {
    navigate(hrefFor(page));
    setMobileNav(false);
  };
  const workspaceTargets = new Map<string, OperatorConsolePageDescriptor>();
  for (const page of visiblePages) {
    if (page.workspace && !workspaceTargets.has(page.workspace.id)) workspaceTargets.set(page.workspace.id, page);
  }
  const groups = [...workspaceTargets.values()].flatMap(page => page.workspace ? [page.workspace] : []);
  const storageKey = 'wabp.workspaceOrder.v1.' + JSON.stringify([props.session?.provider, props.session?.operatorId]);
  const sidebarKey = storageKey + '.sidebar';
  const [sidebarHidden, setSidebarHidden] = useState(() => {
    try { return localStorage.getItem(sidebarKey) === 'hidden'; } catch { return false; }
  });
  useLayoutEffect(() => {
    if (isMobile || sidebarHidden) return;
    const reveal = () => {
      const current = document.querySelectorAll<HTMLElement>('#operator-sidebar a[aria-current="page"]');
      current[current.length - 1]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    };
    reveal();
    window.addEventListener('resize', reveal);
    return () => window.removeEventListener('resize', reveal);
  }, [activePageId, isMobile, sidebarHidden, skin]);
  const sidebarToggle = !isMobile && <Button type="text" icon={<PanelLeft size={18} />}
    aria-label={sidebarHidden ? 'Show sidebar' : 'Hide sidebar'} title={sidebarHidden ? 'Show sidebar' : 'Hide sidebar'}
    aria-expanded={!sidebarHidden} aria-controls="operator-sidebar" onClick={() => {
      setSidebarHidden(!sidebarHidden);
      try { localStorage.setItem(sidebarKey, sidebarHidden ? 'shown' : 'hidden'); } catch { /* Session only. */ }
    }} />;
  const followPage = (page: OperatorConsolePageDescriptor, reopen = false): WorkspaceDestination['onClick'] => event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.defaultPrevented) return;
    event.preventDefault();
    navigate(hrefFor(page, reopen));
    setMobileNav(false);
  };
  const navPages = machineRead ? props.pages.filter(page => page.path === '/bot/access' || page.path === '/plugins/wabs') : visiblePages;
  const workspaceDestinations: WorkspaceDestination[] = !machineRead && groups.length
    ? orderedWorkspaces(groups, mobileOrder ?? readWorkspaceOrder(storageKey)).map(group => {
      const page = workspaceTargets.get(group.id)!;
      return { id: group.id, label: group.label, href: hrefFor(page, true), icon: navIcon(group.icon),
        active: workspaceId === group.id, onClick: followPage(page, true) };
    })
    : navPages.map(page => ({ id: page.id, label: page.navLabel, href: hrefFor(page), icon: navIcon(page.accountNavigation?.icon ?? page.workspace?.icon),
      active: page.id === activePageId, onClick: followPage(page) }));
  // Console-only upgrades can still receive a manifest from a core that predates mobileLabel.
  const accountLabels = new Map(visiblePages.flatMap(page =>
    page.workspace && page.accountNavigation?.label ? [[page.workspace.id, page.accountNavigation.label] as const] : []));
  const mobileLabels = new Map(groups.map(group => [group.id, group.mobileLabel ?? accountLabels.get(group.id)]));
  const mobileDestinations = workspaceDestinations.map(destination => ({
    ...destination, label: mobileLabels.get(destination.id) ?? destination.label,
  }));
  const pageDestinations = activePage?.workspace && (localPages.length > 1 || activePage.navHidden)
    ? localPages.map(page => ({
      id: page.id, label: page.navLabel, href: hrefFor(page),
      active: page.id === activePageId || page.id === activePage.navParentId, onClick: followPage(page),
      icon: adwaita ? navIcon(page.accountNavigation?.icon ?? VIEW_ICONS[page.renderer]) ?? <List size={16} /> : undefined,
    })) : [];
  const pageMenuLabel = `${activePage?.workspace?.label ?? 'Workspace'} pages`;
  const categories = <WorkspacePages label={pageMenuLabel} destinations={pageDestinations} />;
  const workspaceLinks = !machineRead && groups.length ? <WorkspaceMenu key={storageKey} storageKey={storageKey} collapsed={false}
      selected={workspaceId ?? activePageId} groups={groups}
      hrefFor={id => hrefFor(workspaceTargets.get(id)!, true)} onNavigate={() => setMobileNav(false)} onOrderChange={setMobileOrder} /> :
      <Menu className="operator-nav-menu" theme="dark" mode="inline"
        selectedKeys={[workspaceId ?? activePageId]} items={navPages.map(page => ({ key: page.id, label: page.navLabel, onClick: () => navigateToPage(page) }))} />;
  const sections = <>
    <div className="operator-brand"><WabpMark size={30} /><Typography.Text strong>{props.manifest.product.name}</Typography.Text></div>
    {workspaceLinks}
  </>;
  const crewPicker = activePage?.contextPicker === 'crew';
  const bots = props.runtimeContext.state?.bots ?? [];
  const selectedBindingId = props.runtimeContext.selectedRuntimeBindingId;
  // USER 12-11: a crew page works as the crew's employer. A worker named in the URL (an old "open as" link) becomes the
  // page's sender instead, so going back to a one-bot page lands on the employer.
  const anchor = crewPicker && selectedBindingId ? crewAnchor(bots, selectedBindingId) : selectedBindingId;
  useEffect(() => {
    if (!crewPicker || !anchor || anchor === selectedBindingId) return;
    const employer = accounts.accounts.find(account => account.runtimes.some(runtime => runtime.runtimeBindingId === anchor));
    if (!employer) return;
    const next = new URLSearchParams(location.search);
    if (!next.has('as')) next.set('as', selectedBindingId);
    next.set('runtimeBindingId', anchor);
    if (employer.whatsAppAccountId) { next.delete('session'); next.set('account', employer.id); }
    navigate({ pathname: location.pathname, search: next.toString() }, { replace: true });
  }, [crewPicker, anchor, selectedBindingId, accounts.accounts, location.pathname, location.search, navigate]);
  const selectCrew = (employerBindingId: string, sender?: string) => {
    const employer = accounts.accounts.find(account => account.runtimes.some(runtime => runtime.runtimeBindingId === employerBindingId));
    if (!employer) return;
    if (employer.id === selected?.id) {
      const next = new URLSearchParams(location.search);
      if (sender) next.set('as', sender); else next.delete('as');
      navigate({ pathname: location.pathname, search: next.toString() });
    } else accounts.selectAccount(employer, false, sender ? { as: sender } : undefined);
  };
  const otherDestinations = !machineRead && groups.length ? visiblePages.filter(page => !page.workspace) : [];
  const drawer = <Drawer className="operator-mobile-nav" placement={breeze || !isMobile ? 'left' : 'bottom'}
    title={breeze || !isMobile || compactM3 ? 'Workspaces' : 'More workspaces'}
    open={mobileNav} onClose={() => setMobileNav(false)} width={breeze || !isMobile ? 'min(320px, 100vw)' : undefined}
    height={breeze || !isMobile ? undefined : 'min(70dvh, 640px)'} styles={{ body: { padding: 0 } }} destroyOnClose>
    {compactM3 && pageDestinations.length > 0 && <div className="operator-drawer-pages">{categories}</div>}
    {sections}
    {otherDestinations.length > 0 && <div className="operator-drawer-pages"><WorkspacePages label="Other destinations" destinations={otherDestinations.map(page => ({
      id: page.id, label: page.navLabel, href: hrefFor(page), active: page.id === activePageId, onClick: followPage(page),
    }))} /></div>}
    {isMobile && breeze && categories}
  </Drawer>;
  const crewContext = !machineRead && activePage?.contextPicker ? <CrewBar mode={crewPicker ? 'crew' : 'account'} accounts={accounts.accounts}
    bots={bots} selectedBindingId={selectedBindingId} senderBindingId={crewPicker ? params.get('as') : null}
    onSelectCrew={(crew, member) => selectCrew(crew.employerBindingId, member?.bindingId)}
    onSelectMember={member => accounts.selectAccount(member.account)}
    onSelectAccount={account => accounts.selectAccount(account)} /> : null;
  const pageScope = !machineRead && activePage?.runtimeContext === 'internal-multi' && activePage.renderer !== 'statistics' &&
    <Typography.Text type="secondary" className="operator-header-scope">All accounts</Typography.Text>;
  const accountMenu = <AccountMenu session={props.session} logout={props.logout} onChangePassword={() => setPasswordOpen(true)}
    desktopOptions={desktopBreeze ? {
      product: props.manifest.product, refresh: props.refresh,
    } : undefined}
    mobileMenu={compactMenu ? {
      open: mainMenuOpen, setOpen: setMainMenuOpen,
      content: <div className="operator-compact-menu">
        {crewContext}
        {compactM3 && pageScope}
        <div ref={setMenuActionsSlot} />
        <div ref={setChromeSlot} />
        <div ref={setToolsSlot} />
        {!machineRead && <NotificationBell pages={props.pages} isMobile menuItem />}
      </div>,
    } : undefined} />;
  const pageContext = <>
    {back && (!isMobile || breeze || isDetail) && <Button type="text" aria-label={`Back to ${backLabel}`} title={`Back to ${backLabel}`} icon={<ArrowLeft size={18}/>}
      onClick={() => origin && origin === back ? navigate(-1) : navigate(back, { replace: true })} />}
    {!mobileBreeze && crewContext}
    <TopContextBar pages={props.pages} activePageId={activePageId} manifest={props.manifest} />
    {!mobileBreeze && pageScope}
  </>;
  const windowToolbar = <Header ref={headerRef} className="operator-window-toolbar" aria-label="Page toolbar">
    {sidebarToggle}
    <div className="operator-window-context">{pageContext}</div>
    <div className="operator-page-actions" ref={setActionsSlot} />
    <div className="operator-chrome-actions" ref={setChromeSlot} />
    <div className="operator-header-tools" ref={setToolsSlot} />
    <div className="operator-toolbar-filters" ref={setFiltersSlot} />
    <div className="operator-window-search" ref={setSearchSlot} />
    {!machineRead && <NotificationBell pages={props.pages} isMobile={false} />}
    {accountMenu}
  </Header>;
  const header = <Header ref={headerRef} className="operator-header">
    <Space className="operator-header-main">
      {sidebarToggle}
      {isMobile && breeze && <Button type="text" icon={<MenuIcon size={20} />} onClick={() => setMobileNav(true)} aria-label="Open navigation" />}
      {pageContext}
    </Space>
    <div className="operator-header-actions">
      {!mobileBreeze && <div className="operator-chrome-actions" ref={setChromeSlot} />}
      {!mobileBreeze && <div className="operator-page-actions" ref={setActionsSlot} />}
      <div className="operator-header-tools" ref={setToolsSlot} />
      {!machineRead && <NotificationBell pages={props.pages} isMobile={isMobile} />}
      {accountMenu}
    </div>
  </Header>;
  const viewSwitcher = pageDestinations.length >= 2 && pageDestinations.length <= 5 && !isDetail;
  const moreWorkspaces = !viewSwitcher && workspaceDestinations.length > 5;
  const closeWorkspaces = () => setMobileNav(false);
  const accountHome = accountDetailHasBack && (params.has('tab') || params.has('device')) ? new URLSearchParams(fallback) : undefined;
  if (accountHome && params.has('session')) accountHome.set('session', params.get('session')!);
  const detailBack = accountDetailHasBack ? location.pathname + (accountHome?.size ? '?' + accountHome : '') : parent;
  const phoneBack = accountDetailHasBack ? detailBack : back;
  const materialPhoneHeader = <header ref={headerRef} className="operator-phone-app-bar">
    <div className="operator-phone-heading">
      <div className="operator-phone-detail-heading" ref={setDetailHeadingSlot} />
      <div className="operator-phone-default-heading">
        {phoneBack ? <Button type="text" aria-label="Back" icon={<ArrowLeft size={22} />}
          onClick={() => origin === phoneBack ? navigate(-1) : navigate(phoneBack, { replace: true })} /> :
          <Button type="text" aria-label="Open workspaces" icon={<MenuIcon size={22} />}
            aria-haspopup="dialog" aria-expanded={mobileNav} onClick={() => setMobileNav(true)} />}
        <TopContextBar pages={props.pages} activePageId={activePageId} manifest={props.manifest} />
      </div>
    </div>
    <div className="operator-phone-actions">
      <div className="operator-header-search-action" ref={setSearchActionSlot} />
      <div className="operator-phone-detail-actions" ref={setDetailActionsSlot} />
      {accountMenu}
    </div>
    <div className="operator-page-actions" ref={setActionsSlot} />
  </header>;
  const adwaitaTitle = <TopContextBar pages={props.pages} activePageId={activePageId} manifest={props.manifest} adwaita />;
  const sidebarPages = pageDestinations.length > 0 && <div className="operator-adwaita-sidebar-pages">
      <h2>{activePage?.workspace?.label}</h2>
      <AdwaitaNavigation label={pageMenuLabel} destinations={pageDestinations} />
    </div>;
  const extraPages = otherDestinations.map(page => ({
      id: page.id, label: page.navLabel, href: hrefFor(page), active: page.id === activePageId, onClick: followPage(page),
  }));
  const otherLinks = <AdwaitaNavigation label="Other destinations" destinations={extraPages} />;
  const desktopSidebar = <aside id="operator-sidebar" className="operator-sidebar" hidden={sidebarHidden}>
    {sections}
    {pageDestinations.length > 0 && <h2>{activePage?.workspace?.label}</h2>}
    {categories}
    <WorkspacePages label="Other destinations" destinations={extraPages} />
  </aside>;
  return <HeaderSlotContext.Provider value={slots}>
    <KeyboardShortcuts canSend onDismiss={dismissDetail} />
    <div className={desktopBreeze ? 'operator-window-frame' : 'operator-frame'}>
    {desktopBreeze && desktopSidebar}
    <WorkspaceShell className={`operator-shell${density ? ` operator-density-${density}` : ''}${sidebarHidden && !isMobile ? ' sidebar-hidden' : ''}`} mobile={isMobile} detail={isDetail}
      header={desktopBreeze ? null : compactM3 ? materialPhoneHeader : header}
      desktopRail navigation={desktopSidebar} drawer={isMobile ? drawer : undefined}
      desktopWindow={desktopBreeze ? {
        toolbar: windowToolbar,
        statusBar: <footer className="operator-window-status" ref={setStatusSlot} aria-label="Page status" />,
      } : undefined}
      adwaita={adwaita ? {
        sidebar: <div id="operator-sidebar">
          <AdwaitaHeaderBar title={props.manifest.product.name} />
          {workspaceLinks}
          {sidebarPages}
          {otherLinks}
        </div>,
        header: <AdwaitaHeaderBar headerRef={headerRef}
          title={adwaitaTitle}
          start={<>
            {sidebarToggle}
            {detailBack ? <Button type="text" aria-label="Back" icon={<ArrowLeft size={18} />}
              onClick={() => origin === detailBack ? navigate(-1) : navigate(detailBack, { replace: true })} /> :
              isMobile && <Button type="text" aria-label="Workspaces" icon={<PanelLeft size={18} />} onClick={() => setMobileNav(true)} />}
            {!compactAdwaita && crewContext}
            <div className="operator-page-actions" ref={setActionsSlot} />
          </>}
          end={<>
            {compactAdwaita ? <div className="operator-header-search-action" ref={setSearchActionSlot} /> : <>
              <div className="operator-chrome-actions" ref={setChromeSlot} />
              <div className="operator-header-tools" ref={setToolsSlot} />
              {!machineRead && <NotificationBell pages={props.pages} isMobile={isMobile} />}
            </>}
            {accountMenu}
          </>} />,
        bottom: <AdwaitaNavigation variant="bottom" label={viewSwitcher ? pageMenuLabel : 'Workspaces'}
          destinations={viewSwitcher ? pageDestinations : mobileDestinations.slice(0, moreWorkspaces ? 4 : 5)}
          trailing={moreWorkspaces && <button type="button" aria-pressed={workspaceDestinations.slice(4).some(destination => destination.active)}
            onClick={() => setMobileNav(true)}>
            <span className="adwaita-navigation-icon" aria-hidden="true"><Ellipsis size={19} /></span>
            <span>More</span>
          </button>} />,
        mobileSidebarOpen: mobileNav,
        mobileSidebar: <>
          <AdwaitaHeaderBar title="Workspaces" start={<Button type="text" aria-label="Back to workspace"
            icon={<ArrowLeft size={18} />} onClick={closeWorkspaces} />} />
          {workspaceLinks}
          {sidebarPages}
          {otherLinks}
        </>,
      } : undefined}
      chromePanel={desktopBreeze ? <div className="operator-page-banner" ref={setBannerSlot} /> : <div className="operator-chrome-panel">
        <div className={adwaita ? 'operator-adwaita-banner operator-page-banner' : 'operator-page-banner'} ref={setBannerSlot} />
        {!isMobile && <div className="operator-desktop-search" ref={setSearchSlot} />}
        {mobileBreeze && <div className="operator-page-tools">
          {crewContext}{pageScope}
          <div className="operator-chrome-actions" ref={setChromeSlot} />
        </div>}
        <div className="operator-desktop-filters" ref={setFiltersSlot} />
      </div>}
      mobileNavigation={<WorkspaceMobileBar destinations={mobileDestinations} label="Workspaces" moreLabel="More"
        moreOpen={mobileNav} allowMore={!machineRead && groups.length > 0} onMore={() => setMobileNav(true)} />}
      mobileActions={<div className="operator-bottom-actions" data-workspace-area="mobile-actions"><div className="operator-page-actions" ref={setActionsSlot} /></div>}>
      {localSignIn ? <ChangePasswordModal open={passwordOpen} onClose={() => setPasswordOpen(false)} /> : null}
      <Content ref={content} className="operator-content" onFocusCapture={event => {
        const node = event.target as HTMLElement;
        for (const attr of ['id','href','aria-label','name']) {
          const value = node.getAttribute(attr);
          if (value) { focus.current.set(url, '[' + attr + '="' + CSS.escape(value) + '"]'); break; }
        }
      }} onClick={event => {
        if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        const link = (event.target as Element).closest<HTMLAnchorElement>('a[href]');
        if (!link || link.target || link.hasAttribute('download') || link.origin !== window.location.origin) return;
        if (props.pages.some(page => page.path === link.pathname || page.routeAliases?.some(alias => alias.path === link.pathname))) {
          event.preventDefault(); navigate(link.pathname + link.search + link.hash);
        }
      }}>
        {props.children}
      </Content>
    </WorkspaceShell>
    </div>
  </HeaderSlotContext.Provider>;
}

const VIEW_ICONS: Partial<Record<OperatorConsolePageDescriptor['renderer'], Parameters<typeof navIcon>[0]>> = {
  activity: 'activity',
  chatArchive: 'database',
  controls: 'settings',
  conversations: 'messages',
  notifications: 'activity',
  overview: 'home',
  pluginCatalog: 'plugins',
  scopes: 'bot',
  statistics: 'activity',
  whatsAppAccountsProviders: 'devices',
};

function pageSort(left: OperatorConsolePageDescriptor, right: OperatorConsolePageDescriptor): number {
  return left.order - right.order || left.navLabel.localeCompare(right.navLabel);
}
