import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { queueControlMutation } from '../api/controlMutations';
import { asRecord, stringValue } from '../components/value';
import type { ControlValueResponse } from '../types';
import { announceTextSaved, TextTranslationNotice } from '../components/TextTranslationNotice';
import { ConfiguredMessagesBuilder } from './ConfiguredMessagesBuilder';
import type { OperatorControlBuilderProps } from './operatorControlBuilderRegistry';

/** Adapt host catalog storage to the same source/translation editor used by Events. */
export function MessageCatalogBuilder(props: OperatorControlBuilderProps) {
  const [control, setControl] = useState(props.control);
  useEffect(() => setControl(props.control), [props.control]);
  const automatic = control.descriptor.storage.kind === 'message-catalog' && control.descriptor.storage.namespace === 'core';
  const runtimeBindingId = stringValue(props.context.runtimeBindingId);
  const profileId = stringValue(props.context.profileId);
  const reload = () => {
    const query = new URLSearchParams({ runtimeBindingId, ...(profileId ? { profileId } : {}) });
    void api<ControlValueResponse>(`/api/v1/operator-console/controls/${encodeURIComponent(control.descriptor.id)}?${query.toString()}`).then(setControl).catch(() => undefined);
  };
  return <>
    {automatic ? <TextTranslationNotice controlId={control.descriptor.id} runtimeBindingId={runtimeBindingId} profileId={profileId || undefined} onTranslated={reload} /> : null}
    <ConfiguredMessagesBuilder {...props} control={control} controls={[control]}
    config={{ messages: asRecord(control.effectiveValue) }} communityLocale={stringValue(props.context.communityLocale, 'en')}
    onConfigSaved={async (_next, _message, options) => {
      if (!options?.fieldEdit) throw new Error('Select a source message to edit.');
      const edit = options.fieldEdit;
      await queueControlMutation(runtimeBindingId, async () => {
        const saved = await api<ControlValueResponse>(`/api/v1/operator-console/controls/${encodeURIComponent(control.descriptor.id)}`, {
          method: 'PATCH', bodyJson: { ...edit, runtimeBindingId, ...(profileId ? { profileId } : {}) }
        });
        setControl(saved);
      });
      if (automatic) announceTextSaved();
    }} />
  </>;
}
