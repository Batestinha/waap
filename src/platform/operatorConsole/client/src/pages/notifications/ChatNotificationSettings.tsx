import { useEffect, useState } from 'react';
import { AdwaitaPreferencesGroup, Alert, BodyParagraph, Button, PreferenceField, Switch } from '#ui';
import { useChatNotificationPreferences } from './chatNotifications';

function desktopPermission() {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

export function ChatNotificationSettings() {
  const { owner, preferences, loaded, save } = useChatNotificationPreferences();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const [permission, setPermission] = useState(desktopPermission);
  useEffect(() => {
    const refresh = () => setPermission(desktopPermission());
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);
  if (!owner) return null;
  const pt = navigator.language.startsWith('pt');
  const desktop = pt ? 'Notificações de conversas' : 'Chat notifications';
  const sound = pt ? 'Som das notificações de conversas' : 'Chat notification sound';
  const commit = (patch: Parameters<typeof save>[0]) => {
    setSaving(true);
    setError(false);
    void save(patch).catch(() => setError(true)).finally(() => setSaving(false));
  };
  const askPermission = () => {
    if (desktopPermission() !== 'default') return;
    void Notification.requestPermission().then(setPermission).catch(() => setPermission(desktopPermission()));
  };
  const privacy = pt ? 'Ocultar a pré-visualização da mensagem' : 'Hide message preview';
  return <>
    <AdwaitaPreferencesGroup title={pt ? 'Conversas' : 'Chats'}>
      <PreferenceField label={desktop} kind="switch" help={pt
        ? 'Mostra notificações no ambiente de trabalho e a contagem no separador.'
        : 'Show desktop notifications and a count in the browser tab.'}>
        <Switch aria-label={desktop} checked={preferences.enabled} disabled={!loaded || saving} onChange={enabled => {
          if (enabled) askPermission();
          commit({ enabled });
        }} />
      </PreferenceField>
      <PreferenceField label={sound} kind="switch">
        <Switch aria-label={sound} checked={preferences.sound} disabled={!preferences.enabled || saving} onChange={enabled => commit({ sound: enabled })} />
      </PreferenceField>
      <PreferenceField label={privacy} kind="switch">
        <Switch aria-label={privacy} checked={preferences.hidePreview} disabled={!preferences.enabled || saving} onChange={hidePreview => commit({ hidePreview })} />
      </PreferenceField>
    </AdwaitaPreferencesGroup>
    {error && <Alert tone="error" title={pt ? 'Não foi possível guardar as preferências.' : 'Could not save your preferences.'} />}
    {preferences.enabled && permission === 'default' && <Button onClick={askPermission}>
      {pt ? 'Permitir notificações neste navegador' : 'Allow notifications in this browser'}
    </Button>}
    {permission === 'denied' && <BodyParagraph type="secondary" role="status">{pt
      ? 'O navegador bloqueou as notificações. Podes permiti-las nas definições deste site.'
      : 'Your browser blocked notifications. You can allow them in this site’s settings.'}</BodyParagraph>}
    {permission === 'unsupported' && <BodyParagraph type="secondary">{pt
      ? 'Este navegador não suporta notificações no ambiente de trabalho.'
      : 'This browser does not support desktop notifications.'}</BodyParagraph>}
  </>;
}
