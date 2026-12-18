import { Button, PreferencesFooter } from '#ui';
import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';

interface DraftState {
  dirty: boolean;
  busy: boolean;
  canDefault: boolean;
  apply: () => void;
  reset: () => void;
  defaults: () => void;
}

const emptyStatus = { busy: false, dirty: false, canDefault: false };

function createDraftRegistry() {
  const editors = new Map<string, () => DraftState>();
  const listeners = new Set<() => void>();
  let snapshot = emptyStatus;
  const states = () => [...editors.values()].map(read => read());
  const notify = () => {
    const current = states();
    const next = {
      busy: current.some(state => state.busy),
      dirty: current.some(state => state.dirty),
      canDefault: current.some(state => state.canDefault),
    };
    if (next.busy === snapshot.busy && next.dirty === snapshot.dirty && next.canDefault === snapshot.canDefault) return;
    snapshot = next;
    listeners.forEach(listener => listener());
  };
  return {
    add(id: string, read: () => DraftState) {
      editors.set(id, read);
      notify();
      return () => { editors.delete(id); notify(); };
    },
    notify,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => snapshot,
    execute(command: 'apply' | 'reset' | 'defaults') {
      const current = states();
      if (current.some(state => state.busy)) return;
      for (const state of current) {
        if (command === 'defaults' ? state.canDefault : state.dirty) state[command]();
      }
    },
  };
}

const PreferenceContext = createContext<ReturnType<typeof createDraftRegistry> | null>(null);

export function PreferenceSession({ children, pacing }: { children: ReactNode; pacing?: boolean }) {
  const existing = useContext(PreferenceContext);
  const [registry] = useState(createDraftRegistry);
  const snapshot = useSyncExternalStore(registry.subscribe, registry.snapshot, () => emptyStatus);
  if (existing) return children;
  const controls = pacing && !snapshot.dirty ? <div className="m-section-box">
    <div className="pref-button"><Button variant="text" disabled={snapshot.busy || !snapshot.canDefault}
      onClick={() => registry.execute('defaults')}>Reset to Defaults</Button></div>
  </div> : <PreferencesFooter busy={snapshot.busy} dirty={snapshot.dirty} canDefault={snapshot.canDefault}
    onApply={() => registry.execute('apply')} onReset={() => registry.execute('reset')} onDefaults={() => registry.execute('defaults')} />;
  return <PreferenceContext.Provider value={registry}>
    {children}
    {controls}
  </PreferenceContext.Provider>;
}

export function usePreferenceDraft(id: string, enabled: boolean, draft: DraftState) {
  const registry = useContext(PreferenceContext);
  const current = useRef(draft);
  current.current = draft;
  const { dirty, busy, canDefault } = draft;
  useEffect(() => enabled ? registry?.add(id, () => current.current) : undefined, [registry, enabled, id]);
  useEffect(() => { if (enabled) registry?.notify(); }, [registry, enabled, dirty, busy, canDefault]);
}
