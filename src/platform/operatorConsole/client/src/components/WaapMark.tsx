import type { SVGProps } from 'react';

/** The waap robot mark uses the surrounding page's icon color. */
export function WaapMark({ size = 28, ...props }: SVGProps<SVGSVGElement> & { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true" {...props}>
    <path d="M16 2.5a12.5 12.5 0 0 1 0 25 12.4 12.4 0 0 1-6.1-1.6L3.5 29l1.8-6.5A12.5 12.5 0 0 1 16 2.5Z" stroke="currentColor" strokeWidth="2.5" strokeLinejoin="round"/>
    <g transform="translate(3.2 1.1) scale(.8)">
      <path d="M16 7.5v4" stroke="currentColor" strokeWidth="2"/>
      <circle cx="16" cy="7" r="1.7" fill="currentColor"/>
      <path fill="currentColor" fillRule="evenodd" d="M12.5 11h7a4.5 4.5 0 0 1 4.5 4.5v.3h.7a1.3 1.3 0 0 1 1.3 1.3v1.8a1.3 1.3 0 0 1-1.3 1.3H24v.3a4.5 4.5 0 0 1-4.5 4.5h-7A4.5 4.5 0 0 1 8 20.5v-.3h-.7A1.3 1.3 0 0 1 6 18.9v-1.8a1.3 1.3 0 0 1 1.3-1.3H8v-.3a4.5 4.5 0 0 1 4.5-4.5Zm0 4a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6Zm7 0a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6Z"/>
    </g>
  </svg>;
}

/** Matches the WhatsApp symbol used by the Hub before the waap mark. */
export function WhatsAppIcon({ size = 24, ...props }: SVGProps<SVGSVGElement> & { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>
    <path d="M21 11.5a9 9 0 0 1-13.4 7.9L3 21l1.5-4.8A9 9 0 1 1 21 11.5Z"/>
    <path d="m8.1 7.3 1.3 2.3-.9 1.2a8 8 0 0 0 3.8 3.5l1.1-1 2.3 1.2c.2.1.3.4.2.6-.3 1.1-1.2 1.8-2.3 1.6-4.5-.8-7.7-4.1-8-7.5-.1-1 .6-1.9 1.7-2.1.3-.1.6 0 .8.2Z"/>
  </svg>;
}
