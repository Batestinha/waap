import { AsyncLocalStorage } from 'node:async_hooks';
import type { AssistantFlowOwner } from '../../../packages/plugin-sdk/src/assistant-flow';
export * from '../../../packages/plugin-sdk/src/assistant-flow';
export const assistantFlowExecution = new AsyncLocalStorage<AssistantFlowOwner>();
