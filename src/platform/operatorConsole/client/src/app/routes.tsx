import type { ReactElement } from 'react';
import { Result } from 'antd';
import { useLocation } from 'react-router-dom';
import type { OperatorConsoleActionDescriptor, OperatorConsoleManifest, OperatorConsolePageDescriptor } from '../types';
import { pageIdForPath } from './paths';
import { HomePage } from '../pages/home/HomePage';
import { ResourcePage } from '../pages/runtime/ResourcePage';
import { ControlsPage } from '../pages/runtime/ControlsPage';
import { ContainerRuntimePage } from '../pages/runtime/ContainerRuntimePage';
import { RemoteAccessPage } from '../pages/runtime/RemoteAccessPage';
import { LanguagePage } from '../pages/runtime/LanguagePage';
import { ProfilesPage } from '../pages/accounts/ProfilesPage';
import { GroupsPage } from '../pages/groups/GroupsPage';
import { ScopesPage } from '../pages/groups/ScopesPage';
import { PluginsPage } from '../pages/plugins/PluginsPage';
import { ArchivePage } from '../pages/archive/ArchivePage';
import { AccessPage } from '../pages/access/AccessPage';
import { ObservabilityPage } from '../pages/observability/ObservabilityPage';
import { DeveloperToolsPage } from '../pages/developer/DeveloperToolsPage';
import { PluginSideloadPage } from '../pages/developer/PluginSideloadPage';

export interface RoutedPageProps {
  manifest: OperatorConsoleManifest;
  page: OperatorConsolePageDescriptor;
  actions: OperatorConsoleActionDescriptor[];
  refreshKey: number;
  onAuthLost: () => void;
}

export function PageRouter(props: {
  manifest: OperatorConsoleManifest;
  pages: OperatorConsolePageDescriptor[];
  refreshKey: number;
  onAuthLost: () => void;
}): ReactElement {
  const location = useLocation();
  const pageId = pageIdForPath(location.pathname, props.pages);
  const page = props.pages.find((candidate) => candidate.id === pageId)
    ?? props.pages.find((candidate) => candidate.id === 'overview')
    ?? props.pages[0];

  if (!page) {
    return <Result status="404" title="No pages registered" />;
  }

  const routedProps: RoutedPageProps = {
    manifest: props.manifest,
    page,
    actions: actionsForPage(props.manifest, page),
    refreshKey: props.refreshKey,
    onAuthLost: props.onAuthLost
  };

  if (location.pathname === '/developer/actions') {
    return <DeveloperToolsPage {...routedProps} mode="actions" />;
  }
  if (location.pathname === '/developer/plugin-sideload') {
    return <PluginSideloadPage {...routedProps} />;
  }
  if (page.id === 'platform-remote-access') {
    return <RemoteAccessPage {...routedProps} />;
  }
  if (page.id === 'platform-language') {
    return <LanguagePage {...routedProps} />;
  }

  switch (page.renderer) {
    case 'overview':
      return <HomePage {...routedProps} />;
    case 'platformSettings':
      return <ControlsPage {...routedProps} />;
    case 'containerRuntime':
      return <ContainerRuntimePage {...routedProps} />;
    case 'waAccountsBotProfiles':
      return <ProfilesPage {...routedProps} />;
    case 'groupsScopes':
    case 'groups':
      return <GroupsPage {...routedProps} />;
    case 'scopes':
      return <ScopesPage {...routedProps} />;
    case 'pluginCatalog':
      return <PluginsPage {...routedProps} mode="catalog" />;
    case 'pluginManagement':
    case 'plugins':
      return <PluginsPage {...routedProps} mode="installed" />;
    case 'chatArchive':
      return <ArchivePage {...routedProps} />;
    case 'permissions':
      return <AccessPage {...routedProps} />;
    case 'auditOps':
    case 'audit':
    case 'outbox':
      return <ObservabilityPage {...routedProps} />;
    case 'advancedCatalog':
    case 'catalog':
    case 'commandParity':
    case 'commands':
      return <DeveloperToolsPage {...routedProps} mode={page.renderer === 'commandParity' || page.renderer === 'commands' ? 'commands' : 'catalog'} />;
    default:
      return <ResourcePage {...routedProps} />;
  }
}

function actionsForPage(manifest: OperatorConsoleManifest, page: OperatorConsolePageDescriptor): OperatorConsoleActionDescriptor[] {
  return manifest.modules.find((module) => module.pages.some((candidate) => candidate.id === page.id))?.actions ?? [];
}
