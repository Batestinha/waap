import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import type {
  PrivateDeliveryFallback,
  PrivateDeliveryFallbackResult,
  QuotePolicy,
  SendTextOptions
} from '../../platform/transport/transportTypes';
import { WHATSAPP_POLL_MAX_OPTIONS } from '../../platform/transport/pollContract';
import type { FlowPromptPresentationDecision } from './flowPromptPresentation';

import { nativeFlowContent, type NativeFlowContent } from './nativeFlowPrompt';
export const FLOW_PROMPT_DELIVERY_PLAN_VERSION = 2;

export type FlowPromptDeliveryRoute = 'primary' | 'fallback';

export interface FlowPromptTextDeliveryOptions {
  urlPreview?: SendTextOptions['urlPreview'];
  inlineMentions?: boolean | undefined;
  mentionAll?: boolean | undefined;
  groupMentions?: Array<{ groupJid: string; groupSubject: string }> | undefined;
  mentionedWids?: string[] | undefined;
  quotePolicy?: QuotePolicy | undefined;
  quotedMessageId?: string | undefined;
  requiredRemoteChatId?: string | undefined;
  waitForServerAck?: boolean | undefined;
  deliveryAckTimeoutMs?: number | undefined;
}

interface FlowPromptDeliveryPartBase {
  key: string;
  chatId: string;
  idempotencyKey: string;
  /** Identifies the message that lock acknowledgements should quote. */
  questionAnchor?: boolean | undefined;
}

export interface FlowPromptTextDeliveryPart extends FlowPromptDeliveryPartBase {
  messageKind: 'text';
  text: string;
  options?: FlowPromptTextDeliveryOptions | undefined;
}

export interface FlowPromptPollDeliveryPart extends FlowPromptDeliveryPartBase {
  messageKind: 'poll';
  question: string;
  options: string[];
  allowMultipleAnswers: false;
}

export interface FlowPromptNativeDeliveryPart extends FlowPromptDeliveryPartBase {
  messageKind: 'native';
  content: NativeFlowContent;
}
export type FlowPromptDeliveryPart = FlowPromptTextDeliveryPart | FlowPromptPollDeliveryPart | FlowPromptNativeDeliveryPart;

export interface FlowPromptDeliveryPlan {
  version: 1 | typeof FLOW_PROMPT_DELIVERY_PLAN_VERSION;
  presentationDecisions: FlowPromptPresentationDecision[];
  maxOptionsPerPoll: number;
  scheduleReconciliation: boolean;
  primaryParts: FlowPromptDeliveryPart[];
  fallback?: PrivateDeliveryFallback | undefined;
  fallbackParts?: FlowPromptTextDeliveryPart[] | undefined;
}

const quotePolicySchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('required'),
    messageId: z.string().min(1),
    sourceChatId: z.string().min(1).optional(),
    reason: z.string().min(1).optional()
  }).strict(),
  z.object({
    mode: z.literal('optional'),
    messageId: z.string().min(1),
    sourceChatId: z.string().min(1).optional(),
    reason: z.string().min(1).optional()
  }).strict(),
  z.object({
    mode: z.literal('none'),
    reason: z.string().min(1)
  }).strict()
]);

const textDeliveryOptionsSchema = z.object({
  urlPreview: z.object({ url: z.string().url(), title: z.string().min(1).max(512), description: z.string().max(2048).optional() }).strict().optional(),
  inlineMentions: z.boolean().optional(),
  mentionAll: z.boolean().optional(),
  groupMentions: z.array(z.object({ groupJid: z.string().endsWith('@g.us'), groupSubject: z.string().min(1) }).strict()).optional(),
  mentionedWids: z.array(z.string().min(1)).optional(),
  quotePolicy: quotePolicySchema.optional(),
  quotedMessageId: z.string().min(1).optional(),
  requiredRemoteChatId: z.string().min(1).optional(),
  waitForServerAck: z.boolean().optional(),
  deliveryAckTimeoutMs: z.number().int().positive().optional()
}).strict();

const partBaseSchema = {
  key: z.string().min(1),
  chatId: z.string().min(1),
  idempotencyKey: z.string().min(1),
  questionAnchor: z.boolean().optional()
};

const deliveryPartSchema = z.discriminatedUnion('messageKind', [
  z.object({ ...partBaseSchema, messageKind: z.literal('native'), content: nativeFlowContent }).strict(),
  z.object({
    ...partBaseSchema,
    messageKind: z.literal('text'),
    text: z.string().min(1),
    options: textDeliveryOptionsSchema.optional()
  }).strict(),
  z.object({
    ...partBaseSchema,
    messageKind: z.literal('poll'),
    question: z.string().min(1),
    options: z.array(z.string().min(1)).min(2).max(WHATSAPP_POLL_MAX_OPTIONS),
    allowMultipleAnswers: z.literal(false)
  }).strict()
]);

const fallbackSchema = z.object({
  chatId: z.string().min(1),
  mentionedWids: z.array(z.string().min(1)),
  quotePolicy: quotePolicySchema.optional(),
  quotedMessageId: z.string().min(1).optional()
}).strict();

const presentationDecisionSchema = z.object({
  recipientWid: z.string().min(1),
  mode: z.enum(['poll', 'text', 'text_then_poll', 'buttons', 'list', 'inline-form', 'carousel']),
  reason: z.enum([
    'qualified_native', 'native_unqualified', 'native_content_limits', 'carousel_unavailable',
    'private_preferred',
    'group_chat',
    'requested_text',
    'multiple_requires_submission',
    'not_enough_poll_options',
    'title_too_long',
    'options_too_long'
  ])
}).strict();

const deliveryPlanSchema = z.object({
  version: z.union([z.literal(1), z.literal(FLOW_PROMPT_DELIVERY_PLAN_VERSION)]),
  presentationDecisions: z.array(presentationDecisionSchema),
  maxOptionsPerPoll: z.number().int().positive(),
  scheduleReconciliation: z.boolean(),
  primaryParts: z.array(deliveryPartSchema).min(1),
  fallback: fallbackSchema.optional(),
  fallbackParts: z.array(deliveryPartSchema).optional()
}).strict().superRefine((plan, context) => {
  if (plan.version === 1 && plan.primaryParts.some(p => p.messageKind === 'native')) {
    context.addIssue({ code: 'custom', message: 'Native prompt delivery requires plan version 2.' });
  }
  if (Boolean(plan.fallback) !== Boolean(plan.fallbackParts?.length)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'FlowPrompt fallback metadata and parts must be defined together.' });
  }
  if (plan.fallbackParts?.some((part) => part.messageKind !== 'text')) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'FlowPrompt fallback plans may contain only text parts.'
    });
  }
  const allParts = [...plan.primaryParts, ...(plan.fallbackParts ?? [])];
  if (new Set(allParts.map((part) => part.key)).size !== allParts.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'FlowPrompt delivery part keys must be unique.' });
  }
  if (new Set(allParts.map((part) => part.idempotencyKey)).size !== allParts.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'FlowPrompt delivery idempotency keys must be unique.' });
  }
  for (const routeParts of [plan.primaryParts, plan.fallbackParts ?? []]) {
    if (routeParts.length === 0 || routeParts.every((part) => part.questionAnchor === undefined)) {
      continue;
    }
    if (routeParts.some((part) => part.questionAnchor === undefined)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'FlowPrompt delivery plans with question anchors must classify every part.'
      });
      continue;
    }
    const chatIds = new Set(routeParts.map((part) => part.chatId));
    for (const chatId of chatIds) {
      if (routeParts.filter((part) => part.chatId === chatId && part.questionAnchor).length !== 1) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `FlowPrompt delivery plan must define exactly one question anchor for ${chatId}.`
        });
      }
    }
  }
  for (const part of allParts) {
    if (part.messageKind === 'text' && part.options?.requiredRemoteChatId !== part.chatId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `FlowPrompt text delivery part ${part.key} must pin its remote chat id.`
      });
    }
  }
  if (plan.fallback && plan.fallbackParts?.some((part) => part.chatId !== plan.fallback?.chatId)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'FlowPrompt fallback parts must target the declared fallback chat.'
    });
  }
});

export function parseFlowPromptDeliveryPlan(value: unknown): FlowPromptDeliveryPlan | undefined {
  const parsed = deliveryPlanSchema.safeParse(value);
  return parsed.success ? parsed.data as FlowPromptDeliveryPlan : undefined;
}

export function flowPromptDeliveryPlanJson(plan: FlowPromptDeliveryPlan): Prisma.InputJsonValue {
  return deliveryPlanSchema.parse(plan) as unknown as Prisma.InputJsonValue;
}

export function activeFlowPromptDeliveryParts(
  plan: FlowPromptDeliveryPlan,
  route: FlowPromptDeliveryRoute
): FlowPromptDeliveryPart[] {
  return route === 'fallback' ? plan.fallbackParts ?? [] : plan.primaryParts;
}

export function hasFlowPromptDeliveryFallback(plan: FlowPromptDeliveryPlan): boolean {
  return Boolean(plan.fallback && plan.fallbackParts?.length);
}

export function privateDeliveryFallbackResultForPlan(
  plan: FlowPromptDeliveryPlan,
  route: FlowPromptDeliveryRoute,
  reason?: string | undefined
): PrivateDeliveryFallbackResult | undefined {
  if (route !== 'fallback' || !plan.fallback) {
    return undefined;
  }
  return {
    ...plan.fallback,
    reason: reason?.trim() || 'private delivery failed before acceptance'
  };
}

export function sendTextOptionsForDeliveryPart(part: FlowPromptTextDeliveryPart): SendTextOptions {
  return {
    idempotencyKey: part.idempotencyKey,
    ...(part.options ?? {})
  };
}
