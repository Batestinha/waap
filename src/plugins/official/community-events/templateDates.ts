import { dateSpanTemplateValues } from '../../../../packages/plugin-sdk/src/date-template';
import type { EventSpanKind } from './span';
export {
  dateTemplateTokens as eventDateTemplateTokens,
  formatTemplateDate as formatEventTemplateDate,
  formatTemplateDateTime as formatEventDateTime
} from '../../../../packages/plugin-sdk/src/date-template';

export function eventSpanTemplateValues(input: {
  startsAt: Date;
  endsAt?: Date | undefined;
  spanKind?: EventSpanKind | undefined;
  timezone: string;
  locale?: string | undefined;
}): Record<string, string> {
  return dateSpanTemplateValues({ ...input, multiDay: input.spanKind === 'multi_day' });
}
