import { useState } from 'react';
import { BodyText, Button, ComboBox, Input, Space } from '#ui';
import { formatExample, formatPattern, formattedToken, type DateFormat } from './templateDates';

export function DateFormatPicker({
  token,
  base,
  format,
  apply,
}: {
  token: string;
  base: string;
  format: DateFormat;
  apply: (token: string) => void;
}) {
  const current = formatPattern(token);
  const preset = format.presets.some((p) => p.pattern === current);
  const [custom, setCustom] = useState(Boolean(current && !preset));
  const [pattern, setPattern] = useState(
    current && !preset ? current : (format.presets.find((p) => p.pattern !== 'long')?.pattern ?? ''),
  );
  const example = formatExample(format, pattern);
  const options = [
    { value: 'default', label: 'Profile default · ' + formatExample(format, format.selected) },
    ...format.presets.map((p) => ({ value: p.pattern, label: p.label + ' · ' + p.example })),
    { value: 'custom', label: 'Custom pattern…' },
  ];
  return (
    <Space wrap>
      <ComboBox
        aria-label={'Format ' + format.kind}
        style={{ minWidth: 210 }}
        options={options}
        value={custom ? 'custom' : current || 'default'}
        onChange={(next?: string) => {
          if (next === 'custom') setCustom(true);
          else if (next) apply(formattedToken(base, next === 'default' ? '' : next));
        }}
      />
      {custom && (
        <>
          <Input
            aria-label="Custom pattern"
            maxLength={32}
            value={pattern}
            onChange={(event) => setPattern(event.target.value)}
          />
          <BodyText type="secondary">{Object.keys(format.parts).join(' · ')}</BodyText>
          <span aria-live="polite">{example || 'Use the listed symbols and date separators.'}</span>
          <Button size="small" disabled={!example} onClick={() => apply(formattedToken(base, pattern))}>
            Apply format
          </Button>
        </>
      )}
    </Space>
  );
}
