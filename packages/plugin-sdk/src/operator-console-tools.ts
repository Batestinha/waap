import { z } from 'zod';

/** Places where a plugin can offer an operator a task. */
export const consoleToolTargetSchema = z.enum(['account', 'person', 'group', 'community', 'profile', 'installation']);
export type ConsoleToolTarget = z.infer<typeof consoleToolTargetSchema>;

const contributionId = z.string().regex(/^[a-z][A-Za-z0-9-]*$/).max(80);
const label = z.string().trim().min(1).max(120);
const readOperation = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]*$/).max(120);
const unique = (values: string[]) => new Set(values).size === values.length;

/** panelIds are local to the declaring package and keep their declared display order. */
export const operatorConsoleToolSchema = z.object({
  id: contributionId, label,
  targets: z.array(consoleToolTargetSchema).min(1).refine(unique, 'Duplicate tool target'),
  panelIds: z.array(contributionId).min(1).refine(unique, 'Duplicate tool panel')
}).strict();
export type OperatorConsoleTool = z.infer<typeof operatorConsoleToolSchema>;

/** A queue reads ordinary work from the plugin and links to its contextual tool. */
export const operatorConsoleQueueSchema = z.object({
  id: contributionId, label, stateOperation: readOperation, toolId: contributionId
}).strict();
export type OperatorConsoleQueue = z.infer<typeof operatorConsoleQueueSchema>;

/** A plugin may describe past relationships between chats without changing native membership. */
export const operatorConsoleRelationshipSchema = z.object({
  id: contributionId, label, stateOperation: readOperation
}).strict();
export type OperatorConsoleRelationship = z.infer<typeof operatorConsoleRelationshipSchema>;

export const historicalChatRelationshipsSchema = z.object({
  relationships: z.array(z.object({ chatId: z.string().min(1), formerParentId: z.string().min(1) }).strict()).max(1000)
}).strict();

export interface ConsoleToolContext {
  target: ConsoleToolTarget;
  targetId: string;
  profileId: string;
  domainId: string;
}
