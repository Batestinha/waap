import { AsyncLocalStorage } from 'node:async_hooks';
import type { ScopeClockContext } from './scopeClock';

const operationClockContext = new AsyncLocalStorage<ScopeClockContext>();
export function withScopeClockContext<T>(context: ScopeClockContext, operation: () => T): T {
  return operationClockContext.run(context, operation);
}

export function currentScopeClockContext(unitId: string): ScopeClockContext {
  const context = operationClockContext.getStore();
  return context && (!context.unitId || context.unitId === unitId) ? context : {};
}

export function currentInvocationUnitId(): string | undefined {
  return operationClockContext.getStore()?.unitId;
}
