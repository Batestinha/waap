import type { ReactElement } from 'react';
import { useSkin } from '@m3/ui';
import { SKIN_ICONS, type SkinIconName } from './skinIconShapes';

/** An icon from the active skin's own set: Material Symbols under Material, Breeze symbolic icons under Breeze. */
export function SkinIcon(props: { name: SkinIconName; size?: number }): ReactElement {
  const { skin } = useSkin();
  const shape = SKIN_ICONS[props.name][skin === 'breeze' ? 'breeze' : 'm3'];
  const size = props.size ?? (skin === 'breeze' ? 16 : 24);
  return <svg width={size} height={size} viewBox={shape.viewBox} fill="currentColor" aria-hidden="true" focusable="false" className="skin-icon">
    <path d={shape.d} {...(shape.transform ? { transform: shape.transform } : {})} />
  </svg>;
}

export function isSkinIconName(name: string | undefined): name is SkinIconName {
  return Boolean(name && name in SKIN_ICONS);
}
