// Real components in isolation for flows opened from secondary pages.
import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import { ConfigProvider, App, Space } from '@m3/ui';
import { consoleTheme } from '../../src/platform/operatorConsole/client/src/app/consoleTheme';
import { LoginPage } from '../../src/platform/operatorConsole/client/src/pages/LoginPage';
import { AccountPlacementBlock } from '../../src/platform/operatorConsole/client/src/pages/primaryDevice/PlacementSection';
import { CrewChatBots } from '../../src/platform/operatorConsole/client/src/pages/groups/CrewChatBots';
import { FormAnswerFields, InlineFormEditor } from '../../src/platform/operatorConsole/client/src/pages/whatsapp/InlineFormEditor';
import { FieldEditor, StructuredEditorContext } from '../../src/platform/operatorConsole/client/src/builders/structuredList/fields';

const portuguese = navigator.language.startsWith('pt');
const label = (en,pt) => portuguese ? pt : en;
const choices = titles => titles.map((title,i) => ({ id: 'value'+i, title }));
const profile = { value:'club', label:'Club profile' };
function Example({ name }) {
  const [values,setValues] = useState({ time:'18:30' });
  const [form,setForm] = useState({ kind:'inline-form',title:label('Attendance','Participação'),body:label('Club meeting','Reunião do clube'),fields:[
    {id:'attendance', label:label('Will you attend?','Vai participar?'), multiple:false, customAnswer:false, choices:choices([label('Yes','Sim'),label('No','Não')])},
    {id:'time', label:label('Available sessions','Sessões disponíveis'), multiple:true, customAnswer:false, choices:choices(['10:00','12:00','14:00'])},
    {id:'day', label:label('Day','Dia'), multiple:false, customAnswer:false, choices:choices(['12','13','14','15','16'])}
  ]});
  if (name==='login') return <LoginPage signedOut/>;
  return <div style={{padding:18,maxWidth:660,margin:'auto'}}><Space direction="vertical" className="full-width">
    {name==='placement' && <AccountPlacementBlock sessionId="s0" placement={{businessShare:50,effectiveSharing:'when-full',policySharing:'when-full',separateIdentities:'never'}} reload={()=>{}}/>}
    {name==='assign' && <CrewChatBots chatId="club@g.us" displayName="Riverside club" runtimeBindingId="b0" profiles={[profile]} onChanged={()=>{}}/>}
    {name==='answers' && <FormAnswerFields form={form} onChange={values=>window.answers=values}/>}
    {name==='author' && <InlineFormEditor form={form} onChange={setForm} disabled={false}/>}
    {name==='time' && <StructuredEditorContext.Provider value={{capabilities:new Map(),issues:new Map()}}>
      <FieldEditor field={{path:'time',kind:'time',label:label('Start time','Hora de início')}} value={values} root={values} saved
        onChange={setValues} textPath={[]} parentIds={[]} onBeforeApply={async()=>true}/>
    </StructuredEditorContext.Provider>}
  </Space></div>;
}
const root = createRoot(document.getElementById('sample'));
window.openExample = name => root.render(<ConfigProvider theme={consoleTheme}><App><Example key={name} name={name}/></App></ConfigProvider>);
