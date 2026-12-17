// The console overlay updates this browser entry point together with workspaceBrowser.cjs.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { App, ConfigProvider, SkinProvider, Tabs, theme } from '@m3/ui';
import { BrowserRouter, Routes, Route, Link, useNavigate } from 'react-router-dom';
import { AccountContextProvider } from '../operatorConsole/client/src/app/AccountContext';
import { OperatorLayout } from '../operatorConsole/client/src/layout/OperatorLayout';
import { WhatsAppAccountsProvidersPage } from '../operatorConsole/client/src/pages/sessions/WhatsAppAccountsPage';
import { WhatsAppWebPage } from '../operatorConsole/client/src/pages/whatsappWeb/WhatsAppWebPage';
import { workspacePresentation } from '../operatorConsole/workspacePresentation';
import { WhatsAppWebOverlayProvider } from '../operatorConsole/client/src/pages/whatsappWeb/WhatsAppWebOverlay';
import { ConfiguredMessagesBuilder } from '../operatorConsole/client/src/builders/ConfiguredMessagesBuilder';

if (new URLSearchParams(location.search).has('choices')) {
  window.fixture.status.choices = {
    primary: { open: false, view: true, interact: false, recommended: false, notice: 'View only' },
    linkedDevice: { open: true, view: true, interact: true, recommended: true, notice: null },
  };
}

function MessagesFixture() {
  const textDefinitions = Array.from({ length: 280 }, (_, order) => ({
    order, key: 'example.' + order, label: order === 1 ? 'Long'.repeat(40) : 'Message ' + order,
    topic: 'Notices', destination: 'Chat', variables: [],
  }));
  const control = { descriptor: { id: 'example', storage: { kind: 'message-catalog' }, ui: { textDefinitions } } };
  const editor = <ConfiguredMessagesBuilder {...{
    control, controls: [control], context: {}, communityLocale: 'en',
    config: { messages: { defaultLocale: 'en', catalogs: { en: { 'example.0': 'Sample message' } } } },
  }} />;
  return <div className="m-page"><Tabs className="plugin-config-tabs" tabPosition={window.innerWidth < 761 ? 'top' : 'left'}
    items={[{ key: 'messages', label: 'Messages', children: editor }, { key: 'settings', label: 'Settings', children: 'Settings' }]} /></div>;
}

function NavigationProbe() { window.fixtureNavigate = useNavigate(); return null; }
// Compatibility suites enter through Native UI's dedicated workspace; the account page now owns settings only.
const accountPath = '/platform/whatsapp-accounts-providers';
const nativeUiPath = '/platform/whatsapp-web';
const pages = workspacePresentation({ id: 'accounts', pages: [{ id: 'whatsapp-accounts-providers', path: accountPath, title: 'Account settings', description: 'Phone connection and bot runtime.', navLabel: 'Account settings', navHidden: true, accountNavigation: {label:'Accounts',connectLabel:'Connect account'}, apiPath: '/api/v1/accounts', navIcon: 'users', workspace: { id: 'accounts', label: 'Accounts', order: 1 }, runtimeContext: 'hidden' }, { id: 'whatsapp-web', path: nativeUiPath, title: 'Native UI', navLabel: 'Native UI', workspace: { id: 'native-ui', label: 'Native UI', order: 2 } }, { id: 'chat-archive', path: '/whatsapp/archive', title: 'Chats', navLabel: 'Chats', navIcon: 'message', workspace: { id: 'chats', label: 'Chats', order: 1 } },
  { id: 'operator-statistics', path: '/operations/statistics', title: 'Statistics', description: 'Recorded messages and runtime reliability.' }] }).pages;
const manifest = { product: { name: 'WAAP', version: 'fixture' }, modules: [{ pages }], navigation: {} };
const runtimeContext = { state: { bots: [{ runtimeBindingId: 'fixture', label: 'Example account', whatsAppSessionId: 'fixture', whatsAppAccountDisplayName: 'Example account', running: true, crew: { role: 'employer' } }, { runtimeBindingId: 'fixture-worker', label: 'Example worker', whatsAppSessionId: 'fixture-worker', whatsAppAccountDisplayName: 'Example worker', running: true, crew: { role: 'worker', employerBindingId: 'fixture' } }] }, selectedRuntimeBindingId: 'fixture', setSelectedRuntimeBindingId: () => { }, reload: async () => { }, loading: false };
const props = { manifest, refreshKey: 0, onAuthLost: () => { }, runtimeContext };
createRoot(document.getElementById('root')).render(<SkinProvider app="workspace-fixture" fixedSkin="adwaita"><ConfigProvider theme={{ algorithm: theme.darkAlgorithm }}><App>
  <BrowserRouter><NavigationProbe />
  <AccountContextProvider pages={pages} runtimeContext={runtimeContext} refreshKey={0} onAuthLost={() => { }}>
    {selectedRuntime => <OperatorLayout manifest={manifest} pages={pages} runtimeContext={selectedRuntime} refresh={() => { }} logout={() => { }}>
      <WhatsAppWebOverlayProvider runtimeContext={selectedRuntime} pages={pages}>
        <Routes>
          <Route path="/fixture/messages" element={<MessagesFixture />} />
          <Route path={accountPath} element={<WhatsAppAccountsProvidersPage {...props} runtimeContext={selectedRuntime}/>}/>
          <Route path={nativeUiPath} element={<WhatsAppWebPage {...props} runtimeContext={selectedRuntime}/>}/>
          <Route path="*" element={<div className="m-page"><Link to={nativeUiPath + '?runtimeBindingId=fixture'}>Open WhatsApp Remote</Link><p>Other workspace</p></div>}/>
        </Routes>
      </WhatsAppWebOverlayProvider>
    </OperatorLayout>}
  </AccountContextProvider>
  </BrowserRouter>
</App></ConfigProvider></SkinProvider>);
