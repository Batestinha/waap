import type { ReactElement } from 'react';
import { ArchivePage } from '../pages/archive/ArchivePage';
import { AccessPage } from '../pages/access/AccessPage';
import { DeveloperToolsPage } from '../pages/developer/DeveloperToolsPage';
import { PluginSideloadPage } from '../pages/developer/PluginSideloadPage';
import { GroupsPage } from '../pages/groups/GroupsPage';
import { ScopesPage } from '../pages/groups/ScopesPage';
import { HomePage } from '../pages/home/HomePage';
import { ObservabilityPage } from '../pages/observability/ObservabilityPage';
import { PluginsPage } from '../pages/plugins/PluginsPage';
import { ProvidersPage } from '../pages/platform/ProvidersPage';
import { ContainerRuntimePage } from '../pages/runtime/ContainerRuntimePage';
import { ControlsPage } from '../pages/runtime/ControlsPage';
import { LanguagePage } from '../pages/runtime/LanguagePage';
import { RemoteAccessPage } from '../pages/runtime/RemoteAccessPage';
import { ResourcePage } from '../pages/runtime/ResourcePage';
import { WorkbenchPage } from '../pages/runtime/WorkbenchPage';
import { WhatsAppAccountsPage } from '../pages/sessions/WhatsAppAccountsPage';
import { WhatsAppWebPage } from '../pages/whatsappWeb/WhatsAppWebPage';
import type { OperatorConsolePageRenderer } from '../types';
import type { RoutedPageProps } from './routes';

export type OperatorPageRenderer = (props: RoutedPageProps) => ReactElement;

const PAGE_RENDERERS = {
  overview: (props) => <HomePage {...props} />,
  controls: (props) => <ControlsPage {...props} />,
  resource: (props) => <ResourcePage {...props} />,
  workbench: (props) => <WorkbenchPage {...props} />,
  remoteAccess: (props) => <RemoteAccessPage {...props} />,
  whatsAppAccountsRuntimes: (props) => <WhatsAppAccountsPage {...props} />,
  providers: (props) => <ProvidersPage {...props} />,
  containerRuntime: (props) => <ContainerRuntimePage {...props} />,
  groups: (props) => <GroupsPage {...props} />,
  scopes: (props) => <ScopesPage {...props} />,
  pluginCatalog: (props) => <PluginsPage {...props} mode="catalog" />,
  permissions: (props) => <AccessPage {...props} />,
  auditOps: (props) => <ObservabilityPage {...props} />,
  language: (props) => <LanguagePage {...props} />,
  pluginSideload: (props) => <PluginSideloadPage {...props} />,
  developerActions: (props) => <DeveloperToolsPage {...props} mode="actions" />,
  chatArchive: (props) => <ArchivePage {...props} />,
  whatsAppWeb: (props) => <WhatsAppWebPage {...props} />
} satisfies Record<OperatorConsolePageRenderer, OperatorPageRenderer>;

export function renderOperatorConsolePage(props: RoutedPageProps): ReactElement {
  const Renderer = PAGE_RENDERERS[props.page.renderer] ?? PAGE_RENDERERS.resource;
  return <Renderer {...props} />;
}
