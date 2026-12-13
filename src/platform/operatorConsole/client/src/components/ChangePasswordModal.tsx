import { useState, type ReactElement } from 'react';
import { Alert, Form, Input, Modal, message } from '@m3/ui';
import { api } from '../api/client';
import { authenticationLocale } from '../api/browser-auth';

interface Values { currentPassword: string; newPassword: string; confirm: string }

/** Built-in sign-in only: change the signed-in account's password (other sessions sign out). */
export function ChangePasswordModal(props: { open: boolean; onClose: () => void }): ReactElement {
  const [form] = Form.useForm<Values>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const text = copy();
  async function save(values: Values): Promise<void> {
    setBusy(true);
    setError('');
    try {
      await api('/api/v1/auth/local/password', { method: 'POST', bodyJson: { currentPassword: values.currentPassword, newPassword: values.newPassword } });
      void message.success(text.done);
      form.resetFields();
      props.onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }
  return <Modal title={text.title} open={props.open} onCancel={props.onClose} okText={text.save} confirmLoading={busy}
    onOk={() => form.submit()} destroyOnClose>
    {error ? <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} /> : null}
    <Form<Values> form={form} layout="vertical" requiredMark={false} onFinish={(values) => void save(values)}>
      <Form.Item name="currentPassword" label={text.current} rules={[{ required: true, message: text.required }]}>
        <Input.Password autoComplete="current-password" />
      </Form.Item>
      <Form.Item name="newPassword" label={text.next} extra={text.help} rules={[{ required: true, message: text.required }, { min: 12, message: text.help }]}>
        <Input.Password autoComplete="new-password" />
      </Form.Item>
      <Form.Item name="confirm" label={text.confirm} dependencies={['newPassword']} rules={[
        { required: true, message: text.required },
        ({ getFieldValue }) => ({ validator: async (_rule, value) => {
          if (value && value !== getFieldValue('newPassword')) throw new Error(text.mismatch);
        } })
      ]}>
        <Input.Password autoComplete="new-password" />
      </Form.Item>
    </Form>
  </Modal>;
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
