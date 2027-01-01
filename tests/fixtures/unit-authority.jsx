import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { Application } from '@topomare/ui';
import { Puzzle } from 'lucide-react';
import { UnitWorkspace } from '../../src/platform/operatorConsole/client/src/pages/groups/UnitWorkspace';
import { CrewsPage } from '../../src/platform/operatorConsole/client/src/pages/runtime/CrewsPage';
import { WhatsAppInfoPane } from '../../src/platform/operatorConsole/client/src/components/WhatsAppInfoPane';

const page = { manifest: { modules: [] }, refreshKey: 1, runtimeContext: { selectedRuntimeBindingId: 'A' },
  actions: [], onAuthLost: () => {} };
const pages = [
  { id: 'permissions', title: 'Permissions', icon: Puzzle, content: 'Native permissions' },
  { id: 'panels', title: 'Policies', icon: Puzzle, joins: 'permissions', embedded: true,
    contributors: ['Garden','Schedule','Library','Notes'], content: 'Policies' },
  { id: 'bots', title: 'Bots & profiles', origin: 'wabp', icon: Puzzle, content: 'WAAP' },
  { id: 'forecast', title: 'Forecast', origin: 'plugin', icon: Puzzle, content: 'Forecast' }
];
const path = location.pathname;
createRoot(document.getElementById('root')).render(<BrowserRouter><Application>
  {['/bots', '/crews'].includes(path) ? <CrewsPage {...page} page={{id:'crews', rendererOptions:{directory:path.slice(1)}}} /> : path === '/chat' ?
    <WhatsAppInfoPane pages={pages} title="Group" refresh={() => {}} technical="" /> :
    <UnitWorkspace page={page} {...(path === '/edit' && { chatId: 'chat', initial: 'overview' })} />}
</Application></BrowserRouter>);
