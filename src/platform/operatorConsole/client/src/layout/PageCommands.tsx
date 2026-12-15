import { createContext, isValidElement, useContext, useId, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import type { MenuItem, PageCommandMenu } from '@m3/ui';

export type PageCommandGroups = Partial<Record<PageCommandMenu, readonly MenuItem[]>>;

export function createPageCommands() {
  const sources = new Map<string, () => PageCommandGroups>();
  const listeners = new Set<() => void>();
  let version = 0;
  const changed = () => {
    version += 1;
    listeners.forEach(listener => listener());
  };
  return {
    add(id: string, read: () => PageCommandGroups) {
      sources.set(id, read);
      changed();
      return () => { sources.delete(id); changed(); };
    },
    changed,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => version,
    items(group: PageCommandMenu) {
      const bind = (read: () => readonly MenuItem[], prefix: string): MenuItem[] => read().map(item => {
        const getItem = () => read().find(candidate => candidate.key === item.key);
        const key = `${prefix}:${item.key}`;
        return { ...item, key, children: item.children ? bind(() => getItem()?.children ?? [], key) : undefined,
          onClick: () => {
            const current = getItem();
            if (current && !current.disabled) current.onClick?.({ key: String(item.key) });
          } };
      });
      return Array.from(sources.keys()).flatMap(id => bind(() => sources.get(id)?.()[group] ?? [], id));
    },
  };
}

export const PageCommandContext = createContext<ReturnType<typeof createPageCommands> | null>(null);

function labelText(label: ReactNode): string {
  if (typeof label === 'string' || typeof label === 'number') return String(label);
  if (Array.isArray(label)) return label.map(labelText).join(' ');
  return isValidElement<{ children?: ReactNode }>(label) ? labelText(label.props.children) : '';
}

function menuState(items: readonly MenuItem[]) {
  return items.map(({ key, label, icon, disabled, danger, children }): unknown => [
    key, labelText(label), Boolean(icon), disabled, danger, children && menuState(children),
  ]);
}

/** Register metadata for the active page. Menu actions always call the current callbacks. */
export function usePageCommands(groups: PageCommandGroups) {
  const registry = useContext(PageCommandContext);
  const id = useId();
  const current = useRef(groups);
  const signature = JSON.stringify(Object.entries(groups).map(([group, items]) => [group, menuState(items)]));
  useLayoutEffect(() => { current.current = groups; });
  useLayoutEffect(() => registry?.add(id, () => current.current), [registry, id]);
  useLayoutEffect(() => { registry?.changed(); }, [registry, signature]);
}

export function useWindowCommands() {
  const registry = useContext(PageCommandContext);
  useSyncExternalStore(registry?.subscribe ?? noSubscription, registry?.snapshot ?? zero, zero);
  return registry;
}

const noSubscription = () => () => {};
const zero = () => 0;
