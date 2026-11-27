import { AsyncLocalStorage } from 'node:async_hooks';

export const delegatedCommandExecution = new AsyncLocalStorage<boolean>();

export function isDelegatedCommandRunning(): boolean {
  return delegatedCommandExecution.getStore() === true;
}
