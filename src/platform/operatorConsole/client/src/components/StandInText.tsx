import type { ReactElement } from 'react';
import { standInParts } from './standIn';

/** A previewed text with its stand-in values drawn as placeholders (see standIn.ts). */
export function StandInText({ text }: { text: string }): ReactElement {
  const parts = standInParts(text);
  if (!parts.some((part) => part.standIn)) return <>{text}</>;
  return <>{parts.map((part, index) => part.standIn
    ? <span key={index} className="preview-stand-in" title="Stands in for the real value, which the bot fills in when it sends this.">{part.text}</span>
    : <span key={index}>{part.text}</span>)}</>;
}
