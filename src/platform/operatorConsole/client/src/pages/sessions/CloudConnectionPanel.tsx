import { z } from 'zod';
import { useEffect, useRef, useState } from 'react';
import { Alert, App, Button, Checkbox, Form, Input, Modal, Space, Typography } from 'antd';
import { api, errorMessage } from '../../api/client';
import { StringListInput } from '../../components/SchemaForm';
import { NativeActionsPanel } from '../whatsapp/NativeActionsPanel';
import { formLabel as t } from '../whatsapp/InlineFormEditor';

const bindingState = z.object({
  account: z.object({ appType: z.enum(['personal', 'business', 'unknown']) }),
  source: z.enum(['server', 'console', 'none']),
  revision: z.number().int().nonnegative(),
  graphVersion: z.string().optional(), wabaId: z.string().optional(), phoneNumberId: z.string().optional(),
  recipients: z.array(z.string()).optional(),
  callbackPath: z.string().startsWith('/webhooks/whatsapp/flows/'),
  credentialsCheckedAt: z.string().nullish(), webhookVerifiedAt: z.string().nullish(), signedEventAt: z.string().nullish()
});
type State = z.infer<typeof bindingState>;
export const appTypeLabel = (kind?: string) =>
  kind === 'personal'
    ? t('Personal', 'Pessoal')
    : kind === 'business'
      ? 'Business'
      : t('Account type unknown', 'Tipo de conta desconhecido');
export function CloudConnectionPanel({ binding, onChanged }: { binding: string; onChanged: () => void }) {
  const base = '/api/v1/whatsapp-accounts/' + encodeURIComponent(binding) + '/cloud-binding';
  const [state, setState] = useState<State>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [hookToken, setHookToken] = useState('');
  const [form] = Form.useForm();
  const { modal, message } = App.useApp();
  const mounted = useRef(false);
  const reload = async () => {
    const result = bindingState.safeParse(await api<unknown>(base));
    if (!mounted.current) return;
    if (!result.success) {
      setState(undefined);
      throw new Error(t('Cloud connection details are unavailable. Refresh to try again.', 'Os dados da ligação Cloud estão indisponíveis. Atualiza para tentar novamente.'));
    }
    setState(result.data);
  };
  useEffect(() => {
    mounted.current = true;
    void reload().catch((e) => {
      if (mounted.current) setError(errorMessage(e));
    });
    return () => {
      mounted.current = false;
    };
  }, [base]);
  const act = async (run: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await run();
      await reload();
      onChanged();
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const edit = () => {
    setHookToken('');
    form.resetFields();
    form.setFieldsValue({
      wabaId: state?.wabaId,
      phoneNumberId: state?.phoneNumberId,
      graphVersion: state?.graphVersion ?? 'v27.0',
      recipients: state?.recipients ?? [],
      rotateWebhook: false
    });
    setEditing(true);
  };
  const save = async () => {
    const fields = await form.validateFields();
    await act(async () => {
      const result = await api<{ webhookVerifyToken?: string }>(base, {
        method: 'PUT',
        bodyJson: { ...fields, revision: state?.revision ?? 0 }
      });
      form.resetFields();
      setEditing(false);
      setHookToken(result.webhookVerifyToken ?? '');
    });
  };
  const business = state?.account.appType === 'business';
  const connected = state && state.source !== 'none';
  const required = [{ required: true, message: t('Required', 'Obrigatório') }];
  const callback = state ? new URL(state.callbackPath, window.location.origin).href : '';
  return (
    <section aria-label="Meta Cloud">
      <Typography.Title level={4}>Meta Cloud</Typography.Title>
      <Space direction="vertical" className="full-width">
        <Space wrap>
          <Typography.Text>{appTypeLabel(state?.account.appType)}</Typography.Text>
          <Button
            loading={busy}
            onClick={() =>
              void act(async () => {
                await api(base + '/refresh', { method: 'POST', bodyJson: {} });
              })
            }
          >
            {t('Refresh account type', 'Atualizar tipo de conta')}
          </Button>
        </Space>
        {state && !business && (
          <Typography.Text type="secondary">
            {t(
              'Meta Cloud requires a verified WhatsApp Business number. Linked accounts can use inline forms.',
              'A Meta Cloud requer um número WhatsApp Business verificado. As contas associadas podem usar formulários na conversa.'
            )}
          </Typography.Text>
        )}
        {connected && (
          <>
            <Typography.Text>
              {state.source === 'server'
                ? t('Server-managed connection', 'Ligação gerida pelo servidor')
                : t('Connected', 'Ligado')}{' '}
              · {state.phoneNumberId}
            </Typography.Text>
            <Typography.Text>
              {t('Credentials', 'Credenciais')} ·{' '}
              {state.credentialsCheckedAt
                ? t('Verified', 'Verificadas')
                : t('Verification pending', 'Verificação pendente')}
            </Typography.Text>
            <Typography.Text>
              {t('Webhook', 'Webhook')} ·{' '}
              {state.webhookVerifiedAt
                ? t('Callback verified', 'Endereço verificado')
                : t('Waiting for Meta verification', 'A aguardar verificação da Meta')}
              {state.signedEventAt ? ' · ' + t('Signed event received', 'Evento assinado recebido') : ''}
            </Typography.Text>
            <Typography.Text copyable={{ text: callback }}>{callback}</Typography.Text>
          </>
        )}
        {hookToken && (
          <Alert
            type="info"
            message={t(
              'Copy the verification token into your Meta webhook settings now.',
              'Copia o token de verificação para as definições do webhook na Meta.'
            )}
            description={
              <Typography.Text code copyable>
                {hookToken}
              </Typography.Text>
            }
            closable
            onClose={() => setHookToken('')}
          />
        )}
        <Space wrap>
          {business && state?.source !== 'server' && (
            <Button disabled={busy} onClick={edit}>
              {connected
                ? t('Update credentials', 'Atualizar credenciais')
                : t('Connect Meta Cloud', 'Ligar à Meta Cloud')}
            </Button>
          )}
          {business && connected && (
            <Button
              loading={busy}
              onClick={() =>
                void act(async () => {
                  await api(base + '/verify', { method: 'POST', bodyJson: {} });
                  message.success(
                    t('Meta verified the phone number.', 'A Meta verificou o número de telefone.')
                  );
                })
              }
            >
              {t('Test connection', 'Testar ligação')}
            </Button>
          )}
          {state?.source === 'console' && (
            <Button
              danger
              disabled={busy}
              onClick={() =>
                modal.confirm({
                  title: t('Disconnect Meta Cloud?', 'Desligar a Meta Cloud?'),
                  okButtonProps: { danger: true },
                  onOk: () =>
                    act(async () => {
                      await api(base, { method: 'DELETE', bodyJson: { revision: state.revision } });
                      setHookToken('');
                    })
                })
              }
            >
              {t('Disconnect', 'Desligar')}
            </Button>
          )}
        </Space>
        {business && connected && (
          <NativeActionsPanel key={state.revision} runtimeBindingId={binding} cloudOnly />
        )}
        {error && !editing && <Alert type="error" message={error} />}
      </Space>
      <Modal
        open={editing}
        title={t('Connect Meta Cloud', 'Ligar à Meta Cloud')}
        okText={t('Verify and save', 'Verificar e guardar')}
        confirmLoading={busy}
        onOk={() => void save().catch(() => {})}
        onCancel={() => {
          if (!busy) {
            setEditing(false);
            form.resetFields();
          }
        }}
      >
        <Typography.Paragraph>
          {t(
            'In your Meta developer app, open WhatsApp → API Setup for the two IDs and an access token with WhatsApp management and messaging permissions. Find the app secret in App settings → Basic.',
            'Na tua aplicação Meta, abre WhatsApp → Configuração da API para obteres os dois IDs e um token com permissões de gestão e mensagens do WhatsApp. O segredo da aplicação fica em Definições da aplicação → Básico.'
          )}
        </Typography.Paragraph>
        <Form layout="vertical" form={form} autoComplete="off">
          <Form.Item
            name="wabaId"
            label={t('WhatsApp Business Account ID', 'ID da conta WhatsApp Business')}
            rules={required}
          >
            <Input inputMode="numeric" />
          </Form.Item>
          <Form.Item
            name="phoneNumberId"
            label={t('Phone number ID', 'ID do número de telefone')}
            rules={required}
          >
            <Input inputMode="numeric" />
          </Form.Item>
          <Form.Item
            name="graphVersion"
            label={t('Graph API version', 'Versão da Graph API')}
            rules={required}
          >
            <Input />
          </Form.Item>
          <Form.Item name="accessToken" label={t('Access token', 'Token de acesso')} rules={required}>
            <Input.Password autoComplete="new-password" />
          </Form.Item>
          <Form.Item name="appSecret" label={t('App secret', 'Segredo da aplicação')} rules={required}>
            <Input.Password autoComplete="new-password" />
          </Form.Item>
          <Form.Item
            name="recipients"
            label={t(
              'Allowed recipient numbers, including country code',
              'Números de destino permitidos, incluindo o indicativo'
            )}
            rules={required}
          >
            <StringListInput placeholder={t('Add a number', 'Adicionar um número')} />
          </Form.Item>
          {connected && (
            <Form.Item name="rotateWebhook" valuePropName="checked">
              <Checkbox>
                {t('Replace the webhook verification token', 'Substituir o token de verificação do webhook')}
              </Checkbox>
            </Form.Item>
          )}
        </Form>
        {error && <Alert type="error" message={error} />}
      </Modal>
    </section>
  );
}
