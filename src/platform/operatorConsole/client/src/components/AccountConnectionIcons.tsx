import type { SVGProps } from 'react';
import { WhatsAppIcon } from './WabpMark';

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

/** Google Material Symbols Outlined, Apache-2.0. Adapted to React/currentColor.
 * Sources: https://fonts.gstatic.com/s/i/short-term/release/materialsymbolsoutlined/{qr_code,sync_alt}/default/24px.svg
 * License: /licenses/material-symbols.txt
 */
export function AccountQrIcon({ size = 20, ...props }: IconProps) {
  return <svg width={size} height={size} viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true" {...props}><path d="M120-520v-320h320v320H120Zm80-80h160v-160H200v160Zm-80 480v-320h320v320H120Zm80-80h160v-160H200v160Zm320-320v-320h320v320H520Zm80-80h160v-160H600v160Zm160 480v-80h80v80h-80ZM520-360v-80h80v80h-80Zm80 80v-80h80v80h-80Zm-80 80v-80h80v80h-80Zm80 80v-80h80v80h-80Zm80-80v-80h80v80h-80Zm0-160v-80h80v80h-80Zm80 80v-80h80v80h-80Z" /></svg>;
}

export function TransportProvidersIcon({ size = 20, ...props }: IconProps) {
  return <svg width={size} height={size} viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true" {...props}><path d="M280-120 80-320l200-200 57 56-104 104h607v80H233l104 104-57 56Zm400-320-57-56 104-104H120v-80h607L623-784l57-56 200 200-200 200Z" /></svg>;
}

/** Decorative QR mark with the WhatsApp symbol; contains no pairing data. */
export function WhatsAppQrIcon({ size = 22, ...props }: IconProps) {
  return <svg width={size} height={size} viewBox="0 0 32 32" fill="currentColor" aria-hidden="true" {...props}>
    <path fillRule="evenodd" d="M1 1h9v9H1V1Zm2 2v5h5V3H3Zm19-2h9v9h-9V1Zm2 2v5h5V3h-5ZM1 22h9v9H1v-9Zm2 2v5h5v-5H3Z" />
    <path d="M4 4h3v3H4zm21 0h3v3h-3zM4 25h3v3H4zM13 1h3v3h-3zm5 3h2v5h-2zM1 13h3v4H1zm4 6h3v2H5zm20-6h6v3h-6zm3 5h3v4h-3zM13 25h3v6h-3zm5 3h3v3h-3zm4-6h3v3h-3zm3 3h6v3h-6zm3 3h3v3h-3z" />
    <WhatsAppIcon x={9} y={9} size={15} />
  </svg>;
}
