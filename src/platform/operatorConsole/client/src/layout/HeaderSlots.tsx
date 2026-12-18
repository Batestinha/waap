import type { ReactElement, ReactNode } from 'react';
import { createContext, useContext } from 'react';
import { createPortal } from 'react-dom';

/** Shell destinations for page controls. Actions follow the header action layout. */
export interface HeaderSlotElements {
  selection: HTMLElement | null;
  switcher: HTMLElement | null;
  actions: HTMLElement | null;
  menuActions: HTMLElement | null;
  tools: HTMLElement | null;
  chrome: HTMLElement | null;
  searchAction: HTMLElement | null;
  filters: HTMLElement | null;
  search: HTMLElement | null;
  banner: HTMLElement | null;
}
export const HeaderSlotContext = createContext<HeaderSlotElements & { openOptions?: (() => void) | undefined; dismissMenu?: (() => void) | undefined }>({
  selection: null, switcher: null, actions: null, menuActions: null, tools: null, chrome: null, searchAction: null, filters: null,
  search: null, banner: null,
});

export function useHeaderSlot(name: keyof HeaderSlotElements): HTMLElement | null {
  return useContext(HeaderSlotContext)[name];
}

export function useDismissHeaderMenu(): (() => void) | undefined {
  return useContext(HeaderSlotContext).dismissMenu;
}

/** Renders its children into the named header place; renders nothing when the layout has no header (tests, member). */
export function HeaderSlot(props: { name: keyof HeaderSlotElements; children: ReactNode }): ReactElement | null {
  const element = useHeaderSlot(props.name);
  return element ? createPortal(props.children, element) : null;
}

export function PageStatus({ children, className }: { children: ReactNode; className?: string }) {
  return <footer className={className} role="status">{children}</footer>;
}
