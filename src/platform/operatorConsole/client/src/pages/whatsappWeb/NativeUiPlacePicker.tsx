import type { ReactElement } from 'react';
import { Button, Dropdown, Tooltip } from '@m3/ui';
import { ChevronDown, Globe, Lock, Smartphone, type LucideIcon } from 'lucide-react';
import type { NativeUiChoice, NativeUiPlace, WhatsAppWebStatus } from '../../types';

/** The operator's names for the two places an account's WhatsApp Remote shows. Icons are components: nothing renders on import. */
export const NATIVE_UI_PLACES: Record<NativeUiPlace, { label: string; description: string; Icon: LucideIcon }> = {
  'primary-device': { label: 'Primary', description: 'The primary device\'s own screen', Icon: Smartphone },
  web: { label: 'Linked device', description: 'WhatsApp Web, a linked device', Icon: Globe }
};

export const NATIVE_UI_PLACE_ORDER: NativeUiPlace[] = ['primary-device', 'web'];

export function nativeUiChoice(status: Pick<WhatsAppWebStatus, 'choices'> | null | undefined, place: NativeUiPlace): NativeUiChoice | undefined {
  return place === 'primary-device' ? status?.choices?.primary : status?.choices?.linkedDevice;
}

/** Primary while another operator acts there: watching is allowed, interacting is locked. */
export function interactLocked(choice: NativeUiChoice | undefined): boolean {
  return Boolean(choice?.view && !choice.interact);
}

/**
 * Moves the open window between Primary and Linked device. The menu marks the recommended place, and
 * a lock on Primary while another operator acts there: watching it stays allowed.
 */
export function NativeUiPlacePicker(props: { status: WhatsAppWebStatus | null; busy: boolean; onPick: (place: NativeUiPlace) => void }): ReactElement | null {
  const status = props.status;
  if (!status?.choices) return null;
  const current = status.display;
  const shown = current ? NATIVE_UI_PLACES[current] : null;
  const items = NATIVE_UI_PLACE_ORDER.map(place => {
    const choice = nativeUiChoice(status, place);
    const text = NATIVE_UI_PLACES[place];
    return {
      key: place,
      icon: interactLocked(choice) ? <Lock size={15} /> : <text.Icon size={15} />,
      disabled: place !== current && !choice?.view,
      label: <span className="whatsapp-web-mode-menu-item native-ui-place-menu-item">
        <strong>{text.label}{choice?.recommended ? ' · Recommended' : ''}</strong>
        <small>{choice?.notice ?? text.description}</small>
      </span>
    };
  });
  const better = NATIVE_UI_PLACE_ORDER.find(place => place !== current && nativeUiChoice(status, place)?.recommended);
  const button = <Button className="native-ui-place-button" type="text" size="small" loading={props.busy}
    icon={shown ? <shown.Icon size={15} /> : <Globe size={15} />} aria-label={`WhatsApp Remote place: ${shown?.label ?? 'not open'}`}>
    <span className="whatsapp-web-tool-label">{shown?.label ?? 'Choose a place'}</span><ChevronDown size={12} />
  </Button>;
  return <Dropdown trigger={['click']} menu={{
    selectable: true,
    selectedKeys: current ? [current] : [],
    items,
    onClick: ({ key }) => { if (key !== current) props.onPick(key as NativeUiPlace); }
  }}>
    {better ? <Tooltip title={`${NATIVE_UI_PLACES[better].label} is free and recommended`}>{button}</Tooltip> : button}
  </Dropdown>;
}
