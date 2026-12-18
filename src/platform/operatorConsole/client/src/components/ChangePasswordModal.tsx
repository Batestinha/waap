import { useFormController, Field, Alert, Form, ConfirmationDialog, toast, PasswordField } from "#ui";

import { useState, type ReactElement } from 'react';

import { api } from '../api/client';
import { authenticationLocale } from '../api/browser-auth';

interface Values { currentPassword: string; newPassword: string; confirm: string }

/** Built-in sign-in only: change the signed-in account's password (other sessions sign out). */
export function ChangePasswordModal(props: { open: boolean; onClose: () => void }): ReactElement {
  const form = useFormController<Values>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const text = copy();
  async function save(values: Values): Promise<void> {
    setBusy(true);
    setError('');
    try {
      await api('/api/v1/auth/local/password', { method: 'POST', bodyJson: { currentPassword: values.currentPassword, newPassword: values.newPassword } });
      void toast.success(text.done);
      form.reset();
      props.onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }
  return <ConfirmationDialog confirm={{ label: text.save, onPress: () => form.submit(), busy: busy }} title={text.title} open={props.open} onDismiss={props.onClose} unmountOnClose>
    {error ? <Alert tone="error" withIcon title={error} style={{ marginBottom: 16 }} /> : null}
    <Form<Values> controller={form} layout="vertical" showRequired={false} onValidSubmit={(values) => void save(values)}>
      <Field name="currentPassword" label={text.current} rules={[{ required: true, message: text.required }]}>
        <PasswordField autoComplete="current-password" />
      </Field>
      <Field name="newPassword" label={text.next} description={text.help} rules={[{ required: true, message: text.required }, { min: 12, message: text.help }]}>
        <PasswordField autoComplete="new-password" />
      </Field>
      <Field name="confirm" label={text.confirm} revalidateOn={['newPassword']} rules={[
        { required: true, message: text.required },
        ({ getValue }) => ({ validator: async (_rule, value) => {
          if (value && value !== getValue('newPassword')) throw new Error(text.mismatch);
        } })
      ]}>
        <PasswordField autoComplete="new-password" />
      </Field>
    </Form>
  </ConfirmationDialog>;
}

function copy() {
  return authenticationLocale() === 'en' ? {
    title: 'Change password', save: 'Change password', current: 'Current password', next: 'New password',
    confirm: 'Repeat the new password', help: 'At least 12 characters. Your other signed-in browsers sign out.',
    mismatch: 'The passwords differ.', required: 'Required', done: 'Password changed.'
  } : {
    title: 'Alterar palavra-passe', save: 'Alterar palavra-passe', current: 'Palavra-passe atual', next: 'Nova palavra-passe',
    confirm: 'Repita a nova palavra-passe', help: 'Pelo menos 12 caracteres. As outras sessões terminam.',
    mismatch: 'As palavras-passe são diferentes.', required: 'Obrigatório', done: 'Palavra-passe alterada.'
  };
}
