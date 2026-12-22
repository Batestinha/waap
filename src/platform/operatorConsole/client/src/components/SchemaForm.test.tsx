import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ControlValueResponse } from '../types';
import { defaultForSchema, SchemaForm, SchemaValueInput } from './SchemaForm';
import { chatOperationSchema } from '../../../whatsappOperations';

describe('schema field presentation', () => {
  beforeAll(() => vi.stubGlobal('React', React));
  afterAll(() => vi.unstubAllGlobals());
  it('keeps transport policies out of generic control forms', () => {
    const controls = ['groupControlGovernor.lookupBurst', 'privateMessageSafety.privateBurst',
      'trafficLimits.groupControlGovernor.lookupBurst.max', 'nativeControls.list'].map(key => ({
      descriptor: { id: 'runtime.transport.' + key, section: 'Transport', label: key }
    } as ControlValueResponse));
    const html = renderToStaticMarkup(<SchemaForm controls={controls} onChanged={() => {}} onMessage={() => {}} />);
    expect(html).toContain('No configurable controls');
  });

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
    expect(html).toContain('aria-label="Message"');
    expect(html).not.toContain('value="stable-message-id"');
  });

  it.each([
    { schema: { type: 'boolean' } as const, value: true },
    { schema: { type: 'number' } as const, value: 30 },
    { schema: { type: 'string' } as const, value: 'sample' },
  ])('names the editable $schema.type control', ({ schema, value }) => {
    const html = renderToStaticMarkup(<SchemaValueInput label="Plugin setting" schema={schema}
      value={value} onChange={() => {}} onCommit={() => {}} />);
    expect(html).toMatch(/<(?:input\b|[^>]+role="switch")[^>]*aria-label="Plugin setting"/u);
  });

  it('does not offer arbitrary fields for an explicitly fieldless action', () => {
    const html = renderToStaticMarkup(<SchemaValueInput schema={{ type: 'object', properties: {} }}
      value={{}} onChange={() => {}} onCommit={() => {}} />);
    expect(html).toContain('No fields.');
    expect(html).not.toContain('Add field');
  });

  it('renders literal multiline messages in the shared editor without offering substitutions', () => {
    const html = renderToStaticMarkup(<SchemaValueInput schema={{ type: 'string', max: 4000 }}
      ui={{ widget: 'text', label: 'Rules', multiline: true, templateDialect: 'token-substitution-v1' }}
      value={'Be kind.\nUse {braces} literally.'} onChange={() => {}} onCommit={() => {}} />);
    expect(html).toContain('data-template-builder');
    expect(html).toContain('<textarea');
    expect(html).toContain('aria-label="Rules"');
    expect(html).not.toContain('class="guided-token-button"');
    expect(html).not.toContain('Template needs attention');
  });

  it('previews only declared substitutions and keeps literal braces in the sample', () => {
    const html = renderToStaticMarkup(<SchemaValueInput schema={{ type: 'string', max: 2000 }}
      ui={{ widget: 'text', label: 'Welcome', multiline: true, templateDialect: 'token-substitution-v1',
        templateVariables: [{ token: 'name', label: 'Member name', sampleValue: 'Ana' }] }}
      value="Hello {name}! Bring {kit}." onChange={() => {}} onCommit={() => {}} />);
    expect(html).toContain('data-template-builder');
    expect(html).toContain('Member name');
    expect(html).toContain('Hello Ana! Bring {kit}.');
  });
});
