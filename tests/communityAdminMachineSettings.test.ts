import { describe, expect, it } from 'vitest';
import { machineReadPluginStore } from '../src/platform/operatorConsole/machineRead';

describe('scoped community administration settings for the browser reader', () => {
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

