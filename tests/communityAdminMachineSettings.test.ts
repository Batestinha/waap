import { describe, expect, it } from 'vitest';
import { machineReadPluginStore } from '../src/platform/operatorConsole/machineRead';

describe('scoped community administration settings for the browser reader', () => {
  it('publishes only declared dependency IDs, ranges and optionality', () => {
    const row={pluginId:'sample.owner',dependencies:[{pluginId:'sample.required',versionRange:'^1.0.0',privateData:'private'},
      {pluginId:'sample.extra',versionRange:'*',optional:true,scopeIds:['private']},null]};
    expect(machineReadPluginStore({plugins:[row]}).plugins[0]?.dependencies).toEqual([
      {pluginId:'sample.required',versionRange:'^1.0.0',optional:false},
      {pluginId:'sample.extra',versionRange:'*',optional:true}
    ]);
  });
  it('projects selected scalar controls from the installed package and scope', () => {
    const pluginId = 'official.community-admin';
    const input = { installations: [{ pluginId, status:'INSTALLED',trustLevel:'VERIFIED',packageManifestJson:{operatorConsole:{controls:[
      { path:'joinApproval.policy',label:'Approval',section:'Join approval' },
      { path:'reports.privateRecipients',label:'Recipients',section:'Reports' }
    ]}} }],instances:[{pluginId,scopeId:'inside',configJson:{joinApproval:{policy:'require'},reports:{privateRecipients:['private']}}}],
    plugins:[{ pluginId, installed:true }] };
    expect(machineReadPluginStore(input,'inside').settings).toEqual([{section:'Join approval',label:'Approval',value:'require'}]);
    expect(machineReadPluginStore(input,'elsewhere').settings).toEqual([]);
    expect(machineReadPluginStore(input).settings).toBeUndefined();
  });
});

