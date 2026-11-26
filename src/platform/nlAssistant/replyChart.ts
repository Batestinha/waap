import { z } from 'zod';
import type { TransportFile } from '../transport/transportTypes';
import { logger } from '../logging/logger';
import { requestsPlainReply, type AssistantReplyStyle } from './replyStyle';

const label = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\p{C}\r\n]+$/u);
export const assistantReplyChartSchema = z.object({
  title: label(64),
  unit: label(20),
  points: z.array(z.object({ label: label(42), value: z.number().finite().min(-1e12).max(1e12) }).strict())
    .min(2).max(8)
}).strict().refine(({ points }) => new Set(points.map(point => point.label)).size === points.length);

export type AssistantReplyChart = z.infer<typeof assistantReplyChartSchema>;

export function parseAssistantReplyChart(value: unknown): AssistantReplyChart | undefined {
  if (value === undefined || value === null) return;
  try {
    if (typeof value === 'string') {
      if (value.length > 2300) return;
      value = JSON.parse(value);
    }
    const chart = assistantReplyChartSchema.safeParse(value);
    return chart.success ? chart.data : undefined;
  } catch {
    return undefined;
  }
}

function xml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export async function renderAssistantReplyChart(chart: AssistantReplyChart | undefined,
  style: AssistantReplyStyle | undefined, question: string, locale?: string): Promise<TransportFile | undefined> {
  if (!chart || style?.visuals !== 'prefer' || requestsPlainReply(question)) return;
  const values = chart.points.map(point => point.value);
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  if (max === min) return;
  const width = 900;
  const height = 90 + chart.points.length * 66;
  const horizontal = (value: number) => 46 + (value - min) / (max - min) * (width - 92);
  let format: Intl.NumberFormat;
  try { format = new Intl.NumberFormat(locale, { maximumSignificantDigits: 12 }); }
  catch { format = new Intl.NumberFormat('en', { maximumSignificantDigits: 12 }); }
  const rows = chart.points.map(({ label: name, value }, index) => {
    const y = 90 + index * 66;
    const bar = Math.max(1, Math.abs(horizontal(value) - horizontal(0)));
    return `<text x="46" y="${y}" font-size="21">${xml(name)}</text>
      <text text-anchor="end" x="${width - 46}" y="${y}" font-size="21">${xml(format.format(value))}</text>
      <rect fill="#248875" rx="4" x="${Math.min(horizontal(0), horizontal(value))}" y="${y + 13}" width="${bar}" height="20"/>`;
  });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="100%" height="100%" fill="#f4faf8"/>
    <g font-family="sans-serif" fill="#16342e">
      <text x="46" y="42" font-weight="bold" font-size="23">${xml(chart.title)}</text>
      <text x="${width - 46}" y="42" text-anchor="end" font-size="17">${xml(chart.unit)}</text>
      ${rows.join('')}
    </g></svg>`;
  try {
    const { default: sharp } = await import('sharp');
    return { filename: 'comparison.png', mimeType: 'image/png', buffer: await sharp(Buffer.from(svg)).png().toBuffer() };
  } catch (error) {
    logger.warn({ errorName: error instanceof Error ? error.name : 'unknown' }, 'Assistant comparison chart could not be rendered');
    return undefined;
  }
}
