import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { defaultForSchema, SchemaValueInput } from './SchemaForm';
import { chatOperationSchema } from '../../../whatsappOperations';

describe('schema field presentation', () => {
  beforeAll(() => vi.stubGlobal('React', React));
  afterAll(() => vi.unstubAllGlobals());
  it('submits an untouched empty label list as a valid clear-label operation', () => {
    const draft = defaultForSchema({ type: 'object', properties: { labelIds: { type: 'array', items: { type: 'string' } } } }) as object;
    expect(chatOperationSchema.parse({ kind: 'labels', ...draft })).toEqual({ kind: 'labels', labelIds: [] });
  });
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
