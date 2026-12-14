import type { ReactElement, ReactNode } from 'react';
import { createContext, useContext } from 'react';
import { createPortal } from 'react-dom';

/**
 * Places in the header that pages and providers below the layout can fill (USER 12-14 review): "actions" holds the
 * page's own actions (Breeze shows a view's actions in its tool bar), "tools" holds the Native UI launcher.
 */
export interface HeaderSlotElements { actions: HTMLElement | null; tools: HTMLElement | null }
export const HeaderSlotContext = createContext<HeaderSlotElements>({ actions: null, tools: null });

export function useHeaderSlot(name: keyof HeaderSlotElements): HTMLElement | null {
  return useContext(HeaderSlotContext)[name];
}

/** Renders its children into the named header place; renders nothing when the layout has no header (tests, member). */
export function HeaderSlot(props: { name: keyof HeaderSlotElements; children: ReactNode }): ReactElement | null {
  const element = useHeaderSlot(props.name);
  return element ? createPortal(props.children, element) : null;
}
