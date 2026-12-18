import type { SVGProps } from 'react';
import { WhatsAppIcon } from './WaapMark';

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

export { QrCode as AccountQrIcon, ArrowLeftRight as TransportProvidersIcon } from './ActionSymbols';

/** Decorative QR mark with the WhatsApp symbol; contains no pairing data. */
export function WhatsAppQrIcon({ size = 22, ...props }: IconProps) {
  return <svg width={size} height={size} viewBox="0 0 32 32" fill="currentColor" aria-hidden="true" {...props}>
    <path fillRule="evenodd" d="M1 1h9v9H1V1Zm2 2v5h5V3H3Zm19-2h9v9h-9V1Zm2 2v5h5V3h-5ZM1 22h9v9H1v-9Zm2 2v5h5v-5H3Z" />
    <path d="M4 4h3v3H4zm21 0h3v3h-3zM4 25h3v3H4zM13 1h3v3h-3zm5 3h2v5h-2zM1 13h3v4H1zm4 6h3v2H5zm20-6h6v3h-6zm3 5h3v4h-3zM13 25h3v6h-3zm5 3h3v3h-3zm4-6h3v3h-3zm3 3h6v3h-6zm3 3h3v3h-3z" />
    <WhatsAppIcon x={9} y={9} size={15} />
  </svg>;
}
