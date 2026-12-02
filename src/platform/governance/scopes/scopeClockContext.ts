import { AsyncLocalStorage } from 'node:async_hooks';
import type { ScopeClockContext } from './scopeClock';

const operationClockContext = new AsyncLocalStorage<ScopeClockContext>();
export function withScopeClockContext<T>(context: ScopeClockContext, operation: () => T): T {
  return operationClockContext.run(context, operation);
}

export function currentScopeClockContext(scopeId: string): ScopeClockContext {
  const context = operationClockContext.getStore();
  return context && (!context.scopeId || context.scopeId === scopeId) ? context : {};
}

export function currentInvocationScopeId(): string | undefined {
  return operationClockContext.getStore()?.scopeId;
}
