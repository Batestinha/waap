import { PreferencesFooter } from '@m3/ui';
import { createPortal } from 'react-dom';
import { PageStatus, useHeaderSlot } from '../layout/HeaderSlots';
import { usePageCommands } from '../layout/PageCommands';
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

export function PreferenceSession({ children }: { children: ReactNode }) {
  const existing = useContext(PreferenceContext);
  const [registry] = useState(createDraftRegistry);
  const snapshot = useSyncExternalStore(registry.subscribe, registry.snapshot, () => emptyStatus);
  const statusBar = useHeaderSlot('status');
  const actionsSlot = useHeaderSlot('actions');
  usePageCommands(!existing ? { edit: [
    { key: 'apply-settings', label: 'Apply changes', disabled: snapshot.busy || !snapshot.dirty, onClick: () => registry.execute('apply') },
    { key: 'reset-settings', label: 'Reset changes', disabled: snapshot.busy || !snapshot.dirty, onClick: () => registry.execute('reset') },
    { key: 'restore-defaults', label: 'Restore defaults', disabled: snapshot.busy || !snapshot.canDefault, onClick: () => registry.execute('defaults') },
  ] } : {});
  if (existing) return children;
  const toolbar = Boolean(statusBar && actionsSlot);
  const controls = <PreferencesFooter busy={snapshot.busy} dirty={snapshot.dirty} canDefault={snapshot.canDefault}
    toolbar={toolbar}
    onApply={() => registry.execute('apply')} onReset={() => registry.execute('reset')} onDefaults={() => registry.execute('defaults')} />;
  return <PreferenceContext.Provider value={registry}>
    {children}
    {toolbar && actionsSlot ? createPortal(controls, actionsSlot) : controls}
    {toolbar && <PageStatus>{snapshot.busy ? 'Saving…' : snapshot.dirty ? 'Changes pending' : 'Saved'}</PageStatus>}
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
