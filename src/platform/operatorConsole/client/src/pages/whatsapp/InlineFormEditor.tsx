import { StringListInput } from '../../components/SchemaForm';
import { useState } from 'react';
import { Trash2 } from "#ui/icons";
import { Button, Checkbox, Input, Select, Space, TextArea, ButtonGroup, RadioGroup, CheckboxGroup } from '#ui';
import type { InlineForm } from '../../../../../whatsappControls/nativeContent';

export const formLabel = (en: string, pt: string) =>
  navigator.language.toLowerCase().startsWith('pt') ? pt : en;
const t = formLabel;
const choice = () => ({ id: crypto.randomUUID(), title: '' });
const question = (): InlineForm['fields'][number] => ({
  id: crypto.randomUUID(),
  label: '',
  multiple: false,
  customAnswer: false,
  choices: [choice(), choice()]
});
export const newInlineForm = (): InlineForm => ({
  kind: 'inline-form',
  title: '',
  body: '',
  fields: [question()]
});

// Component keys stay stable while typing. The sent form uses human-readable
// field and choice IDs so a bot sees, for example, { cor: 'verde' }.
export function authoredInlineForm(form: InlineForm): InlineForm {
  const name = (text: string, fallback: string, used: Set<string>) => {
    const base =
      text
        .normalize('NFKD')
        .replace(/\p{Diacritic}/gu, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 120) || fallback;
    let id = base;
    for (let n = 2; used.has(id); n++) id = base + '_' + n;
    used.add(id);
    return id;
  };
  const fields = new Set(['form', '__proto__', 'constructor', 'prototype']);
  return {
    ...form,
    fields: form.fields.map((field) => {
      const choices = new Set<string>();
      return {
        ...field,
        id: name(field.label, field.id, fields),
        choices: field.choices.map((c) => ({ ...c, id: name(c.title, c.id, choices) }))
      };
    })
  };
}
export function InlineFormEditor({
  form,
  onChange,
  disabled
}: {
  form: InlineForm;
  onChange: (form: InlineForm) => void;
  disabled: boolean;
}) {
  const update = (index: number, value: Partial<InlineForm['fields'][number]>) =>
    onChange({
      ...form,
      fields: form.fields.map((field, i) => (i === index ? { ...field, ...value } : field))
    });
  return (
    <fieldset disabled={disabled} className="inline-form-fields">
      <label>
        {t('Title', 'Título')}
        <Input
          required
          maxLength={120}
          value={form.title}
          onChange={(e) => onChange({ ...form, title: e.target.value })}
        />
      </label>
      <label>
        {t('Instructions', 'Instruções')}
        <TextArea
          required
          maxLength={1024}
          value={form.body}
          onChange={(e) => onChange({ ...form, body: e.target.value })}
        />
      </label>
      {form.fields.map((field, i) => (
        <fieldset key={field.id}>
          <legend>
            {t('Question', 'Pergunta')} {i + 1}
          </legend>
          <label>
            {t('Question text', 'Texto da pergunta')}
            <Input
              required
              maxLength={200}
              value={field.label}
              onChange={(e) => update(i, { label: e.target.value })}
            />
          </label>
          <Checkbox checked={field.multiple} onChange={(e) => update(i, { multiple: e.target.checked })}>
            {t('Allow multiple choices', 'Permitir várias opções')}
          </Checkbox>
          <Checkbox
            checked={field.customAnswer}
            onChange={(e) => update(i, { customAnswer: e.target.checked })}
          >
            {t('Allow a written answer', 'Permitir uma resposta escrita')}
          </Checkbox>
          {field.choices.map((c, j) => (
            <ButtonGroup block key={c.id}>
              <Input
                aria-label={t('Option', 'Opção') + ' ' + (j + 1)}
                placeholder={t('Option', 'Opção') + ' ' + (j + 1)}
                maxLength={100}
                value={c.title}
                onChange={(e) =>
                  update(i, {
                    choices: field.choices.map((v, k) => (j === k ? { ...v, title: e.target.value } : v))
                  })
                }
              />
              <Button
                aria-label={t('Remove option', 'Remover opção') + ' ' + (j + 1)}
                icon={<Trash2 size={16} aria-hidden="true" />}
                disabled={field.choices.length <= 1}
                onClick={() => update(i, { choices: field.choices.filter((_, k) => k !== j) })}
              />
            </ButtonGroup>
          ))}
          <Space wrap>
            <Button
              disabled={field.choices.length >= 10}
              onClick={() => update(i, { choices: [...field.choices, choice()] })}
            >
              {t('Add option', 'Adicionar opção')}
            </Button>
            <Button
              disabled={i === 0}
              onClick={() => {
                const fields = [...form.fields];
                fields.splice(i - 1, 0, fields.splice(i, 1)[0]!);
                onChange({ ...form, fields });
              }}
            >
              {t('Move up', 'Mover para cima')}
            </Button>
            <Button
              disabled={form.fields.length <= 1}
              onClick={() => onChange({ ...form, fields: form.fields.filter((_, k) => k !== i) })}
            >
              {t('Remove question', 'Remover pergunta')}
            </Button>
          </Space>
        </fieldset>
      ))}
      <Button
        disabled={form.fields.length >= 20}
        onClick={() => onChange({ ...form, fields: [...form.fields, question()] })}
      >
        {t('Add question', 'Adicionar pergunta')}
      </Button>
    </fieldset>
  );
}

export function FormAnswerFields({
  form,
  onChange
}: {
  form: InlineForm;
  onChange: (answers: Record<string, string | string[]>) => void;
}) {
  const [answers, setAnswers] = useState<Record<string, string | string[]>>({});
  function change(id: string, value: string | string[] | undefined) {
    const next = { ...answers };
    if (!value?.length) delete next[id];
    else next[id] = value;
    setAnswers(next);
    onChange(next);
  }
  return (
    <div className="inline-form-fields">
      <p>{form.body}</p>
      {form.fields.map(f => {
        const options = f.choices.map(c => ({ value: c.id, label: c.title }));
        const current = answers[f.id];
        const values = Array.isArray(current) ? current : current ? [current] : [];
        const short = !f.customAnswer && options.length > 0 && options.length <= 4;
        return <fieldset key={f.id} className="inline-answer"><legend>{f.label}</legend>
          {short ? f.multiple
            ? <CheckboxGroup aria-label={f.label} className="stacked-choices" value={values} options={options} onChange={v => change(f.id, v)} />
            : <><RadioGroup aria-label={f.label} className="stacked-choices" value={current} options={options}
                onChange={event => change(f.id, event.target.value)} />
              {current && <Button variant="link" size="small" onClick={() => change(f.id, undefined)}>{t('Clear answer', 'Limpar resposta')}</Button>}</>
          : f.customAnswer || f.multiple
            ? <StringListInput ariaLabel={f.label} mode={f.customAnswer ? 'tags' : 'multiple'} value={values} allowClear
                maxCount={f.multiple ? 10 : 1} options={options} onChange={v => change(f.id, f.multiple ? v : v[0])} />
            : <Select<string> aria-label={f.label} className="full-width" allowClear showSearch optionFilterProp="label"
                value={values[0] ?? null} options={options} onChange={v => change(f.id, v)} />}
        </fieldset>;
      })}
      {form.footer && <small>{form.footer}</small>}
    </div>
  );
}
