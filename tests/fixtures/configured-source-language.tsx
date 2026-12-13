import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ConfigProvider } from '@m3/ui';
import { ConfiguredTextContext, ConfiguredTextPreview } from '../../src/platform/operatorConsole/client/src/components/ConfiguredTextContext';
import { mergeTranslatedTextField } from '../../src/platform/operatorConsole/client/src/app/pluginConfigAutosave';
import type { ControlValueResponse } from '../../src/platform/operatorConsole/client/src/types';

const original = 'Abonne-toi au calendrier {url}';
const initial = { profiles: [{ id: 'trip', hint: { defaultLocale: 'en', $text: { en: original, fr: 'Texte reformulé {url}' } } }] };
const fixture = { requests: [] as any[], fail: false, config: initial };
(window as any).fixture = fixture;
const control = { descriptor: { id: 'example.profiles', configurable: true, storage: { kind: 'plugin-scope-config', path: 'profiles' } } } as ControlValueResponse;
const drafts = new Map();
function Fixture() {
  const [config, setConfig] = useState(initial);
  const [draft, setDraft] = useState(original);
  return <ConfigProvider theme={{ token: { motion: false } }}><ConfiguredTextContext.Provider value={{ config, drafts, controls: [control], communityLocale: 'fr', target: '', save: async (_config, _message, options) => {
    const edit = options!.fieldEdit!;
    fixture.requests.push(edit);
    await new Promise(resolve => setTimeout(resolve, 30));
    if (fixture.fail) throw new Error('Translation unavailable. Nothing was saved.');
    const response = structuredClone(config.profiles);
    response[0]!.hint = { defaultLocale: edit.sourceLocale!, $text: { en: 'Subscribe to the calendar {url}', fr: original } };
    const next = mergeTranslatedTextField(config, 'profiles', edit.fieldPath, response) as typeof initial;
    fixture.config = next; setConfig(next);
  } }}>
    <textarea aria-label="Hint template" value={draft} onChange={event => setDraft(event.target.value)} />
    <ConfiguredTextPreview path={['profiles', 0, 'hint']} sourceText={draft} />
    <output>{config.profiles[0]!.hint.defaultLocale}</output>
  </ConfiguredTextContext.Provider></ConfigProvider>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
