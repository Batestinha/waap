import {
  useFormController, Field, useFeedback, Alert, Button, Checkbox, Form, Input, ConfirmationDialog, Space, BodyText,
  BodyParagraph, PasswordField,
} from "#ui";

import { z } from 'zod';
import { useEffect, useRef, useState } from 'react';

import { api, errorMessage } from '../../api/client';
import { Section, SettingRow } from '../../components/modern';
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
const appTypeLabel = (kind?: string) =>
  kind === 'personal'
    ? t('Personal', 'Pessoal')
    : kind === 'business'
      ? 'Business'
      : t('Unknown', 'Desconhecido');
export function CloudConnectionPanel({ binding, accountType, onChanged }: { binding: string; accountType?: string | undefined; onChanged: () => void }) {
  const base = '/api/v1/whatsapp-accounts/' + encodeURIComponent(binding) + '/cloud-binding';
  const [state, setState] = useState<State>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [hookToken, setHookToken] = useState('');
  const form = useFormController();
  const { dialogs, toast } = useFeedback();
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
    form.reset();
    form.patchValues({
      wabaId: state?.wabaId,
      phoneNumberId: state?.phoneNumberId,
      graphVersion: state?.graphVersion ?? 'v27.0',
      recipients: state?.recipients ?? [],
      rotateWebhook: false
    });
    setEditing(true);
  };
  const save = async () => {
    const fields = await form.validate();
    await act(async () => {
      const result = await api<{ webhookVerifyToken?: string }>(base, {
        method: 'PUT',
        bodyJson: { ...fields, revision: state?.revision ?? 0 }
      });
      form.reset();
      setEditing(false);
      setHookToken(result.webhookVerifyToken ?? '');
    });
  };
  const business = state?.account.appType === 'business';
  const connected = state && state.source !== 'none';
  const required = [{ required: true, message: t('Required', 'Obrigatório') }];
  const callback = state ? new URL(state.callbackPath, window.location.origin).href : '';
  return (
    <Section boxed title="Meta Cloud">
      <Space direction="vertical" className="full-width">
        <SettingRow label={t('Account Type', 'Tipo de conta')} help={appTypeLabel(state?.account.appType ?? accountType)}>
          <Button
            variant="text"
            size="small"
            busy={busy}
            onClick={() =>
              void act(async () => {
                await api(base + '/refresh', { method: 'POST', bodyJson: {} });
              })
            }
          >
            {t('Refresh Account Type', 'Atualizar tipo de conta')}
          </Button>
        </SettingRow>
        {state && !business && (
          <BodyText type="secondary">
            {t(
              'Meta Cloud requires a verified WhatsApp Business number. Linked accounts can use inline forms.',
              'A Meta Cloud requer um número WhatsApp Business verificado. As contas associadas podem usar formulários na conversa.'
            )}
          </BodyText>
        )}
        {connected && (
          <>
            <BodyText>
              {state.source === 'server'
                ? t('Server-managed connection', 'Ligação gerida pelo servidor')
                : t('Connected', 'Ligado')}{' '}
              · {state.phoneNumberId}
            </BodyText>
            <BodyText>
              {t('Credentials', 'Credenciais')} ·{' '}
              {state.credentialsCheckedAt
                ? t('Verified', 'Verificadas')
                : t('Verification pending', 'Verificação pendente')}
            </BodyText>
            <BodyText>
              {t('Webhook', 'Webhook')} ·{' '}
              {state.webhookVerifiedAt
                ? t('Callback verified', 'Endereço verificado')
                : t('Waiting for Meta verification', 'A aguardar verificação da Meta')}
              {state.signedEventAt ? ' · ' + t('Signed event received', 'Evento assinado recebido') : ''}
            </BodyText>
            <BodyText copyable={{ text: callback }}>{callback}</BodyText>
          </>
        )}
        {hookToken && (
          <Alert
            tone="info"
            title={t(
              'Copy the verification token into your Meta webhook settings now.',
              'Copia o token de verificação para as definições do webhook na Meta.'
            )}
            detail={
              <BodyText code copyable>
                {hookToken}
              </BodyText>
            }
            dismissible
            onDismiss={() => setHookToken('')}
          />
        )}
        <Space wrap>
          {business && state?.source !== 'server' && (
            <Button variant="text" disabled={busy} onClick={edit}>
              {connected
                ? t('Update credentials', 'Atualizar credenciais')
                : t('Connect Meta Cloud…', 'Ligar à Meta Cloud')}
            </Button>
          )}
          {business && connected && (
            <Button
              variant="text"
              busy={busy}
              onClick={() =>
                void act(async () => {
                  await api(base + '/verify', { method: 'POST', bodyJson: {} });
                  toast.success(
                    t('Meta verified the number.', 'A Meta verificou o número.')
                  );
                })
              }
            >
              {t('Test connection', 'Testar ligação')}
            </Button>
          )}
          {state?.source === 'console' && (
            <Button
              variant="text"
              destructive
              disabled={busy}
              onClick={() =>
                dialogs.confirm({
                  title: t('Disconnect Meta Cloud?', 'Desligar a Meta Cloud?'),
                  confirm: { destructive: true, onPress: () =>
                    act(async () => {
                      await api(base, { method: 'DELETE', bodyJson: { revision: state.revision } });
                      setHookToken('');
                    }) },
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
        {error && !editing && <Alert tone="error" title={error} />}
      </Space>
      <ConfirmationDialog confirm={{ label: t('Verify and save', 'Verificar e guardar'), onPress: () => void save().catch(() => {}), busy: busy }}
        open={editing}
        title={t('Connect Meta Cloud…', 'Ligar à Meta Cloud')}
        onDismiss={() => {
          if (!busy) {
            setEditing(false);
            form.reset();
          }
        }}
      >
        <BodyParagraph>
          {t(
            'In your Meta developer app, open WhatsApp → API Setup for the two IDs and an access token with WhatsApp management and messaging permissions. Find the app secret in App settings → Basic.',
            'Na tua aplicação Meta, abre WhatsApp → Configuração da API para obteres os dois IDs e um token com permissões de gestão e mensagens do WhatsApp. O segredo da aplicação fica em Definições da aplicação → Básico.'
          )}
        </BodyParagraph>
        <Form layout="vertical" controller={form} autoComplete="off">
          <Field
            name="wabaId"
            label={t('WhatsApp Business Account ID', 'ID da conta WhatsApp Business')}
            rules={required}
          >
            <Input inputMode="numeric" />
          </Field>
          <Field
            name="phoneNumberId"
            label={t('Number ID', 'ID do número')}
            rules={required}
          >
            <Input inputMode="numeric" />
          </Field>
          <Field
            name="graphVersion"
            label={t('Graph API version', 'Versão da Graph API')}
            rules={required}
          >
            <Input />
          </Field>
          <Field name="accessToken" label={t('Access token', 'Token de acesso')} rules={required}>
            <PasswordField autoComplete="new-password" />
          </Field>
          <Field name="appSecret" label={t('App secret', 'Segredo da aplicação')} rules={required}>
            <PasswordField autoComplete="new-password" />
          </Field>
          <Field
            name="recipients"
            label={t(
              'Allowed recipient numbers, including country code',
              'Números de destino permitidos, incluindo o indicativo'
            )}
            rules={required}
          >
            <StringListInput placeholder={t('Add a number', 'Adicionar um número')} />
          </Field>
          {connected && (
            <Field name="rotateWebhook" bindChecked>
              <Checkbox>
                {t('Replace the webhook verification token', 'Substituir o token de verificação do webhook')}
              </Checkbox>
            </Field>
          )}
        </Form>
        {error && <Alert tone="error" title={error} />}
      </ConfirmationDialog>
    </Section>
  );
}
