import type { ReactElement, ReactNode } from 'react';
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';

interface DraftActivityState {
  focused: boolean;
  dirty: boolean;
  saving: boolean;
}

interface OperatorEditActivityContextValue {
  active: boolean;
  isActive: () => boolean;
  updateDraftActivity: (id: string, state: DraftActivityState) => void;
}

const inactiveContext: OperatorEditActivityContextValue = {
  active: false,
  isActive: () => editableElementHasFocus(),
  updateDraftActivity: () => undefined
};

const OperatorEditActivityContext = createContext<OperatorEditActivityContextValue>(inactiveContext);

export function OperatorEditActivityProvider(props: { children: ReactNode }): ReactElement {
  const activitiesRef = useRef(new Map<string, DraftActivityState>());
  const [active, setActive] = useState(false);

  const updateDraftActivity = useCallback((id: string, state: DraftActivityState) => {
    const wasActive = hasActiveDraftActivity(activitiesRef.current);
    if (state.focused || state.dirty || state.saving) {
      activitiesRef.current.set(id, state);
    } else {
      activitiesRef.current.delete(id);
    }
    const isActive = hasActiveDraftActivity(activitiesRef.current);
    if (isActive !== wasActive) {
      setActive(isActive);
    }
  }, []);

  const isActive = useCallback(() => hasActiveDraftActivity(activitiesRef.current) || editableElementHasFocus(), []);

  const value = useMemo<OperatorEditActivityContextValue>(() => ({
    active,
    isActive,
    updateDraftActivity
  }), [active, isActive, updateDraftActivity]);

  return (
    <OperatorEditActivityContext.Provider value={value}>
      {props.children}
    </OperatorEditActivityContext.Provider>
  );
}

export function useOperatorEditActivity(): OperatorEditActivityContextValue {
  return useContext(OperatorEditActivityContext);
}

export function useOperatorDraftActivity(input: {
  focused?: boolean | undefined;
  dirty?: boolean | undefined;
  saving?: boolean | undefined;
}): void {
  const id = useId();
  const { updateDraftActivity } = useOperatorEditActivity();
  const focused = input.focused === true;
  const dirty = input.dirty === true;
  const saving = input.saving === true;

  useEffect(() => {
    updateDraftActivity(id, { focused, dirty, saving });
    return () => updateDraftActivity(id, { focused: false, dirty: false, saving: false });
  }, [dirty, focused, id, saving, updateDraftActivity]);
}

function hasActiveDraftActivity(activities: Map<string, DraftActivityState>): boolean {
  for (const activity of activities.values()) {
    if (activity.focused || activity.dirty || activity.saving) {
      return true;
    }
  }
  return false;
}

function editableElementHasFocus(): boolean {
  if (typeof document === 'undefined') {
    return false;
  }
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) {
    return false;
  }
  if (active.isContentEditable) {
    return true;
  }
  const tagName = active.tagName.toLowerCase();
  return tagName === 'input' || tagName === 'textarea' || tagName === 'select' || Boolean(active.closest('[data-operator-editor]'));
}
