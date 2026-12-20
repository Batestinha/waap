import { useContext, type ReactElement, type ReactNode } from 'react';
import { Popover as BasePopover } from '@base-ui/react/popover';
import { PortalTargetContext, usePopupZ } from '#ui';

export function ComposerPickerPopover({ open, onOpenChange, onEscape, trigger, children }: {
  open: boolean; onOpenChange(open: boolean): void; onEscape(): void; trigger: ReactElement; children: ReactNode;
}) {
  const { container } = useContext(PortalTargetContext);
  const zIndex = usePopupZ(50);
  return <BasePopover.Root open={open} onOpenChange={(next, event) => {
    if (event.reason === 'escape-key') onEscape();
    else onOpenChange(next);
  }}>
    <BasePopover.Trigger render={trigger} />
    <BasePopover.Portal container={container?.()}>
      <BasePopover.Positioner side="top" align="start" sideOffset={8} style={{ zIndex }}>
        {/* The picker restores the editor on keyboard close. Outside presses keep their own focus. */}
        <BasePopover.Popup finalFocus={false} data-ui="popover"
          className="ui-popup max-w-[min(420px,calc(100vw-16px))] rounded-md text-body outline-none composer-picker-popup">
          {children}
        </BasePopover.Popup>
      </BasePopover.Positioner>
    </BasePopover.Portal>
  </BasePopover.Root>;
}
