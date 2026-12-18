import { useState } from 'react';
import { stringValue, type JsonRecord } from '../../components/value';

// Original two-tone artwork for common subjects. Only the publisher can supply a brand mark.
// Match the display name first, then the catalog category. Unknown subjects retain their initials.
const illustrations: [RegExp, string, string][] = [
  [/\b(language|translate|translations?)\b/i, 'M5 4h22v24H5z', 'M4 8h13M10 4v4M14 8Q12 17 4 20m3-8q2 4 7 6M15 27l6-15 6 15M17 22h8'],
  [/\b(database|\w+db)\b/i, 'M5 8h22v16a11 4 0 1 1-22 0z', 'M5 8a11 4 0 1 1 22 0 11 4 0 1 1-22 0M5 8v16a11 4 0 1 0 22 0V8M5 16a11 4 0 1 0 22 0'],
  [/\bunits?\b/i, 'M2 10l14-7 14 7-14 7z', 'M2 10l14-7 14 7-14 7zM3 16l13 7 13-7M3 22l13 7 13-7'],
  [/\balbums?\b/i, 'M4 9h24v19H4z', 'M4 9h24v19H4zM7 5h18M10 2h12M5 25l7-7 5 5 4-4 6 6M21 14h.1'],
  [/\b(calendar|agenda|schedule)\b/i, 'M4 10h24v17H4z', 'M4 7h24v20H4zM10 4v6m12-6v6M4 13h24M10 19h2m4 0h2m4 0h1m-13 4h2m4 0h2'],
  [/\b(photo|photos|albums?|gallery|media|images)\b/i, 'M3 25l9-10 5 5 4-4 8 9z', 'M3 6h26v20H3zM4 24l8-9 5 5 4-4 7 8M23 11a2 2 0 1 1-4 0 2 2 0 1 1 4 0'],
  [/\b(weather|forecast)\b/i, 'M24 13a6 6 0 1 1-12 0 6 6 0 1 1 12 0', 'M18 3V1m8 5 2-2m0 9h2M10 6 8 4M14 9a6 6 0 0 1 10 5M8 27a5 5 0 1 1 0-10 7 7 0 0 1 13 1 4.5 4.5 0 1 1 2 9z'],
  [/\b(map|location|geocod\w*|places)\b/i, 'M16 28C-13-4 45-4 16 28z', 'M16 28C-13-4 45-4 16 28zM20 13a4 4 0 1 1-8 0 4 4 0 1 1 8 0'],
  [/\b(polls?|voting|survey|statistics)\b/i, 'M5 18h5v9H5zM14 6h5v21h-5zM23 12h5v15h-5z', 'M5 18h5v9H5zM14 6h5v21h-5zM23 12h5v15h-5z'],
  [/\b(voice|audio|sound)\b/i, 'M11 7a5 5 0 0 1 10 0v9a5 5 0 0 1-10 0z', 'M11 8a5 5 0 0 1 10 0v7a5 5 0 0 1-10 0zM6 14a10 10 0 0 0 20 0M16 24v5m-5 0h10'],
  [/\b(stickers?|emoji)\b/i, 'M28 17A12 12 0 1 0 17 28z', 'M28 17A12 12 0 1 0 17 28zM17 28v-6a5 5 0 0 1 5-5h6M11 12v1m8-1v1m-9 4q2 3 5 3'],
  [/\b(tags?|labels?)\b/i, 'M4 4h12l13 13-12 12L4 16z', 'M4 4h12l13 13-12 12L4 16zM12 10a2 2 0 1 1-4 0 2 2 0 1 1 4 0'],
  [/\b(contacts?|address book|directory)\b/i, 'M6 4h20v24H6z', 'M6 4h20v24H6zM4 10h4m-4 6h4m-4 6h4M20 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0M12 22c0-6 10-6 10 0'],
  [/\b(admin\w*|security|moderation|permissions)\b/i, 'M16 3 5 7v7q0 10 11 15 11-5 11-15V7z', 'M16 3 5 7v7q0 10 11 15 11-5 11-15V7zM11 15l4 4 7-8'],
  [/\b(groups?|community|communities|teams?|members?)\b/i, 'M3 26c0-10 16-10 16 0M19 18c6-2 10 2 10 6', 'M16 10a5 5 0 1 1-10 0 5 5 0 1 1 10 0M3 26c0-11 16-11 16 0zM21 6c6 0 6 8 0 8m-1 4c5-1 9 2 9 6h-5'],
  [/\b(courier|send|forwarding|delivery)\b/i, 'M3 14 29 4 19 29l-5-10z', 'M3 14 29 4 19 29l-5-10zM14 19 29 4'],
  [/\b(archive|storage|backup)\b/i, 'M6 11h20v16H6z', 'M4 5h24v6H4zM6 11v16h20V11M13 16h6'],
  [/\b(news|notes?|digest|feeds?)\b/i, 'M4 5h20v22H4z', 'M4 5h20v19a3 3 0 0 0 6 0V10M4 5v19q0 3 3 3h20M9 10h10M9 15h4v6H9zM17 15h2m-2 5h2'],
  [/\b(events?|tickets?)\b/i, 'M3 7h26v18H3z', 'M3 7h26v6a3 3 0 0 0 0 6v6H3v-6a3 3 0 0 0 0-6zM20 8v3m0 4v2m0 4v3M8 16l3 3 5-6'],
  [/\b(integrations?|connector|connections?)\b/i, 'M8 10h16v6a8 8 0 0 1-16 0z', 'M8 10h16v6a8 8 0 0 1-16 0zM12 10V4m8 6V4m-4 20v5'],
  [/\b(onboarding|welcome|start)\b/i, 'M6 4h20L16 17 6 4', 'M6 29V4h20l-5 7 5 7H6'],
  [/\b(assistant|automation|ai)\b/i, 'M13 5q0 12 11 12-11 0-11 12Q13 17 2 17 13 17 13 5', 'M13 5q0 12 11 12-11 0-11 12Q13 17 2 17 13 17 13 5zM24 3v8m-4-4h8m-2 16v5m-3-2h6'],
  [/\b(chat|messages?|communication|bot)\b/i, 'M4 5h24v17H13l-8 6v-6H4z', 'M4 5h24v17H13l-8 6v-6H4zM10 13h1m5 0h1m5 0h1'],
];

export function PluginIcon({ plugin }: { plugin: JsonRecord }) {
  const name = stringValue(plugin.name, stringValue(plugin.pluginId));
  const art = illustrations.find(([pattern]) => pattern.test(name))
    ?? illustrations.find(([pattern]) => pattern.test(stringValue(plugin.category)));
  const mark = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean).slice(0, 2).map(word => [...word][0]).join('').toUpperCase();
  const src = stringValue(plugin.iconUrl);
  const [failed, setFailed] = useState('');
  return <span aria-hidden="true" className="plugin-store-icon">
    {src && failed !== src
      ? <img key={src} src={src} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(src)} />
      : art ? <svg viewBox="0 0 32 32" width="70%" height="70%">
        <path d={art[1]} fill="currentColor" opacity=".18" />
        <path d={art[2]} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
      </svg> : <strong>{mark || '+'}</strong>}
  </span>;
}
