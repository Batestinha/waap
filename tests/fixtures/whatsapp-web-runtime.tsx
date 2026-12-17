import React from 'react';
import { createRoot } from 'react-dom/client';
import { Application } from '@topomare/ui';
import { BrowserRouter } from 'react-router-dom';
import { WhatsAppWebPanel } from '../../src/platform/operatorConsole/client/src/pages/whatsappWeb/WhatsAppWebPage';
import { WhatsAppWebOverlayProvider } from '../../src/platform/operatorConsole/client/src/pages/whatsappWeb/WhatsAppWebOverlay';
import type { RuntimeContextSelection } from '../../src/platform/operatorConsole/client/src/types';

const account = new URLSearchParams(location.search).get('account') || 'fixture-a';
const context = {
  selectedRuntimeBindingId: account,
  state: { bots: [{ runtimeBindingId: account, label: account, whatsAppSessionId: account }] }
} as RuntimeContextSelection;
createRoot(document.getElementById('root')!).render(<Application><BrowserRouter>
  <WhatsAppWebOverlayProvider runtimeContext={context}>
    {location.pathname === '/platform/whatsapp-web' &&
      <main style={{ display: 'flex', flexDirection: 'column', height: '100dvh' }}>
        <WhatsAppWebPanel runtimeBindingId={account} autoOpen whatsAppSessionId={account} label={account} refreshKey={0} onAuthLost={() => {}} />
      </main>}
  </WhatsAppWebOverlayProvider>
</BrowserRouter></Application>);
