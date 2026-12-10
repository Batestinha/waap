import { InstallationPage } from '../pages/runtime/InstallationPage';
import { PluginToolPage, WorkQueuesPage } from '../pages/plugins/ContextualTools';
import { ConversationsPage } from '../pages/whatsapp/ConversationsPage';
import { StatisticsPage } from '../pages/operations/StatisticsPage';
import { ActivityPage } from '../pages/operations/ActivityPage';
import { PluginSettingsWorkspace } from '../pages/runtime/PluginSettingsWorkspace';
import type { ReactElement } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { ArchivePage } from '../pages/archive/ArchivePage';
import { AccessPage } from '../pages/access/AccessPage';
import { NotificationCenterPage } from '../pages/notifications/NotificationCenterPage';
import { OverviewPage } from '../pages/overview/OverviewPage';
import { ScopesPage } from '../pages/groups/ScopesPage';
import { CrewsPage } from '../pages/runtime/CrewsPage';
import { CrewChatsPage } from '../pages/crew/CrewChatsPage';
import { UnitsPage } from '../pages/crew/UnitsPage';
import { PluginsPage } from '../pages/plugins/PluginsPage';
import { ContainerRuntimePage } from '../pages/runtime/ContainerRuntimePage';
import { ControlsPage } from '../pages/runtime/ControlsPage';
import { AiRoutingPage } from '../pages/runtime/AiRoutingPage';
import { LanguagePage } from '../pages/runtime/LanguagePage';
import { ResourcePage } from '../pages/runtime/ResourcePage';
import { WorkbenchPage } from '../pages/runtime/WorkbenchPage';
import { WhatsAppAccountsProvidersPage } from '../pages/sessions/WhatsAppAccountsPage';
import { WhatsAppWebPage } from '../pages/whatsappWeb/WhatsAppWebPage';
import { PrimaryDevicePage } from '../pages/primaryDevice/PrimaryDevicePage';
import { DovecotePage } from '../pages/dovecote/DovecotePage';
import type { OperatorConsolePageRenderer } from '../types';
import type { RoutedPageProps } from './routes';

export type OperatorPageRenderer = (props: RoutedPageProps) => ReactElement;

const PAGE_RENDERERS = {
  contacts:props => <ConversationsPage {...props} />,
  aiRouting: props => <AiRoutingPage {...props} />,
  conversations:props => <ConversationsPage {...props} />,
  overview: (props) => <OverviewPage {...props} />,
  notifications: (props) => <NotificationCenterPage {...props} />,
  controls: (props) => <ControlsPage {...props} />,
  resource: (props) => <ResourcePage {...props} />,
  pluginTool: props => <PluginToolPage {...props} />,
  installation: props => <InstallationPage {...props} />,
  workQueues: props => <WorkQueuesPage {...props} />,
  pluginSettings: (props) => <PluginSettingsWorkspace {...props} />,
  workbench: (props) => <WorkbenchPage {...props} />,
  whatsAppAccountsProviders: (props) => <WhatsAppAccountsProvidersPage {...props} />,
  containerRuntime: (props) => <ContainerRuntimePage {...props} />,
  groups: (props) => <GroupsMovedToChats {...props} />,
  scopes: (props) => <ScopesPage {...props} />,
  crews: (props) => <CrewsPage {...props} />,
  crewChats: (props) => <CrewChatsPage {...props} />,
  units: (props) => <UnitsPage {...props} />,
  pluginCatalog: (props) => <PluginsPage {...props} mode="catalog" />,
  permissions: (props) => <AccessPage {...props} />,
  language: (props) => <LanguagePage {...props} />,
  chatArchive: (props) => <ArchivePage {...props} />,
  whatsAppWeb: (props) => <WhatsAppWebPage {...props} />,
  statistics: props => <StatisticsPage {...props} />,
  activity: (props) => <ActivityPage {...props} />,
  primaryDevice: (props) => <PrimaryDevicePage {...props} />,
  dovecote: (props) => <DovecotePage {...props} />
} satisfies Record<OperatorConsolePageRenderer, OperatorPageRenderer>;

function GroupsMovedToChats(props: RoutedPageProps): ReactElement {
  const location = useLocation();
  const chats = props.manifest.modules.flatMap(module => module.pages).find(page => page.id === 'chat-archive');
  return <Navigate replace to={`${chats?.path ?? '/whatsapp/archive'}${location.search}`} />;
}

export function renderOperatorConsolePage(props: RoutedPageProps): ReactElement {
  const Renderer = PAGE_RENDERERS[props.page.renderer] ?? PAGE_RENDERERS.resource;
  return <Renderer {...props} />;
}
