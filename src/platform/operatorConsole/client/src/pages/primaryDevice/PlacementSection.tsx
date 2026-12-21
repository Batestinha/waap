import {
  useFormController, Field, useFeedback, Alert, Button, Form, DialogPanel, Checkbox, Slider, Space, BodyText,
  RadioGroup,
} from "#ui";

import type { ReactElement } from 'react';
import { useState } from 'react';

import { Layers } from "../../components/ActionSymbols";
import { Pencil } from "#ui/icons";
import { api, errorMessage } from '../../api/client';
import { EntityRow, FactList, RowIcon, Section, SettingRow, formatWhen } from '../../components/modern';
import {
  APP_SHARING_NAMES, appName, businessShareText, identitiesText, PRIMARY_DEVICE_API,
  type AccountPlacementView, type AppSharing, type PlacementView, type PrimaryDeviceApp, type SeparateIdentities
} from './primaryDeviceModel';
import { useAccountContext } from '../../app/AccountContext';
import { ForecastMessage, PlacementForecast, poolForecast, type PolicyDraft } from './PlacementForecast';

const IDENTITY_HELP: Record<SeparateIdentities, string> = {
  never: 'New managed primaries use the device’s default route. An external primary can declare the host address. App sharing follows the setting below.',
  'until-full': 'Give a new managed primary its own app and identity while an empty app and a free exit are available. At capacity, use the device’s default route in a dedicated app, then share an app if allowed. An external primary can declare the host address or a free exit.',
  always: 'Require a dedicated app and identity for a new managed primary. With VPN exits enabled, the connection waits for a free exit. An external primary must declare a dedicated exit.'
};
export function PlacementSection(props: { placement: PlacementView; reload: () => void }) {
  const { placement } = props;
  const { toast } = useFeedback();
  const context = useAccountContext();
  const [draft, setDraft] = useState<PolicyDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const saved = { businessShare: placement.businessShare, appSharing: placement.appSharing,
    separateIdentities: placement.identities.separateIdentities, revision: placement.revision };
  const values = draft ?? saved;
  const { businessShare, separateIdentities: identities, appSharing } = values;
  const changed = businessShare !== saved.businessShare || identities !== saved.separateIdentities || appSharing !== saved.appSharing;
  const stale = values.revision !== saved.revision;
  const save = async () => {
    setSaving(true);
    try {
      await api(PRIMARY_DEVICE_API + '/placement', { method: 'PUT', bodyJson: values });
      toast.success('Placement saved. Existing accounts stay where they are.');
      setDraft(null);
      props.reload();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally { setSaving(false); }
  };
  return <>
    <Section boxed title="Placement Rules" description="Changes apply to new registrations and moves. Existing accounts stay where they are.">
      <SettingRow stacked label={businessShareText(businessShare)}
        help={`Currently ${placement.mix.whatsapp} in WhatsApp and ${placement.mix.business} in Business. Between 0% and 100%, either app can be used.`}>
        <Slider min={0} max={100} step={5} value={businessShare} disabled={saving}
          onChange={value => setDraft({ ...values, businessShare: value })} valueText={businessShareText}
          aria-label="Share of accounts in WhatsApp Business" />
      </SettingRow>
      <SettingRow stacked label="Separate identities" help={IDENTITY_HELP[identities]}>
        <RadioGroup className="stacked-choices" aria-label="Separate identities" value={identities} disabled={saving}
          onChange={e => setDraft({ ...values, separateIdentities: e.target.value as SeparateIdentities })}
          options={[{ value: 'never', label: 'Use the device default' }, { value: 'until-full', label: 'Prefer separate identities' },
            { value: 'always', label: 'Require separate identities' }]} />
      </SettingRow>
      <SettingRow stacked label="App sharing" help={identities === 'never'
        ? 'Accounts in the same app share its identity, updates and logouts. An account can always refuse sharing.'
        : 'Separate identities determine whether apps can be shared. The previous sharing rule returns when you use the device default.'}>
        {identities !== 'never' ? <BodyText>{identities === 'always' ? 'Never share' : 'Share only when no empty app remains'}</BodyText> :
          <RadioGroup className="stacked-choices" aria-label="App sharing" value={appSharing} disabled={saving}
            onChange={e => setDraft({ ...values, appSharing: e.target.value as AppSharing })}
            options={[{ value: 'never', label: 'Never share' }, { value: 'when-full', label: 'Use empty apps first' },
              { value: 'always', label: 'Allow sharing immediately' }]} />}
      </SettingRow>
      <div className="pool-preview">
      {stale ? <Alert tone="warning" title="The saved rules changed. Discard this draft to review the latest rules." /> :
        changed ? <PlacementForecast policy={values} /> : <ForecastMessage forecast={poolForecast(placement)} />}
      {(changed || stale) && <Space wrap>
        <Button disabled={saving} onClick={() => setDraft(null)}>Discard</Button>
        <Button variant="primary" busy={saving} disabled={stale || saving} onClick={() => void save()}>Apply Rules</Button>
      </Space>}
      </div>
    </Section>
    {placement.accounts.length > 0 && <Section title="Account Exceptions" flush><div className="m-list">
      {placement.accounts.map(account => {
        const group = context.accounts.find(item => item.whatsAppAccountId === account.whatsAppAccountId);
        return <EntityRow key={account.whatsAppAccountId} leading={<RowIcon><Layers size={16} /></RowIcon>}
          title={account.displayName} subtitle={accountPlacementText(account)}
          onClick={group ? () => context.selectAccount(group, true, { tab: 'primary' }) : undefined} />;
      })}
    </div></Section>}
    <Section title="Current Policy" flush><FactList facts={[
      { label: 'Identity service', value: identitiesText(placement.identities) },
      { label: 'Last changed', value: placement.updatedAt ? formatWhen(placement.updatedAt) : 'Using defaults' },
      { label: 'Policy revision', value: String(placement.revision), technical: true }
    ]} /></Section>
  </>;
}

export function accountPlacementText(placement: { app?: PrimaryDeviceApp | undefined; otherApp?: boolean | undefined; appSharing?: AppSharing | undefined }): string {
  return [
    placement.app ? appName(placement.app) : 'The policy\'s share',
    placement.otherApp ? 'or the other app when it is full' : null,
    placement.appSharing ? APP_SHARING_NAMES[placement.appSharing] : null,
  ].filter(Boolean).join(' · ');
}

interface AccountForm {
  app: PrimaryDeviceApp | 'policy';
  otherApp: boolean;
  appSharing: AppSharing | 'policy';
}

/** One account's own placement on its Primary device panel: its app, the other app when full and app sharing. */
export function AccountPlacementBlock(props: { sessionId: string; placement: AccountPlacementView; reload: () => void }): ReactElement {
  const { placement } = props;
  const [editing, setEditing] = useState(false);
  return <div className="primary-device-account-placement">
    <div className="primary-device-account-placement-head">
      <BodyText strong>Placement</BodyText>
      <Button size="small" icon={<Pencil size={14} />} onClick={() => setEditing(true)}>Edit</Button>
    </div>
    <FactList facts={[
      { label: 'App for its registrations', value: placement.effectiveApp
        ? `${appName(placement.effectiveApp)}${placement.app ? '' : ' (the policy\'s)'}`
        : `By the policy's share: ${businessShareText(placement.businessShare)}` },
      { label: 'When that app is full', value: placement.otherApp ? 'It goes to the other app' : 'It waits for a free place' },
      { label: 'App sharing', value: `${APP_SHARING_NAMES[placement.effectiveSharing]}${placement.separateIdentities !== 'never'
        ? ' (separate identities decide)' : placement.appSharing ? '' : ' (the policy\'s)'}` }
    ]} />
    {editing ? <AccountPlacementModal {...props} onClose={(saved) => { setEditing(false); if (saved) props.reload(); }} /> : null}
  </div>;
}

function AccountPlacementModal(props: { sessionId: string; placement: AccountPlacementView; onClose: (saved: boolean) => void }): ReactElement {
  const { toast } = useFeedback();
  const form = useFormController<AccountForm>();
  const [saving, setSaving] = useState(false);
  const save = async (values: AccountForm) => {
    setSaving(true);
    try {
      await api(`${PRIMARY_DEVICE_API}/accounts/${encodeURIComponent(props.sessionId)}/placement`, {
        method: 'PUT',
        bodyJson: {
          app: values.app === 'policy' ? null : values.app,
          otherApp: values.otherApp,
          appSharing: values.appSharing === 'policy' ? null : values.appSharing,
          revision: props.placement.revision
        }
      });
      toast.success('Placement saved.');
      props.onClose(true);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };
  return <DialogPanel open title="This account's placement" onDismiss={() => props.onClose(false)} unmountOnClose
    actions={[
      <Button key="cancel" onClick={() => props.onClose(false)}>Cancel</Button>,
      <Button key="save" variant="primary" busy={saving} onClick={() => form.submit()}>Save</Button>
    ]}>
    <Form<AccountForm> controller={form} layout="vertical" onValidSubmit={(values) => void save(values)}
      defaultValues={{ app: props.placement.app ?? 'policy', otherApp: Boolean(props.placement.otherApp), appSharing: props.placement.appSharing ?? 'policy' }}>
      <Field name="app" label="App for its registrations"
        description="Used when the primary device registers this account again. To change the app it is in now, use Move.">
        <RadioGroup className="stacked-choices" options={[
          { value: 'policy', label: `The policy's share (${businessShareText(props.placement.businessShare)})` },
          { value: 'business', label: 'WhatsApp Business' },
          { value: 'whatsapp', label: 'WhatsApp' }
        ]} />
      </Field>
      <Field name="otherApp" label="When that app is full, use the other app" bindChecked>
        <Checkbox />
      </Field>
      <Field name="appSharing" label="App sharing"
        description={`Accounts in one app share its identity on the device (its device model and network). Never share keeps this account in an app of its own and every other account out of it. It applies where the account goes next; to change the app it is in now, use Move.${props.placement.separateIdentities === 'always'
          ? ' With Always use separate identities no account shares an app, whatever is chosen here.'
          : props.placement.separateIdentities === 'until-full' ? ' With separate identities until the pools run out, an account shares only when out of room, or never.' : ''}`}>
        <RadioGroup className="stacked-choices" options={[
          { value: 'policy', label: `The policy's (${APP_SHARING_NAMES[props.placement.policySharing]})` },
          { value: 'never', label: 'Never shares its app' },
          { value: 'when-full', label: 'Shares only when out of room' },
          { value: 'always', label: 'Shares its app' }
        ]} />
      </Field>
    </Form>
  </DialogPanel>;
}
