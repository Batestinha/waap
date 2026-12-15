import type { ReactElement, ReactNode } from 'react';
import { createContext, useContext } from 'react';
import { createPortal } from 'react-dom';

/** Shell destinations for page controls. Actions follow the skin's regular action placement. */
export interface HeaderSlotElements {
  actions: HTMLElement | null;
  tools: HTMLElement | null;
  chrome: HTMLElement | null;
  filters: HTMLElement | null;
  search: HTMLElement | null;
  status: HTMLElement | null;
  railAction: HTMLElement | null;
  banner: HTMLElement | null;
}
export const HeaderSlotContext = createContext<HeaderSlotElements>({ actions: null, tools: null, chrome: null, filters: null, search: null, status: null, railAction: null, banner: null });

export function useHeaderSlot(name: keyof HeaderSlotElements): HTMLElement | null {
  return useContext(HeaderSlotContext)[name];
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
