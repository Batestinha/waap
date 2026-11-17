import React from 'react';
import { createRoot } from 'react-dom/client';
import { App, ConfigProvider, theme } from 'antd';
import { BrowserRouter, Routes, Route, Link, useNavigate } from 'react-router-dom';
import { AccountContextProvider } from '../../src/platform/operatorConsole/client/src/app/AccountContext';
import { OperatorLayout } from '../../src/platform/operatorConsole/client/src/layout/OperatorLayout';
import { WhatsAppAccountsProvidersPage } from '../../src/platform/operatorConsole/client/src/pages/sessions/WhatsAppAccountsPage';
import { workspacePresentation } from '../../src/platform/operatorConsole/workspacePresentation';
import { WhatsAppWebOverlayProvider } from '../../src/platform/operatorConsole/client/src/pages/whatsappWeb/WhatsAppWebOverlay';
function NavigationProbe() { (window as any).fixtureNavigate = useNavigate(); return null; }
const accountPath = '/platform/whatsapp-accounts-providers';
const pages: any = workspacePresentation({ id: 'accounts', pages: [{ id: 'whatsapp-accounts-providers', path: accountPath, title: 'Account settings', description: 'Phone connection, bot runtime and WhatsApp Web.', navLabel: 'Account settings', navHidden: true, accountNavigation: {label:'Accounts',connectLabel:'Connect account'}, apiPath: '/api/v1/accounts', navIcon: 'users', workspace: { id: 'accounts', label: 'Accounts', order: 1 }, runtimeContext: 'hidden' }, { id: 'chats', path: '/whatsapp/archive', title: 'WhatsApp', navLabel: 'WhatsApp', navIcon: 'message', workspace: { id: 'chats', label: 'WhatsApp', order: 2 } }] } as any).pages;
const manifest: any = { product: { name: 'WABP', version: 'fixture' }, modules: [{ pages }], navigation: {} };
const runtimeContext: any = { state: { bots: [{ runtimeBindingId: 'fixture', label: 'Example account', whatsAppSessionId: 'fixture', whatsAppAccountDisplayName: 'Example account', running: true }] }, selectedRuntimeBindingId: 'fixture', setSelectedRuntimeBindingId: () => { }, reload: async () => { }, loading: false };
const props: any = { manifest, refreshKey: 0, onAuthLost: () => { }, runtimeContext };
createRoot(document.getElementById('root')!).render(<ConfigProvider theme={{ algorithm: theme.darkAlgorithm }}><App><BrowserRouter><NavigationProbe /><AccountContextProvider pages={pages} runtimeContext={runtimeContext} refreshKey={0} onAuthLost={() => { }}>{selectedRuntime => <WhatsAppWebOverlayProvider runtimeContext={selectedRuntime}><OperatorLayout manifest={manifest} pages={pages} runtimeContext={selectedRuntime} refresh={() => { }} logout={() => { }}><Routes><Route path={accountPath} element={<WhatsAppAccountsProvidersPage {...props} runtimeContext={selectedRuntime}/>}/><Route path="*" element={<div className="m-page"><Link to={accountPath + '?account=fixture&tab=web&runtimeBindingId=fixture'}>Open dedicated viewer</Link><p>Other workspace</p></div>}/></Routes></OperatorLayout></WhatsAppWebOverlayProvider>}</AccountContextProvider></BrowserRouter></App></ConfigProvider>);
