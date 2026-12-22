import { describe, expect, it } from 'vitest';
import { parseMachineCommand, withAssistantAcknowledgement } from '../src/platform/operatorConsole/machineCommand';

describe('local operator-console machine command', () => {
  it('accepts only the two reviewed actions with explicit targets', () => {
    expect(parseMachineCommand(['plugin-update', 'official.poll-assistant', '0.7.2'])).toEqual({
      kind: 'plugin-update', pluginId: 'official.poll-assistant', version: '0.7.2'
    });
    expect(parseMachineCommand([
      'assistant-acknowledgement', 'scope-1', 'binding-1', 'Estou a pensar…', '10'
    ])).toEqual({
      kind: 'assistant-acknowledgement', profileId: 'scope-1', runtimeBindingId: 'binding-1',
      text: 'Estou a pensar…', delaySeconds: 10
    });
  });

  it('rejects unsupported actions and invalid targets', () => {
    expect(() => parseMachineCommand(['plugin-remove', 'official.poll-assistant'])).toThrow();
    expect(() => parseMachineCommand(['plugin-update', '../poll-assistant', '0.7.2'])).toThrow();
    expect(() => parseMachineCommand(['plugin-update', 'official.poll-assistant', 'latest'])).toThrow();
    expect(() => parseMachineCommand([
      'assistant-acknowledgement', 'scope-1', 'binding-1', 'text', '121'
    ])).toThrow();
  });

  it('changes acknowledgement without dropping other scoped settings', () => {
    expect(withAssistantAcknowledgement({
      enabled: true, model: { provider: 'openai' },
      acknowledgement: { enabled: true, text: 'old', texts: ['another'] }
    }, 'Estou a pensar…', 10)).toEqual({
      enabled: true, model: { provider: 'openai' },
      acknowledgement: { enabled: true, text: 'Estou a pensar…', texts: [], delaySeconds: 10 }
    });
    expect(() => withAssistantAcknowledgement([], 'text', 10)).toThrow();
  });
});
