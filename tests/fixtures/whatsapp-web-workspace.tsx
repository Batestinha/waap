import React from 'react';
import { createRoot } from 'react-dom/client';
import { App, ConfigProvider, theme } from 'antd';
import { MemoryRouter, Routes, Route, Link, useNavigate } from 'react-router-dom';
import { OperatorLayout } from '../../src/platform/operatorConsole/client/src/layout/OperatorLayout';
import { WhatsAppAccountsProvidersPage } from '../../src/platform/operatorConsole/client/src/pages/sessions/WhatsAppAccountsPage';
import { WhatsAppWebOverlayProvider } from '../../src/platform/operatorConsole/client/src/pages/whatsappWeb/WhatsAppWebOverlay';
function NavigationProbe() { (window as any).fixtureNavigate = useNavigate(); return null; }
const accountPath = '/platform/whatsapp-accounts-providers';
const pages: any = [{ id: 'whatsapp-accounts-providers', path: accountPath, title: 'Accounts', description: 'WhatsApp accounts, their phone links, bots and WhatsApp Web.', navLabel: 'Accounts', navIcon: 'users', workspace: { id: 'accounts', label: 'Accounts', order: 1 }, runtimeContext: 'optional' }, { id: 'chats', path: '/whatsapp/archive', title: 'WhatsApp', navLabel: 'WhatsApp', navIcon: 'message', workspace: { id: 'chats', label: 'WhatsApp', order: 2 } }];
const manifest: any = { product: { name: 'WABP', version: 'fixture' }, modules: [{ pages }], navigation: {} };
const runtimeContext: any = { state: { bots: [{ runtimeBindingId: 'fixture', label: 'Example account', whatsAppSessionId: 'fixture', whatsAppAccountDisplayName: 'Example account', running: true }] }, selectedRuntimeBindingId: 'fixture', setSelectedRuntimeBindingId: () => { } };
const props: any = { manifest, refreshKey: 0, onAuthLost: () => { }, runtimeContext };
createRoot(document.getElementById('root')!).render(<ConfigProvider theme={{ algorithm: theme.darkAlgorithm }}><App><MemoryRouter initialEntries={[location.pathname + location.search]}><NavigationProbe /><WhatsAppWebOverlayProvider runtimeContext={runtimeContext}><OperatorLayout manifest={manifest} pages={pages} runtimeContext={runtimeContext} refresh={() => { }} logout={() => { }}><Routes><Route path={accountPath} element={<WhatsAppAccountsProvidersPage {...props}/>}/><Route path="*" element={<div className="m-page"><Link to={accountPath + '?account=fixture&tab=web'}>Open dedicated viewer</Link><p>Other workspace</p></div>}/></Routes></OperatorLayout></WhatsAppWebOverlayProvider></MemoryRouter></App></ConfigProvider>);
