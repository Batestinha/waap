import { describe, expect, it } from 'vitest';
import { chatComposerToolSchema, chatPanelSchema } from '../packages/plugin-sdk/src/operator-console-tools';
import { pluginOperatorConsoleMetadataSchema } from '../src/platform/pluginRuntime/manager/pluginOperatorConsoleMetadata';
import { joinRequestRows } from '../src/platform/operatorConsole/client/src/pages/groups/joinRequestRows';

describe('chat placements', () => {
  const panel = { id: 'groupPolicy', placement: 'permissions', title: 'Group policy', targets: ['group'], paths: ['enabled'] };
  it('keeps older manifests compatible and rejects undeclared controls and tools', () => {
    expect(pluginOperatorConsoleMetadataSchema.parse({}).chatPanels).toBeUndefined();
    expect(chatPanelSchema.parse(panel).order).toBe(100);
    for (const slot of [panel, { ...panel, paths: [], toolId: 'other', panelIds: ['foreign'] }, { ...panel, paths: [] }]) {
      expect(pluginOperatorConsoleMetadataSchema.safeParse({ chatPanels: [slot] }).success).toBe(false);
    }
  });
  it('accepts host slots only and never lets a plugin register executable UI', () => {
    for (const bad of [{ placement: 'private' }, { render: 'script' }, { targets: ['account'] }, { paths: ['a','a'] }]) {
      expect(chatPanelSchema.safeParse({ ...panel, ...bad }).success).toBe(false);
    }
    const draft = { id: 'forecast', label: 'Weather forecast', icon: 'cloud-sun', targets: ['group'],
      placement: 'paperclip', prepareOperation: 'draft', draftKind: 'text', fields: {} };
    expect(chatComposerToolSchema.parse(draft).placement).toBe('paperclip');
    expect(chatComposerToolSchema.safeParse({...draft, autoSend: true}).success).toBe(false);
  });
});

describe('one pending list per chat', () => {
  const held = { wid: '7@lid', aliases: ['123@c.us'], source: 'Admission', status: 'pending', managed: true };
  it('keeps the original live identifier and only joins on an exact address or verified alias', () => {
    const rows = joinRequestRows([{wid: '123:4@s.whatsapp.net'}, {wid:'7@c.us'}], [held]);
    expect(rows).toEqual([{wid:'123:4@s.whatsapp.net',live:true,managed:true,labels:['Admission · pending']},
      {wid:'7@c.us',live:true,managed:false,labels:[]}]);
  });
  it('does not make policy-only entries actionable or conflate ambiguous aliases', () => {
    expect(joinRequestRows([], [held])[0]?.live).toBe(false);
    const rows = joinRequestRows([{wid:'123@c.us'},{wid:'8@lid'}], [{...held, aliases:['123@c.us','8@lid']}]);
    expect(rows).toHaveLength(3);
    expect(rows.every(row => row.managed)).toBe(true);
  });
});
