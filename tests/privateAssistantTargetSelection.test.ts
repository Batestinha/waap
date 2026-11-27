import { describe, expect, it } from 'vitest';
import { selectPrivateAssistantManagedTarget } from '../src/runtime/accountRuntime/privateAssistantTargetSelection';
import type { PrivateManagedTarget } from '../src/adminBot/router/privateManagedTargetResolver';

describe('private assistant target selection', () => {
  it('lets a bot admin select a named managed target before the platform default', () => {
    const targets = [target('family', 'Family Dinner'), target('team', 'Project Team')];

    expect(selectPrivateAssistantManagedTarget({
      targets,
      text: 'Family Dinner: summarize this week',
      preferPlatformDefault: true
    })).toMatchObject({
      kind: 'selected',
      target: { scopeId: 'scope-family', displayName: 'Family Dinner' },
      question: 'summarize this week'
    });
  });

  it('uses the platform default only when no explicit managed target matches', () => {
    expect(selectPrivateAssistantManagedTarget({
      targets: [target('family', 'Family Dinner')],
      text: 'summarize platform health',
      preferPlatformDefault: true
    })).toEqual({ kind: 'platform-default' });
  });

  it('keeps a plain reply in the authorized scope of the active clarification', () => {
    const targets = [target('family', 'Family Dinner'), target('team', 'Project Team')];
    expect(selectPrivateAssistantManagedTarget({
      targets, text: 'ligação e html', preferPlatformDefault: true, continuationScopeId: 'scope-team'
    })).toMatchObject({ kind: 'selected', target: targets[1], question: 'ligação e html' });
    expect(selectPrivateAssistantManagedTarget({
      targets, text: 'Family Dinner: summarize this week', preferPlatformDefault: true, continuationScopeId: 'scope-team'
    })).toMatchObject({ kind: 'selected', target: targets[0], question: 'summarize this week' });
    expect(selectPrivateAssistantManagedTarget({
      targets, text: 'ligação e html', preferPlatformDefault: false, continuationScopeId: 'scope-inaccessible'
    })).toEqual({ kind: 'ambiguous', targets });
  });
});

function target(id: string, displayName: string): PrivateManagedTarget {
  return {
    id: `scope-${id}:${id}@g.us`,
    scopeId: `scope-${id}`,
    groupId: `group-${id}`,
    groupWid: `${id}@g.us`,
    managementMode: 'MANAGE',
    displayName,
    matchNames: [displayName],
    internalMatchIds: []
  };
}
