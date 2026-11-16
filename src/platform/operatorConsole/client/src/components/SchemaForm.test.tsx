import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SchemaValueInput } from './SchemaForm';

describe('schema field presentation', () => {
  it('uses field labels and readable choices for a message identifier', () => {
    const html = renderToStaticMarkup(<SchemaValueInput
      schema={{ type: 'object', properties: { messageId: { type: 'string', label: 'Message' } } }}
      stringOptionsByPath={{ messageId: [{ value: 'stable-message-id', label: 'Acceptance message · 18:00' }] }}
      value={{ messageId: 'stable-message-id' }} onChange={() => {}} onCommit={() => {}}
    />);
    expect(html).toContain('>Message</span>');
    expect(html).toContain('Acceptance message · 18:00');
    expect(html).toContain('role="combobox"');
    expect(html).not.toContain('value="stable-message-id"');
  });

  it('does not offer arbitrary fields for an explicitly fieldless action', () => {
    const html = renderToStaticMarkup(<SchemaValueInput schema={{ type: 'object', properties: {} }}
      value={{}} onChange={() => {}} onCommit={() => {}} />);
    expect(html).toContain('No fields.');
    expect(html).not.toContain('Add field');
  });
});
