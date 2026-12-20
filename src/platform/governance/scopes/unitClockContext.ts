import { AsyncLocalStorage } from 'node:async_hooks';
import type { UnitClockContext } from './unitClock';

const operationClockContext = new AsyncLocalStorage<UnitClockContext>();
export function withUnitClockContext<T>(context: UnitClockContext, operation: () => T): T {
  return operationClockContext.run(context, operation);
}

export function currentUnitClockContext(unitId: string): UnitClockContext {
  const context = operationClockContext.getStore();
  return context && (!context.unitId || context.unitId === unitId) ? context : {};
}

export function currentInvocationUnitId(): string | undefined {
  return operationClockContext.getStore()?.unitId;
}
