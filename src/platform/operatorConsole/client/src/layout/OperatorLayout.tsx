import { WabpMark } from '../components/WabpMark';
import type { ReactElement, ReactNode } from 'react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, Drawer, Grid, Layout, Menu, SkinLabel, Space, Typography, useSkin } from '@m3/ui';
import { ArrowLeft, Menu as MenuIcon, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import type { OperatorConsoleManifest, OperatorConsolePageDescriptor, OperatorConsoleSession, RuntimeContextSelection } from '../types';
import { ChangePasswordModal } from '../components/ChangePasswordModal';
import { pageIdForPath, routeForPage } from '../app/paths';
import { useAccountContext } from '../app/AccountContext';
import { TopContextBar } from './TopContextBar';
import { NotificationBell } from './NotificationBell';
import { CrewBar } from './CrewBar';
import { crewAnchor } from '../app/accountSelection';
import { WorkspaceMenu } from './WorkspaceMenu';
import { AccountMenu } from './AccountMenu';
import { HeaderSlotContext } from './HeaderSlots';

const { Header, Sider, Content } = Layout;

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
  const [sectionsCollapsed, setSectionsCollapsed] = useState(false);
  const [mobileNav, setMobileNav] = useState(false);
  const { skin } = useSkin();
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null);
  const [toolsSlot, setToolsSlot] = useState<HTMLElement | null>(null);
  // 12-10: the header's height for what sticks below it (the structured editor's panel, the messages rail): a page
  // description makes the header taller, and a fixed offset let it cover the panel's top (move and remove buttons).
  const headerRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const header = headerRef.current;
    if (!header || typeof ResizeObserver === 'undefined') return undefined;
    const publish = () => document.documentElement.style.setProperty('--operator-header-height', `${Math.ceil(header.getBoundingClientRect().height)}px`);
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(header);
    return () => observer.disconnect();
  }, []);
  const screens = Grid.useBreakpoint();
  const isMobile = screens.lg === false || (screens.lg === undefined && window.innerWidth < 992);
  const location = useLocation();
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
  let parent = '';
  if (props.pages.some(page => page.path === target.split('?')[0])) parent = target;
  else if (activePage?.renderer === 'conversations' && params.has('chatId')) {
    fallback.set('inbox', 'list'); parent = activePage.path + '?' + fallback;
  } else if (activePage?.renderer === 'pluginTool') {
    const settings = props.pages.find(page => page.renderer === 'pluginSettings' && page.rendererOptions?.pluginId === activePage.rendererOptions?.pluginId);
    if (settings) { fallback.set('tab', 'tools'); if (params.has('scopeId')) fallback.set('scopeId', params.get('scopeId')!); parent = settings.path + '?' + fallback; }
  } else if (activePage?.rendererOptions?.accountSetting && accounts.settingsPage) parent = accounts.settingsPage.path + '?' + fallback;
  else if (activePage && ['unitId','scopeId','chatId','person'].some(key => params.has(key))) parent = activePage.path + '?' + fallback;
  const accountDetailHasBack = activePage?.renderer === 'whatsAppAccountsProviders' && selected &&
    ['account', 'session', 'runtimeBindingId', 'tab'].some(key => params.has(key));
  const back = accountDetailHasBack ? '' : origin || parent;
  const backLabel = props.pages.find(page => page.path === back.split('?')[0])?.navLabel ?? 'previous page';
  const focus = useRef(new Map<string, string>());
  const positions = useRef(new Map<string, number>());
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = content.current;
    const key = location.pathname + location.search;
    if (!element) return;
    const previous = positions.current.get(key) ?? 0;
    element.scrollTop = previous;
    const focusSelector = focus.current.get(key);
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
  const collapsed = !isMobile && sectionsCollapsed;
  // USER 12-14 review: the drawer's own control collapses it (no second menu button beside a visible drawer).
  const collapseToggle = isMobile ? null : <Button type="text" className="operator-collapse-toggle"
    icon={sectionsCollapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
    aria-label={sectionsCollapsed ? 'Expand navigation' : 'Collapse navigation'} title={sectionsCollapsed ? 'Expand navigation' : 'Collapse navigation'}
    onClick={() => setSectionsCollapsed(value => !value)} />;
  const sections = <>
    <div className="operator-brand"><WabpMark size={30} />{!collapsed ? <Typography.Text strong>{props.manifest.product.name}</Typography.Text> : null}{collapseToggle}</div>
    {!machineRead && groups.length ? <WorkspaceMenu key={storageKey} storageKey={storageKey} collapsed={collapsed}
      selected={workspaceId ?? activePageId} groups={groups}
      hrefFor={id => hrefFor(workspaceTargets.get(id)!, true)} onNavigate={() => setMobileNav(false)} /> :
      <Menu className="operator-nav-menu" theme="dark" mode="inline" inlineCollapsed={collapsed}
        selectedKeys={[workspaceId ?? activePageId]} items={(machineRead
          ? props.pages.filter(page => page.path === '/bot/access' || page.path === '/plugins/wabs') : visiblePages)
          .map(page => ({ key: page.id, label: page.navLabel, onClick: () => navigateToPage(page) }))} />}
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
  return <HeaderSlotContext.Provider value={{ actions: actionsSlot, tools: toolsSlot }}><Layout className="operator-shell">
    {!isMobile ? <Sider width={skin === 'breeze' ? 232 : 288} collapsedWidth={80} collapsed={sectionsCollapsed} className="operator-sider operator-sections-sider">{sections}</Sider> : null}
    <Drawer className="operator-mobile-nav" placement="left" title="Workspaces" open={mobileNav}
      onClose={() => setMobileNav(false)} width="min(320px, 100vw)" styles={{ body: { padding: 0 } }} destroyOnClose>{sections}</Drawer>
    <Layout>
      <Header ref={headerRef} className="operator-header">
        <Space className="operator-header-main">
          {isMobile ? <Button type="text" icon={<MenuIcon size={20} />} onClick={() => setMobileNav(true)} aria-label="Open navigation" /> : null}
          {back && <Button type="text" aria-label={`Back to ${backLabel}`} title={`Back to ${backLabel}`} icon={<ArrowLeft size={18}/>}
            onClick={() => origin ? navigate(-1) : navigate(parent, { replace: true })} />}
          <TopContextBar pages={props.pages} activePageId={activePageId} manifest={props.manifest} />
        </Space>
        <div className="operator-header-actions">
          <div className="operator-page-actions" ref={setActionsSlot} />
          <div className="operator-header-tools" ref={setToolsSlot} />
          {machineRead ? null : <NotificationBell pages={props.pages} isMobile={isMobile} />}
          <AccountMenu session={props.session} logout={props.logout} onChangePassword={() => setPasswordOpen(true)} />
        </div>
      </Header>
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
        {!machineRead && activePage?.contextPicker ? <CrewBar mode={crewPicker ? 'crew' : 'account'} accounts={accounts.accounts}
          bots={bots} selectedBindingId={selectedBindingId} senderBindingId={crewPicker ? new URLSearchParams(location.search).get('as') : null}
          onSelectCrew={(crew, member) => selectCrew(crew.employerBindingId, member?.bindingId)}
          onSelectMember={member => accounts.selectAccount(member.account)}
          onSelectAccount={account => accounts.selectAccount(account)} /> : null}
        {activePage?.runtimeContext === 'internal-multi' && activePage.renderer !== 'statistics' ? <div className="operator-page-scope">All accounts</div> : null}
        {activePage?.workspace && localPages.length > 0 && (localPages.length > 1 || activePage.navHidden) ? <nav className="operator-local-nav" aria-label={`${activePage.workspace.label} navigation`}>
          {localPages.map(page => <a key={page.id} href={hrefFor(page)} aria-current={page.id === activePageId || page.id === activePage.navParentId ? 'page' : undefined}
            onClick={event => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              navigateToPage(page);
            }}><SkinLabel>{page.navLabel}</SkinLabel></a>)}
        </nav> : null}
        {props.children}
      </Content>
    </Layout>
  </Layout></HeaderSlotContext.Provider>;
}

function pageSort(left: OperatorConsolePageDescriptor, right: OperatorConsolePageDescriptor): number {
  return left.order - right.order || left.navLabel.localeCompare(right.navLabel);
}
