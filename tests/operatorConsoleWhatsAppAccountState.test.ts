import { describe, expect, it } from 'vitest';
import {
  whatsAppAccountOperationalState,
  whatsAppAccountRecoveryAction
} from '../src/platform/operatorConsole/client/src/pages/sessions/whatsAppAccountState.js';

describe('operator-console WhatsApp account operational state', () => {
  it.each([
    {
      name: 'reports a missing runtime before evaluating session readiness',
      input: { sessionState: 'READY', runtimeCount: 0, runningRuntimeCount: 0 },
      expected: 'runtime_missing'
    },
    {
      name: 'reports a stopped runtime while linked credentials remain ready',
      input: { sessionState: 'READY', runtimeCount: 1, runningRuntimeCount: 0 },
      expected: 'runtime_stopped'
    },
    {
      name: 'reports a stopped runtime before treating a stale session state as an auth failure',
      input: { sessionState: 'DISCONNECTED', runtimeCount: 1, runningRuntimeCount: 0 },
      expected: 'runtime_stopped'
    },
    {
      name: 'reports WhatsApp ready only when a runtime is running',
      input: { sessionState: 'READY', runtimeCount: 1, runningRuntimeCount: 1 },
      expected: 'ready'
    },
    {
      name: 'reports an unhealthy session when the runtime is already running',
      input: { sessionState: 'DISCONNECTED', runtimeCount: 1, runningRuntimeCount: 1 },
      expected: 'session_not_ready'
    }
  ])('$name', ({ input, expected }) => {
    expect(whatsAppAccountOperationalState(input)).toBe(expected);
  });

  it.each([
    {
      name: 'starts a stopped bot without replacing linked credentials',
      input: { sessionState: 'READY', runtimeCount: 1, runningRuntimeCount: 0 },
      expected: 'start'
    },
    {
      name: 'restarts a running bot whose WhatsApp session is unhealthy',
      input: { sessionState: 'FAILED', runtimeCount: 1, runningRuntimeCount: 1 },
      expected: 'restart'
    },
    {
      name: 'does not recover an already-ready bot',
      input: { sessionState: 'READY', runtimeCount: 1, runningRuntimeCount: 1 },
      expected: null
    },
    {
      name: 'does not invent a runtime action when no bot is configured',
      input: { sessionState: 'READY', runtimeCount: 0, runningRuntimeCount: 0 },
      expected: null
    }
  ])('$name', ({ input, expected }) => {
    expect(whatsAppAccountRecoveryAction(input)).toBe(expected);
  });
});
