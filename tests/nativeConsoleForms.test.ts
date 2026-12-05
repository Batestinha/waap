import { describe, expect, it } from 'vitest';
import {
  checkedFormAnswers,
  nativeContentSchema,
  type InlineForm
} from '../src/platform/whatsappControls/nativeContent';
import { encodeFormReply, formSubmissionKey } from '../src/platform/whatsappControls/formReply';
const form: InlineForm = {
  kind: 'inline-form',
  title: 'Cores',
  body: 'Escolhe',
  fields: [
    {
      id: 'cor',
      label: 'Cor',
      multiple: false,
      customAnswer: false,
      choices: [{ id: 'verde', title: 'Verde' }]
    }
  ]
};
describe('linked-account form submissions', () => {
  it('only accepts choices offered by this parent and normalizes multi-select order', () => {
    for (const answers of [{}, { cor: 'azul' }, { cor: ['verde'] }, { cor: 'verde', extra: 'x' }])
      expect(() => checkedFormAnswers(form, answers)).toThrow();
    const multi = {
      ...form,
      fields: [
        {
          ...form.fields[0]!,
          multiple: true,
          choices: [...form.fields[0]!.choices, { id: 'azul', title: 'Azul' }]
        }
      ]
    };
    expect(checkedFormAnswers(multi, { cor: ['verde', 'azul'] })).toEqual({ cor: ['azul', 'verde'] });
    expect(() => checkedFormAnswers(multi, { cor: ['verde', 'verde'] })).toThrow();
  });
  it('quotes the actual offered form and sends a WhatsApp native response', () => {
    expect(nativeContentSchema.parse({ kind: 'form-offer', prompt: form })).toMatchObject({ prompt: form });
    const { content } = encodeFormReply({
      kind: 'inline-form-response',
      parentId: 'abc',
      participant: '123456789@lid',
      form,
      answers: { cor: 'verde' }
    });
    expect(content.contextInfo).toMatchObject({
      stanzaID: 'abc',
      participant: '123456789@lid',
      quotedMessage: { interactiveMessage: { header: { title: 'Cores' } } }
    });
    expect(content.body.text).toBe('Cor — Verde');
    expect(JSON.parse(content.nativeFlowResponseMessage.paramsJSON)).toEqual({ cor: 'verde' });
    expect(formSubmissionKey('a', 'c', 'p')).not.toEqual(formSubmissionKey('b', 'c', 'p'));
  });
});
