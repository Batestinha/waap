/**
 * generic.picture.v1 (12-08): the picture of a group a plugin makes (Onboarding's welcome group, Bot News's updates
 * group, Event Manager's event groups). The setting's value is '' (the plugin's default), a filled Material UI icon
 * name (drawn black on light grey) or `photo:<id>`, a photo uploaded through the plugin's `upload` endpoint. The plugin
 * serves its icon catalog (`icons`), keeps uploads (`upload`) and shows them (`photo`). See
 * docs/operator-console-control-catalog.md.
 */
export interface PictureCatalog {
  icons: Record<string, string>;
  suggested: string[];
  defaultValue: string;
  defaultLabel?: string | undefined;
}

export type PictureValue = { kind: 'default' } | { kind: 'icon'; name: string } | { kind: 'photo'; value: string };

const PHOTO = /^photo:[0-9a-f]{16}$/u;
/** What one request may carry: the console's body limit is 64 KiB. */
export const MAX_IMAGE_BASE64 = 60_000;
export const PICTURE_SIZE = 640;
const BACKGROUND = '#E4E4E4';

export function pictureValue(raw: unknown): PictureValue {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return { kind: 'default' };
  if (PHOTO.test(value)) return { kind: 'photo', value };
  return { kind: 'icon', name: value };
}

export function parsePictureCatalog(raw: unknown): PictureCatalog {
  const record = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const icons: Record<string, string> = {};
  if (record.icons && typeof record.icons === 'object') {
    for (const [name, svg] of Object.entries(record.icons as Record<string, unknown>)) {
      if (/^[A-Za-z0-9]{1,80}$/u.test(name) && typeof svg === 'string' && svg.length <= 20_000) icons[name] = svg;
    }
  }
  const suggested = Array.isArray(record.suggested)
    ? record.suggested.filter((name): name is string => typeof name === 'string' && Object.hasOwn(icons, name)) : [];
  return {
    icons,
    suggested: [...new Set(suggested)],
    defaultValue: typeof record.defaultValue === 'string' ? record.defaultValue : '',
    ...(typeof record.defaultLabel === 'string' && record.defaultLabel ? { defaultLabel: record.defaultLabel } : {})
  };
}

/** "WavingHand" reads "Waving hand". */
export function iconLabel(name: string): string {
  const words = name.replace(/([a-z0-9])([A-Z])/gu, '$1 $2').replace(/([A-Z])([A-Z][a-z])/gu, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The icons to show for a search: with no query, the suggestions and then the rest alphabetically; with a query, every
 * icon whose name has all the query's words (suggestions first, then names starting with the first word).
 */
export function searchIcons(catalog: PictureCatalog, query: string, limit = 160): { names: string[]; total: number } {
  const words = query.toLowerCase().split(/[^a-z0-9]+/u).filter(Boolean);
  const all = Object.keys(catalog.icons).sort((a, b) => a.localeCompare(b));
  const suggested = catalog.suggested;
  const rest = all.filter(name => !suggested.includes(name));
  if (!words.length) {
    const names = [...suggested, ...rest];
    return { names: names.slice(0, limit), total: names.length };
  }
  const haystack = (name: string) => `${name.toLowerCase()} ${iconLabel(name).toLowerCase()}`;
  const matches = [...suggested, ...rest].filter(name => words.every(word => haystack(name).includes(word)));
  const first = words[0]!;
  const rank = (name: string) => suggested.includes(name) ? 0 : name.toLowerCase().startsWith(first) ? 1 : 2;
  const ordered = matches.map((name, index) => ({ name, index })).sort((a, b) => rank(a.name) - rank(b.name) || a.index - b.index).map(row => row.name);
  return { names: ordered.slice(0, limit), total: ordered.length };
}

/** The icon as the plugin draws it (black on light grey), as an image URL: shown in an <img>, so no markup runs. */
export function iconPreviewUrl(svg: string): string {
  const document = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" fill="${BACKGROUND}"/>`
    + `<g fill="#000">${svg}</g></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(document)}`;
}

/** The centred square of an image, as a source rectangle. */
export function centreSquare(width: number, height: number): { sx: number; sy: number; side: number } {
  const side = Math.min(width, height);
  return { sx: Math.round((width - side) / 2), sy: Math.round((height - side) / 2), side };
}

/** The encodings tried, best first, until one fits MAX_IMAGE_BASE64 (WhatsApp shows group pictures at 640x640). */
export const ENCODINGS: ReadonlyArray<{ size: number; quality: number }> = [
  { size: 640, quality: 0.9 }, { size: 640, quality: 0.82 }, { size: 640, quality: 0.74 }, { size: 640, quality: 0.66 },
  { size: 640, quality: 0.58 }, { size: 640, quality: 0.5 }, { size: 512, quality: 0.6 }, { size: 480, quality: 0.5 }
];

export const base64Length = (bytes: number): number => Math.ceil(bytes / 3) * 4;
