import type { ReactElement, ReactNode } from 'react';
import { createContext, useContext } from 'react';
import { createPortal } from 'react-dom';

/** Shell destinations for page controls. Actions follow the skin's regular action placement. */
export interface HeaderSlotElements {
  actions: HTMLElement | null;
  menuActions: HTMLElement | null;
  tools: HTMLElement | null;
  chrome: HTMLElement | null;
  searchAction: HTMLElement | null;
  detailHeading: HTMLElement | null;
  detailActions: HTMLElement | null;
  filters: HTMLElement | null;
  search: HTMLElement | null;
  status: HTMLElement | null;
  railAction: HTMLElement | null;
  banner: HTMLElement | null;
}
export const HeaderSlotContext = createContext<HeaderSlotElements & { dismissMenu?: (() => void) | undefined }>({
  actions: null, menuActions: null, tools: null, chrome: null, searchAction: null, detailHeading: null, detailActions: null, filters: null,
  search: null, status: null, railAction: null, banner: null,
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
  const target = useHeaderSlot('status');
  return target ? createPortal(<span role="status">{children}</span>, target) : <footer className={className} role="status">{children}</footer>;
}
