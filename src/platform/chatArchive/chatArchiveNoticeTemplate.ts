import { z } from 'zod';
import { previewTemplateFragment, renderValueTemplate, validateValueTemplate, type ValueTemplateDefinition } from '../templates/conditionalTemplate';

export const CHAT_ARCHIVE_NOTICE_TEMPLATE_DEFINITION = {
  variables: [
    { token: 'archiveUrl', label: 'Archive URL', sampleValue: 'https://chatarchive.topomare.de' },
    { token: 'scopeName', label: 'Scope name', sampleValue: 'Coastal community' },
    { token: 'userDisplayName', label: 'Your name', sampleValue: 'Alex' }
  ], allowDefault: true, activation: 'always'
} satisfies ValueTemplateDefinition;
export const CHAT_ARCHIVE_NOTICE_TEMPLATE_UI = {
  widget: 'text' as const, multiline: true, templateDialect: 'conditional-values-v2' as const,
  templateVariables: CHAT_ARCHIVE_NOTICE_TEMPLATE_DEFINITION.variables,
  templateConditionVariables: CHAT_ARCHIVE_NOTICE_TEMPLATE_DEFINITION.variables,
  templateActivation: 'always' as const,
  templateDefaultFragment: true, templateEmptyResult: 'reject' as const
};
export const chatArchiveNoticeTemplateSchema = z.string().trim().max(4000).superRefine((value, ctx) => {
  for (const issue of validateValueTemplate(value, CHAT_ARCHIVE_NOTICE_TEMPLATE_DEFINITION)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: issue.message });
  }
});
export const chatArchiveNoticeUrlSchema = z.union([z.literal(''), z.string().url().refine(value => {
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
}, 'Archive URL must use HTTPS without credentials, query, or fragment.')]);

export function renderChatArchiveNotice(input: {
  archiveUrl: string; navigationUrl?: string | undefined; template?: string | undefined; defaultSource: string;
  scopeName?: string | undefined; userDisplayName?: string | undefined;
}): string {
  const origin = chatArchiveNoticeUrlSchema.parse(input.archiveUrl);
  const link = input.navigationUrl && new URL(input.navigationUrl);
  if (link && (link.origin !== new URL(origin).origin || link.username || link.password)) throw new Error('Invalid archive navigation origin.');
  const archiveUrl = link ? link.href : origin;
  const text = previewTemplateFragment(renderValueTemplate(input.template?.trim() || '{{default}}',
    CHAT_ARCHIVE_NOTICE_TEMPLATE_DEFINITION, { displayValues: { archiveUrl,
      scopeName: input.scopeName, userDisplayName: input.userDisplayName }, defaultSource: input.defaultSource })).trim();
  const hasUrl = (text.match(/https:\/\/[^\s<>]+/gu) ?? []).some(value => {
    try { return new URL(value.replace(/[.,!?)\]]+$/u, '')).href === new URL(archiveUrl).href; } catch { return false; }
  });
  return hasUrl ? text : [text, archiveUrl].filter(Boolean).join('\n\n');
}
