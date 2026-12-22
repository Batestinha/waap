import { expect, it } from 'vitest';
import {
  dateVariables,
  formatExample,
  formatPattern,
  formattedToken,
  type DateField,
} from '../src/platform/operatorConsole/client/src/components/templateDates';
import {
  sampleContext,
  renderSample,
} from '../src/platform/operatorConsole/client/src/builders/structuredList/model';

const date = {
  kind: 'date',
  selected: 'long',
  parts: { D: '6', DD: '06', MM: '12', MMM: 'dez', YYYY: '2026', YY: '26' },
  presets: [{ pattern: 'long', label: 'Long', example: '6 de dezembro de 2026' }],
};
const fields: DateField[] = [
  { token: 'arrival', label: 'Arrival', dateFormat: date, sampleValue: date.presets[0]!.example },
  { token: 'city', label: 'City' },
];
it('allows different formats in the same message and preserves the original inserted variable', () => {
  const text = '{arrival} / {arrival__fmt_DD_2dMM_2dYY} / {arrival__fmt_D_20MMM}';
  const variables = dateVariables(fields, text);
  expect(renderSample(text, variables, sampleContext(variables, {}))).toBe(
    '6 de dezembro de 2026 / 06-12-26 / 6 dez',
  );
  expect(
    sampleContext(variables, { arrival: { available: false, value: '' } }).displayValues.arrival__fmt_D_20MMM,
  ).toBeUndefined();
  expect(formattedToken('arrival', '')).toBe('arrival');
  expect(fields).toHaveLength(2);
});
it('limits patterns to the date parts the plugin declares', () => {
  for (const pattern of ['HH:mm', 'D'.repeat(33), '', '//', 'DD{foo}'])
    expect(formatExample(date, pattern)).toBeUndefined();
  expect(dateVariables(fields, '{unknown__fmt_DD} {city__fmt_DD} {arrival__fmt_HH}')).toBe(fields);
  expect(formattedToken('time', 'HH[h]mm')).toBe('time__fmt_HH_5bh_5dmm');
  expect(formatPattern('time__fmt_HH_5bh_5dmm')).toBe('HH[h]mm');
});
