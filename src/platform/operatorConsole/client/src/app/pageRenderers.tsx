import { PluginExtensionPage, WorkQueuesPage } from '../pages/plugins/ConsoleExtensions';
import { ConversationsPage } from '../pages/whatsapp/ConversationsPage';
import { HistoryPage } from '../pages/operations/HistoryPage';
import { PluginSettingsWorkspace } from '../pages/runtime/PluginSettingsWorkspace';
import type { ReactElement } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { ArchivePage } from '../pages/archive/ArchivePage';
import { NotificationCenterPage } from '../pages/notifications/NotificationCenterPage';
import { ScopesPage } from '../pages/groups/ScopesPage';
import { CrewsPage } from '../pages/runtime/CrewsPage';
import { CrewChatsPage } from '../pages/crew/CrewChatsPage';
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

import { AsyncBoundary } from '../components/AsyncState';
import { useOptionalPageData } from './hooks';
import { withQueryParams } from '../api/client';

function MachineAccessPage(props: RoutedPageProps) {
  const binding = props.runtimeContext.state?.bots[0]?.runtimeBindingId;
  const state = useOptionalPageData<{ roles: Array<{ name: string; label: string }> }>(
    binding ? withQueryParams('/api/v1/permissions', { runtimeBindingId: binding }) : null,
    props.refreshKey, props.onAuthLost
  );
  return <AsyncBoundary state={state}>{({ roles }) => <section className="access-page">
    <h2>Plugin roles</h2>
    {roles.length ? <dl>{roles.map(role => <div key={role.name}>
      <dt>{role.label}</dt><dd>{role.name}</dd>
    </div>)}</dl> : <p>No installed plugin declares roles.</p>}
  </section>}</AsyncBoundary>;
}

export type OperatorPageRenderer = (props: RoutedPageProps) => ReactElement;

/** Names no page uses any more. They stay in the shared types, which a console release may not change. */
type RetiredRenderer = 'overview' | 'activity';

const PAGE_RENDERERS = {
  contacts:props => <ConversationsPage {...props} />,
  aiRouting: props => <AiRoutingPage {...props} />,
  conversations:props => <ConversationsPage {...props} />,
  notifications: (props) => <NotificationCenterPage {...props} />,
  controls: (props) => <ControlsPage {...props} />,
  resource: (props) => <ResourcePage {...props} />,
  pluginTool: props => <PluginExtensionPage {...props} />,
  pluginExtension: props => <PluginExtensionPage {...props} />,
  workQueues: props => <WorkQueuesPage {...props} />,
  pluginSettings: (props) => <PluginSettingsWorkspace {...props} />,
  workbench: (props) => <WorkbenchPage {...props} />,
  whatsAppAccountsProviders: (props) => <WhatsAppAccountsProvidersPage {...props} />,
  containerRuntime: (props) => <ContainerRuntimePage {...props} />,
  groups: (props) => <GroupsMovedToChats {...props} />,
  scopes: (props) => <ScopesPage {...props} />,
  crews: (props) => <CrewsPage {...props} />,
  crewChats: (props) => <CrewChatsPage {...props} />,
  // USER 12-11: communities open in Chats (the router redirects before this renders).
  units: () => <Navigate replace to="/chats?filter=community" />,
  pluginCatalog: (props) => <PluginsPage {...props} mode={props.page.rendererOptions?.installed ? 'installed' : 'catalog'} />,
  permissions: props => props.page.rendererOptions?.machineRead === true
    ? <MachineAccessPage {...props} /> : <Navigate to="/chats" replace />,
  language: (props) => <LanguagePage {...props} />,
  chatArchive: (props) => <ArchivePage {...props} />,
  whatsAppWeb: (props) => <WhatsAppWebPage {...props} />,
  // History: the statistics page with the activity list beside it.
  statistics: props => <HistoryPage {...props} />,
  primaryDevice: (props) => <PrimaryDevicePage {...props} />,
  dovecote: (props) => <DovecotePage {...props} />
} satisfies Record<Exclude<OperatorConsolePageRenderer, RetiredRenderer>, OperatorPageRenderer>;

function GroupsMovedToChats(props: RoutedPageProps): ReactElement {
  const location = useLocation();
  const chats = props.manifest.modules.flatMap(module => module.pages).find(page => page.id === 'chat-archive');
  return <Navigate replace to={`${chats?.path ?? '/chats'}${location.search}`} />;
}

export function renderOperatorConsolePage(props: RoutedPageProps): ReactElement {
  const renderers: Partial<Record<OperatorConsolePageRenderer, OperatorPageRenderer>> = PAGE_RENDERERS;
  const Renderer = renderers[props.page.renderer] ?? PAGE_RENDERERS.resource;
  return <Renderer {...props} />;
}
