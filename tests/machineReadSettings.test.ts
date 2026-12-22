import { describe, expect, it } from 'vitest';
import { machineReadManifest, machineReadPluginStore, machineReadablePlugins } from '../src/platform/operatorConsole/machineRead';

describe('scoped plugin settings for the browser reader', () => {
  it('publishes only declared dependency IDs, ranges and optionality', () => {
    const row={pluginId:'sample.owner',dependencies:[{pluginId:'sample.required',versionRange:'^1.0.0',privateData:'private'},
      {pluginId:'sample.extra',versionRange:'*',optional:true,unitIds:['private']},null]};
    expect(machineReadPluginStore({plugins:[row]}).plugins[0]?.dependencies).toEqual([
      {pluginId:'sample.required',versionRange:'^1.0.0',optional:false},
      {pluginId:'sample.extra',versionRange:'*',optional:true}
    ]);
  });
  it('projects selected scalar controls from the installed package and scope', () => {
    const pluginId = 'vendor.groups';
    const input = { installations: [{ pluginId, status:'INSTALLED',trustLevel:'VERIFIED',packageManifestJson:{operatorConsole:{controls:[
      { path:'joinApproval.policy',label:'Approval',section:'Join approval',machineRead:true,ui:{options:['require','leave']} },
      { path:'reports.privateRecipients',label:'Recipients',section:'Reports' }
    ]}} }],instances:[{pluginId,profileId:'inside',configJson:{joinApproval:{policy:'require'},reports:{privateRecipients:['private']}}}],
    plugins:[{ pluginId, installed:true }] };
    expect(machineReadPluginStore(input,'inside').settings).toEqual([{section:'Join approval',label:'Approval',value:'require'}]);
    expect(machineReadPluginStore(input,'elsewhere').settings).toEqual([]);
    expect(machineReadPluginStore(input).settings).toBeUndefined();
  });
  it('reads only the controls a plugin marks machineRead, and only its declared option strings', () => {
    const pluginId = 'vendor.rules';
    const input = { installations: [{ pluginId, status:'INSTALLED', trustLevel:'OFFICIAL', packageManifestJson:{ name:'Rules', operatorConsole:{controls:[
      { path:'mode', label:'Mode', section:'General', machineRead:true, ui:{ options:[{ value:'strict', label:'Strict' }] } },
      { path:'limit', label:'Limit', section:'General', machineRead:true },
      { path:'policy', label:'Policy', section:'General', machineRead:true, schema:{ enum:[{ value:'leave' }, 'require'] } },
      { path:'secret', label:'Secret', section:'General' }
    ]}} }], instances:[{ pluginId, profileId:'s1', configJson:{ mode:'strict', limit:5, secret:'x', policy:'require' } },
      { pluginId, profileId:'s2', configJson:{ mode:'free text', limit:5 } }], plugins:[] };
    expect([...machineReadablePlugins(input)]).toEqual([pluginId]);
    expect(machineReadPluginStore(input, 's1', pluginId)).toMatchObject({ settingsPluginName:'Rules', settings:[
      { section:'General', label:'Mode', value:'strict' }, { section:'General', label:'Limit', value:5 },
      { section:'General', label:'Policy', value:'require' }] });
    expect(machineReadPluginStore(input, 's2', pluginId).settings?.[0]).toEqual({ section:'General', label:'Mode' });
  });
  it('reads nothing a plugin did not declare, whichever plugin it is, and shows only readable settings pages', () => {
    const pluginId = 'vendor.groups';
    const undeclared = { installations: [{ pluginId: 'official.community-admin', status:'INSTALLED', trustLevel:'VERIFIED',
      packageManifestJson:{operatorConsole:{controls:[{ path:'joinApproval.policy', label:'Approval', section:'Join approval' }]}} }],
    instances:[{ pluginId: 'official.community-admin', profileId:'in', configJson:{ joinApproval:{ policy:'require' } } }], plugins:[] };
    expect([...machineReadablePlugins(undeclared)]).toEqual([]);
    const input = { installations: [{ pluginId, status:'INSTALLED', trustLevel:'VERIFIED', packageManifestJson:{operatorConsole:{controls:[
      { path:'joinApproval.policy', label:'Approval', section:'Join approval' },
      { path:'maxParticipants', label:'Max', section:'Limits', machineRead:true }
    ]}} }], instances:[{ pluginId, profileId:'in', configJson:{ joinApproval:{ policy:'require' }, maxParticipants:50 } }], plugins:[] };
    expect(machineReadPluginStore(input, 'in').settings).toEqual([{ section:'Limits', label:'Max', value:50 }]);
    const page = (path: string, renderer: string, plugin?: string) => ({ id: path, title: path, path, renderer,
      ...(plugin ? { rendererOptions: { pluginId: plugin } } : {}) });
    const manifest = { modules: [{ id:'plugins', title:'Plugins', permissions:['operator_console.read'], actions:[], pages:[
      page('/bot/plugins/vendor.groups/settings', 'pluginSettings', pluginId),
      page('/bot/plugins/vendor.other/settings', 'pluginSettings', 'vendor.other'),
      page('/plugins/waaps', 'plugins')
    ] }] } as never;
    expect(machineReadManifest(manifest, new Set([pluginId])).modules[0]?.pages.map(p => p.path))
      .toEqual(['/bot/plugins/vendor.groups/settings', '/plugins/waaps']);
  });
});
