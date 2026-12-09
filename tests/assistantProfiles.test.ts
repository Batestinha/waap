import { describe, expect, it } from 'vitest';
import { contextForAssistantTarget, expandAssistantTargetsByProfile, rememberedAssistantTarget } from '../src/platform/governance/units/assistantProfiles';
import type { PrivateContext } from '../src/platform/governance/units/privateContextResolver';

const context = (unitId: string, botProfileId: string, label: string, source: PrivateContext['source'] = 'COMMUNITY'): PrivateContext =>
  ({ key: `${source}:${unitId}:${botProfileId}`, source, unitId, botProfileId, label });
const target = (id: string, scopeId: string, displayName: string) => ({ id, scopeId, displayName, matchNames: [displayName], groupId: `g-${id}` });

const walking = context('u-walk', 'p-walk', 'Walking club · Walking club');
const groupFive = context('u-walk', 'p-five', 'Walking club · Group 5');
const chess = context('u-chess', 'p-chess', 'Chess', 'GROUP');
const privateOnly = context('direct:person:ana', 'p-coach', 'Coach', 'PRIVATE');

describe('the private assistant follows profiles (Bot Profiles v2)', () => {
  it('offers a community once per profile the person holds there, each checked in that profile', async () => {
    const checked: string[] = [];
    const targets = await expandAssistantTargetsByProfile({
      targets: [target('t-walk', 'u-walk', 'Walking club'), target('t-chess', 'u-chess', 'Chess'), target('t-admin', 'u-admin', 'Admins')],
      contexts: [walking, groupFive, chess, privateOnly],
      usable: async (candidate, profile) => { checked.push(`${candidate.id}:${profile.botProfileId}`); return true; }
    });
    expect(checked).toEqual(['t-walk:p-walk', 't-walk:p-five', 't-chess:p-chess']);
    expect(targets.map((entry) => [entry.id, entry.displayName, entry.botProfileId])).toEqual([
      ['t-walk#p-walk', 'Walking club · Walking club', 'p-walk'],
      ['t-walk#p-five', 'Walking club · Group 5', 'p-five'],
      // One profile there: the target keeps its id and name, and carries the profile.
      ['t-chess', 'Chess', 'p-chess'],
      // An admin's managed group the person holds no profile in stays as the host's own check left it.
      ['t-admin', 'Admins', undefined]
    ]);
    expect(targets[0]!.groupId).toBe('g-t-walk');
  });

  it('drops profiles that do not allow the assistant, and the target when none does', async () => {
    const targets = await expandAssistantTargetsByProfile({
      targets: [target('t-walk', 'u-walk', 'Walking club'), target('t-chess', 'u-chess', 'Chess')],
      contexts: [walking, groupFive, chess],
      usable: async (_candidate, profile) => profile.botProfileId === 'p-five'
    });
    expect(targets.map((entry) => [entry.id, entry.botProfileId])).toEqual([['t-walk', 'p-five']]);
  });

  it('settles "which one?" with the remembered answer, and finds the context an answer stands for', () => {
    const offered = [{ ...target('t-walk#p-walk', 'u-walk', 'W'), botProfileId: 'p-walk' }, { ...target('t-walk#p-five', 'u-walk', 'F'), botProfileId: 'p-five' }];
    expect(rememberedAssistantTarget(offered, groupFive)?.id).toBe('t-walk#p-five');
    expect(rememberedAssistantTarget(offered, chess)).toBeUndefined();
    expect(rememberedAssistantTarget(offered, privateOnly)).toBeUndefined();
    expect(rememberedAssistantTarget(offered, undefined)).toBeUndefined();
    expect(contextForAssistantTarget(offered[1]!, [walking, groupFive])).toBe(groupFive);
    expect(contextForAssistantTarget({ scopeId: 'u-walk' }, [walking])).toBeUndefined();
  });
});
