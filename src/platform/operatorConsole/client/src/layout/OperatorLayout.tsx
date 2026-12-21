import { headerLabel } from '../components/headerLabel';
import { isSymbolicIconName, SymbolicIcon } from '../components/SymbolicIcon';
import { platformExpansion } from '../../../brand';
import { useConversationSplit } from '../../../../integrations/archiveClient';
import type { ReactElement, ReactNode } from 'react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  DialogPanel, AdwaitaHeaderBar, AdwaitaNavigation, Button, KeyboardShortcuts, WorkspacePages, WorkspaceShell,
  useAppearance, type WorkspaceDestination, Sheet, SheetClose, SheetContent, SheetDescription, SheetTitle,
  LayoutContent as Content, useBreakpoint,
} from '#ui';
import { ArrowLeft, List, PanelLeft } from "../components/ActionSymbols";
import { X } from "#ui/icons";
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import type { OperatorConsoleManifest, OperatorConsolePageDescriptor, OperatorConsoleSession, RuntimeContextSelection } from '../types';
import { WaapMark } from '../components/WaapMark';
import { ChangePasswordModal } from '../components/ChangePasswordModal';
import { conversationBackSearch, pageIdForPath, routeForPage } from '../app/paths';
import { useAccountContext } from '../app/AccountContext';
import { TopContextBar } from './TopContextBar';
import { NotificationBell } from './NotificationBell';
import { CrewBar } from './CrewBar';
import { crewAnchor } from '../app/accountSelection';

import { rootViewSlot } from './navigationPolicy';
import { MobileSections } from './MobileSections';
import { WorkspaceMenu } from './WorkspaceMenu';
import { useWorkspaceOrder } from './workspaceOrder';
import { navIcon } from '../components/NavigationIcon';
import { AccountMenu } from './AccountMenu';
import { HeaderSlotContext } from './HeaderSlots';

const productTagline = platformExpansion.en;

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
  const { density, resolvedTheme } = useAppearance();
  useEffect(() => {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (meta) meta.content = getComputedStyle(document.documentElement).backgroundColor;
  }, [resolvedTheme]);
  const [switcher, setSwitcher] = useState<HTMLElement | null>(null);
  const [selectionSlot, setSelectionSlot] = useState<HTMLElement | null>(null);
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null);
  const [menuActionsSlot, setMenuActionsSlot] = useState<HTMLElement | null>(null);
  const [toolsSlot, setToolsSlot] = useState<HTMLElement | null>(null);
  const [viewsSlot, setViewsSlot] = useState<HTMLElement | null>(null);
  const [workspaceActions, setWorkspaceActions] = useState<HTMLElement | null>(null);
  const [searchActionSlot, setSearchActionSlot] = useState<HTMLElement | null>(null);
  const [filtersSlot, setFiltersSlot] = useState<HTMLElement | null>(null);
  const [searchSlot, setSearchSlot] = useState<HTMLElement | null>(null);
  const [bannerSlot, setBannerSlot] = useState<HTMLElement | null>(null);
  const screens = useBreakpoint();
  const isMobile = screens.lg === false || (screens.lg === undefined && window.innerWidth < 992);
  const conversationSplit = useConversationSplit();
  const compactMenu = isMobile;
  const workspaceTrigger = useRef<HTMLButtonElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const header = headerRef.current;
    if (!header || typeof ResizeObserver === 'undefined') return undefined;
    // Kit overflow controls can mount after page data and actions arrive.
    const labelIcons = () => {
      for (const button of header.querySelectorAll<HTMLButtonElement>('button:has(svg)')) {
        const name = button.getAttribute('aria-label') || button.title || button.textContent?.trim();
        if (!name) continue;
        if (!button.title) button.title = name;
        if (!button.hasAttribute('aria-label') && !button.textContent?.trim()) button.setAttribute('aria-label', name);
      }
    };
    labelIcons();
    const actions = new MutationObserver(labelIcons);
    actions.observe(header, { childList: true, subtree: true });
    const publish = () => document.documentElement.style.setProperty('--operator-header-height', `${Math.ceil(header.getBoundingClientRect().height)}px`);
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(header);
    return () => { observer.disconnect(); actions.disconnect(); };
  }, [isMobile]);
  const slots = useMemo(() => ({
    switcher, views: viewsSlot, selection: selectionSlot, primary: actionsSlot, menuActions: menuActionsSlot, tools: toolsSlot, workspaceActions,
    searchAction: searchActionSlot,
    filters: filtersSlot, search: searchSlot, banner: bannerSlot,
    dismissMenu: compactMenu ? () => setMainMenuOpen(false) : undefined,
  }), [switcher, selectionSlot, actionsSlot, menuActionsSlot, toolsSlot, viewsSlot, workspaceActions, searchActionSlot, filtersSlot, searchSlot, bannerSlot, compactMenu]);
  const location = useLocation();
  useEffect(() => setMainMenuOpen(false), [location.key, compactMenu]);
  const navigate = useNavigate();
  const accounts = useAccountContext();
  const selected = accounts.selectedAccount;
  const activePageId = pageIdForPath(location.pathname, props.pages) || props.pages[0]?.id || '';
  const activePage: (OperatorConsolePageDescriptor & { pageContext?: 'general' | 'crew' | 'bot' }) | undefined = props.pages.find(page => page.id === activePageId);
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
  for (const key of ['account','runtimeBindingId','owners']) if (params.get(key)) fallback.set(key, params.get(key)!);
  const standaloneArchive = activePage?.rendererOptions?.management === true && activePage.renderer === 'chatArchive';
  const returnPage = props.pages.find(page => page.path === target.split('?')[0]);
  let parent = '';
  if (returnPage && (!standaloneArchive || returnPage.renderer === 'conversations')) parent = target;
  else if (standaloneArchive) parent = '';
  else if (activePage?.renderer === 'conversations' && params.has('chatId')) {
    if (!conversationSplit) parent = activePage.path + '?' + conversationBackSearch(params);
  } else if (activePage?.renderer === 'pluginExtension' || activePage?.renderer === 'pluginTool') {
    const settings = props.pages.find(page => page.renderer === 'pluginSettings' && page.rendererOptions?.pluginId === activePage.rendererOptions?.pluginId);
    if (settings) { fallback.set('tab', 'extensions'); if (params.has('profileId')) fallback.set('profileId', params.get('profileId')!); parent = settings.path + '?' + fallback; }
  } else if (activePage?.rendererOptions?.accountSetting && accounts.settingsPage) parent = accounts.settingsPage.path + '?' + fallback;
  else if (activePage?.renderer === 'pluginCatalog' && params.has('plugin')) {
    const directory = new URLSearchParams(params);
    directory.delete('plugin');
    directory.delete('tab');
    parent = activePage.path + (directory.size ? '?' + directory : '');
  }
  else if (activePage?.navHidden && activePage.navParentId) {
    const parentPage = props.pages.find(page => page.id === activePage.navParentId);
    if (parentPage) {
      const profileId = params.get('profileId');
      if (profileId && parentPage.renderer === 'scopes') fallback.set('profileId', profileId);
      parent = routeForPage(parentPage) + (fallback.size ? '?' + fallback : '');
      // The profile list can have an implicit runtime. Restore its exact history entry when possible.
      if (profileId && origin.split('?')[0] === parentPage.path &&
          new URLSearchParams(origin.split('?')[1]).get('profileId') === profileId) parent = origin;
    }
  }
  else if (activePage?.renderer === 'crews' && ['botId', 'crewId', 'runtimeBindingId'].some(key => params.has(key))) {
    parent = activePage.path;
  }
  else if (activePage && ['unitId','profileId','chatId','person','operationId','crewId'].some(key => params.has(key))) parent = activePage.path + '?' + fallback;
  const accountDetailHasBack = activePage?.renderer === 'whatsAppAccountsProviders' && selected &&
    ['account', 'session', 'runtimeBindingId', 'tab'].some(key => params.has(key));
  const isDetail = Boolean(parent || activePage?.navHidden && activePage.navParentId || accountDetailHasBack);
  const returnFocus = useRef(false);
  const dismissDetail = () => {
    const next = new URLSearchParams(window.location.search);
    if (activePage?.renderer === 'conversations' && next.has('chatId')) {
      const back = conversationBackSearch(next);
      returnFocus.current = !back.has('chatId');
      const destination = location.pathname + '?' + back;
      if (origin === destination) navigate(-1);
      else navigate(destination, { replace: true });
      return true;
    }
    if (returnPage && parent === target) return false;
    if (activePage?.renderer === 'scopes' && (next.has('unitId') || next.has('profileId'))) {
      returnFocus.current = true;
      navigate({ pathname: location.pathname, search: fallback.toString() }, { replace: true });
      return true;
    }
    if (activePage?.renderer === 'pluginCatalog' && next.has('plugin')) {
      for (const key of ['profileId', 'plugin', 'tab']) next.delete(key);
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
    if (!reopen && activePage?.navParentId === page.id && params.has('profileId')) {
      const parentParams = new URLSearchParams(fallback);
      parentParams.set('profileId', params.get('profileId')!);
      return routeForPage(page) + '?' + parentParams;
    }
    const saved = page.workspace && (page.workspace.id === workspaceId ? url : visited.current.get(page.workspace.id));
    const query = new URLSearchParams();
    const members = props.runtimeContext.state?.bots ?? [];
    const current = members.find(b => b.runtimeBindingId === accounts.choices.crew)
      ?? members.find(b => b.runtimeBindingId === props.runtimeContext.selectedRuntimeBindingId);
    if (current && page.contextPicker) {
      const anchor = current.crew?.employerBindingId ?? current.runtimeBindingId;
      const preferred = accounts.choices['bot/' + (current.crew?.crewId ?? anchor)];
      const member = members.find(b => b.runtimeBindingId === preferred && crewAnchor(members, b.runtimeBindingId) === anchor);
      query.set('runtimeBindingId', page.contextPicker === 'account' && member ? member.runtimeBindingId : anchor);
    }
    if(reopen && saved && !page.contextPicker && !saved.includes('runtimeBindingId=') && !saved.includes('account=')) return saved;
    return routeForPage(page) + (query.size ? '?' + query : '');
  };
  const workspaceTargets = new Map<string, OperatorConsolePageDescriptor>();
  for (const page of visiblePages) {
    if (page.workspace && !workspaceTargets.has(page.workspace.id)) workspaceTargets.set(page.workspace.id, page);
  }
  const groups = [...workspaceTargets.values()].flatMap(page => page.workspace ? [page.workspace] : []);
  const storageKey = 'wabp.workspaceOrder.v1.' + JSON.stringify([props.session?.provider, props.session?.operatorId]);
  const workspaceOrder = useWorkspaceOrder(storageKey, Boolean(props.session?.operatorId) && !machineRead);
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
  }, [activePageId, isMobile, sidebarHidden]);
  const sidebarToggle = !isMobile && <Button variant="text" icon={<PanelLeft size={18} />}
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
  const navPages = machineRead ? props.pages.filter(page => page.path === '/bot/access' || page.path === '/plugins/waaps') : visiblePages;
  let activeSection = activePage;
  const ancestors = new Set<string>();
  while (activeSection?.navHidden && activeSection.navParentId && !ancestors.has(activeSection.id)) {
    ancestors.add(activeSection.id);
    const parentId = activeSection.navParentId;
    activeSection = props.pages.find(page => page.id === parentId);
  }
  const pageDestinations = activePage?.workspace && (localPages.length > 1 || activePage.navHidden)
    ? localPages.map(page => ({
      id: page.id, href: hrefFor(page),
      label: isMobile && typeof page.rendererOptions?.mobileNavLabel === 'string' ? page.rendererOptions.mobileNavLabel : headerLabel(page.navLabel),
      active: page.id === activeSection?.id, onClick: followPage(page),
      icon: isSymbolicIconName(page.id) ? <SymbolicIcon name={page.id} /> : navIcon(page.accountNavigation?.icon ?? VIEW_ICONS[page.renderer]) ?? <List size={16} />,
    })) : [];
  const pageMenuLabel = `${activePage?.workspace?.label ?? 'Workspace'} pages`;
  const [ordering, setOrdering] = useState(false);
  const workspaceLinks = !machineRead && groups.length ? <WorkspaceMenu key={storageKey} saved={workspaceOrder.saved} onReorder={workspaceOrder.reorder} collapsed={false}
      selected={workspaceId ?? activePageId} groups={groups}
      hrefFor={id => hrefFor(workspaceTargets.get(id)!, true)} onNavigate={() => setMobileNav(false)} /> :
      <AdwaitaNavigation className="operator-nav-menu" label="Operator pages"
        destinations={navPages.map(page => ({
          id: page.id, label: headerLabel(page.navLabel), href: hrefFor(page),
          active: page.id === (workspaceId ?? activePageId), onClick: followPage(page),
        }))} />;
  const fixedDetail = Boolean(params.has('unitId') || (params.has('profileId') && activePage?.id !== 'work-queues' && activePage?.id !== 'chat-archive'));
  const context = activePage?.pageContext
    ?? (activePage?.contextPicker === 'account' ? 'bot' : activePage?.contextPicker ?? 'general');
  const crewPicker = context === 'crew' && !fixedDetail;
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
    if (next.has('chatId') && !next.has('as')) next.set('as', selectedBindingId);
    next.set('runtimeBindingId', anchor);
    if (employer.whatsAppAccountId) { next.delete('session'); next.set('account', employer.id); }
    navigate({ pathname: location.pathname, search: next.toString() }, { replace: true });
  }, [crewPicker, anchor, selectedBindingId, accounts.accounts, location.pathname, location.search, navigate]);
  const management = activePage?.id === 'scopes';
  const allOwners = management && params.get('owners') === 'all';
  const selectCrew = (id: string) => {
    const next = new URLSearchParams();
    if (management && params.get('view') === 'unassigned') next.set('view', 'unassigned');
    if (!id) next.set('owners', 'all');
    else {
      accounts.remember('crew', id);
      next.set('runtimeBindingId', id);
    }
    navigate({ pathname: location.pathname, search: next.toString() });
  };
  const otherDestinations = !machineRead && groups.length ? visiblePages.filter(page => !page.workspace) : [];
  const pagePicker = !machineRead && !fixedDetail && (crewPicker || context === 'bot') ?
    <CrewBar mode={crewPicker ? 'crew' : 'account'} accounts={accounts.accounts}
      bots={bots} selectedBindingId={allOwners ? '' : selectedBindingId} allowAll={management}
      onSelectCrew={crew => selectCrew(crew.employerBindingId)}
      onAll={() => selectCrew('')}
      onSelectMember={member => accounts.selectAccount(member.account)}
      onSelectAccount={account => accounts.selectAccount(account)} /> : null;
  const drawer = isMobile && <Sheet open={mobileNav} onOpenChange={setMobileNav}>
    <SheetContent data-ui="drawer" finalFocus={workspaceTrigger} className="operator-mobile-nav">
      <div className="operator-drawer-brand">
        <WaapMark size={28} />
        <div>
          <SheetTitle>{props.manifest.product.name}</SheetTitle>
          <SheetDescription>{productTagline}</SheetDescription>
        </div>
        <span data-ui="drawer-close"><SheetClose aria-label="Close workspaces" title="Close workspaces"><X size={20} /></SheetClose></span>
      </div>
      {workspaceLinks}
      {otherDestinations.length > 0 && <WorkspacePages label="Other destinations" destinations={otherDestinations.map(page => ({
        id: page.id, label: headerLabel(page.navLabel), href: hrefFor(page), active: page.id === activePageId, onClick: followPage(page),
      }))} />}
    </SheetContent>
  </Sheet>;
  const accountMenu = <AccountMenu onNavigation={!machineRead && groups.length ? () => setOrdering(true) : undefined} session={props.session} logout={props.logout} onChangePassword={() => setPasswordOpen(true)}
    mobileMenu={compactMenu ? {
      open: mainMenuOpen, setOpen: setMainMenuOpen,
      content: <div className="operator-compact-menu">
        <div ref={setMenuActionsSlot} />
        <div ref={setToolsSlot} />
        {!machineRead && <NotificationBell pages={props.pages} isMobile menuItem />}
      </div>,
    } : undefined} />;
  const accountHome = accountDetailHasBack && (params.has('tab') || params.has('device')) ? new URLSearchParams(fallback) : undefined;
  if (accountHome && params.has('session')) accountHome.set('session', params.get('session')!);
  const detailBack = accountDetailHasBack ? location.pathname + (accountHome?.size ? '?' + accountHome : '') : parent;
  const goBack = () => {
    if (dismissDetail()) return;
    if (origin === detailBack) navigate(-1);
    else navigate(detailBack, { replace: true });
  };
  const workspaceName = activePage?.workspace?.label ?? activePage?.title ?? props.manifest.product.name;
  // Page destinations already occupy the sidebar or bottom bar. Never stack a second switcher there.
  const rootSlot = rootViewSlot(pageDestinations.length, Boolean(pagePicker), isDetail, !isMobile && Boolean(screens.xl));
  const sectionBar = <MobileSections key={workspaceId} sections={pageDestinations} label={pageMenuLabel} />;
  const phoneHeader = <header ref={headerRef} className="operator-phone-app-bar">
    <Button ref={workspaceTrigger} variant="text" aria-label="Open workspaces" title="Open workspaces" icon={<PanelLeft size={22} />}
      aria-haspopup="dialog" aria-expanded={mobileNav} onClick={() => setMobileNav(true)} />
    {isDetail && detailBack && <Button variant="text" aria-label="Back" title="Back" data-keyboard-back icon={<ArrowLeft size={22} />}
      onClick={goBack} />}
    <div className="operator-page-actions" ref={setActionsSlot} />
    <div className="operator-phone-heading">
      <h1 className="workspace-title">{isDetail || !pageDestinations.length ? activePage?.title ?? workspaceName : workspaceName}</h1>
    </div>
    <div className="operator-phone-actions">
      <div className="operator-header-search-action" ref={setSearchActionSlot} />
      {accountMenu}
    </div>
  </header>;
  const adwaitaTitle = <TopContextBar pages={props.pages} activePageId={activePageId} manifest={props.manifest} />;
  const sidebarPages = pageDestinations.length > 0 && <div className="operator-adwaita-sidebar-pages">
      <h2>{activePage?.workspace?.label}</h2>
      <AdwaitaNavigation label={pageMenuLabel} destinations={pageDestinations} />
    </div>;
  const extraPages = otherDestinations.map(page => ({
      id: page.id, label: headerLabel(page.navLabel), href: hrefFor(page), active: page.id === activePageId, onClick: followPage(page),
  }));
  const otherLinks = <AdwaitaNavigation label="Other destinations" destinations={extraPages} />;
  return <HeaderSlotContext.Provider value={slots}>
    <KeyboardShortcuts canSend onDismiss={dismissDetail} />
    <div className="operator-frame">
    <WorkspaceShell className={`operator-shell${density ? ` operator-density-${density}` : ''}${sidebarHidden && !isMobile ? ' sidebar-hidden' : ''}`} mobile={isMobile} detail={!isMobile && isDetail} adwaita={{
        sidebar: <div id="operator-sidebar">
          <AdwaitaHeaderBar title={
            <div className="operator-sidebar-brand"><WaapMark size={24} /><strong className="operator-product-name">{props.manifest.product.name}</strong></div>
          } />
          <div className="sidebar-destinations">
          <h2 className="pref-nav-label">Workspaces</h2>
          {workspaceLinks}
          {sidebarPages}
          {extraPages.length > 0 && <><h2 className="pref-nav-label">Other</h2>{otherLinks}</>}
          </div>
          {!isMobile && !sidebarHidden && <footer className="pref-account">
            <div className="pref-remote" ref={setToolsSlot} />
          </footer>}
        </div>,
        header: isMobile ? phoneHeader : <AdwaitaHeaderBar headerRef={headerRef}
          title={<>{rootSlot === 'header' && <div className="pref-switcher" ref={setSwitcher} />}
            <div className="page-context">{adwaitaTitle}</div></>}
          start={<>
            {sidebarToggle}
            {detailBack && <Button variant="text" aria-label="Back" title="Back" data-keyboard-back icon={<ArrowLeft size={18} />}
              onClick={goBack} />}
            <div className="operator-page-actions" ref={setActionsSlot} />
          </>}
          end={<>
            <div className="operator-header-search-action" ref={setSearchActionSlot} />
            {sidebarHidden && <div className="operator-header-tools" ref={setToolsSlot} />}
            {!machineRead && <NotificationBell pages={props.pages} isMobile={isMobile} />}
            {accountMenu}
          </>} />,
        bottom: sectionBar,
      }}
      chromePanel={<div className="operator-chrome-panel">
        <div className="operator-adwaita-banner operator-page-banner" ref={setBannerSlot} />
        <div className="operator-page-tools">
          {pagePicker && <div className="workspace-scope">{pagePicker}</div>}
          <div className="workspace-views pref-switcher" ref={setViewsSlot} />
          <div className="operator-chrome-actions" ref={setWorkspaceActions} />
        </div>
        {!isMobile && <div className="operator-desktop-search" ref={setSearchSlot} />}
        <div className="operator-desktop-filters" ref={setFiltersSlot} />
      </div>}>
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
      <div className="pref-selection-slot" ref={setSelectionSlot} />
      {rootSlot === 'bottom' && <div className="pref-switcher pref-bottom" ref={setSwitcher} />}
    </WorkspaceShell>
    {drawer}
    {ordering && <DialogPanel open title="Navigation Preferences" onDismiss={() => setOrdering(false)}>
      <p>Drag workspaces to change their order.</p>
      <WorkspaceMenu editing saved={workspaceOrder.saved} onReorder={workspaceOrder.reorder} collapsed={false}
        selected={workspaceId ?? activePageId} groups={groups} hrefFor={id => hrefFor(workspaceTargets.get(id)!, true)}
        onNavigate={() => setOrdering(false)} />
    </DialogPanel>}
    </div>
  </HeaderSlotContext.Provider>;
}

const VIEW_ICONS: Partial<Record<OperatorConsolePageDescriptor['renderer'], Parameters<typeof navIcon>[0]>> = {
  chatArchive: 'database',
  controls: 'settings',
  conversations: 'messages',
  notifications: 'attention',
  pluginCatalog: 'plugins',
  scopes: 'bot',
  statistics: 'activity',
  whatsAppAccountsProviders: 'devices',
};

function pageSort(left: OperatorConsolePageDescriptor, right: OperatorConsolePageDescriptor): number {
  return left.order - right.order || left.navLabel.localeCompare(right.navLabel);
}
