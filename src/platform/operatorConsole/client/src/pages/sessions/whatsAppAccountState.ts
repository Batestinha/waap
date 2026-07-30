export interface WhatsAppAccountOperationalStateInput {
  sessionState: string | null;
  runtimeCount: number;
  runningRuntimeCount: number;
}

export type WhatsAppAccountOperationalState =
  | 'ready'
  | 'runtime_missing'
  | 'runtime_stopped'
  | 'session_not_ready';

export type WhatsAppAccountRecoveryAction = 'start' | 'restart';

export function whatsAppAccountOperationalState(
  input: WhatsAppAccountOperationalStateInput
): WhatsAppAccountOperationalState {
  if (input.runtimeCount === 0) {
    return 'runtime_missing';
  }
  if (input.runningRuntimeCount === 0) {
    return 'runtime_stopped';
  }
  return input.sessionState === 'READY' ? 'ready' : 'session_not_ready';
}

export function whatsAppAccountRecoveryAction(
  input: WhatsAppAccountOperationalStateInput
): WhatsAppAccountRecoveryAction | null {
  const state = whatsAppAccountOperationalState(input);
  if (state === 'runtime_stopped') {
    return 'start';
  }
  if (state === 'session_not_ready') {
    return 'restart';
  }
  return null;
}
