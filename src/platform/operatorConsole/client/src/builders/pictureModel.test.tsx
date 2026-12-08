import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ENCODINGS, MAX_IMAGE_BASE64, base64Length, centreSquare, iconLabel, iconPreviewUrl, parsePictureCatalog, pictureValue, searchIcons
} from './pictureModel';

const catalog = parsePictureCatalog({
  icons: { WavingHand: '<path d="M1 1h2"/>', DoorBack: '<path d="M2 2h2"/>', Update: '<path d="M3 3h2"/>', Hiking: '<path d="M4 4h2"/>',
    Home: '<path d="M5 5h2"/>', HomeWork: '<path d="M6 6h2"/>', 'bad name': '<path/>', Huge: 'x'.repeat(20_001) },
  suggested: ['WavingHand', 'DoorBack', 'Missing', 'WavingHand'],
  defaultValue: 'WavingHand',
  defaultLabel: 'Waving hand (default)'
});

describe('generic.picture.v1 (12-08)', () => {
  it('reads a value as the default, an icon or an uploaded photo', () => {
    expect(pictureValue('')).toEqual({ kind: 'default' });
    expect(pictureValue(undefined)).toEqual({ kind: 'default' });
    expect(pictureValue(' WavingHand ')).toEqual({ kind: 'icon', name: 'WavingHand' });
    expect(pictureValue('photo:0123456789abcdef')).toEqual({ kind: 'photo', value: 'photo:0123456789abcdef' });
    // Not a photo id: an (unknown) icon name, which the plugin draws as its default.
    expect(pictureValue('photo:xyz')).toEqual({ kind: 'icon', name: 'photo:xyz' });
  });

  it('keeps only well-formed icons and suggestions from the plugin', () => {
    expect(Object.keys(catalog.icons).sort()).toEqual(['DoorBack', 'Hiking', 'Home', 'HomeWork', 'Update', 'WavingHand']);
    expect(catalog.suggested).toEqual(['WavingHand', 'DoorBack']);
    expect(catalog.defaultValue).toBe('WavingHand');
    expect(catalog.defaultLabel).toBe('Waving hand (default)');
    expect(parsePictureCatalog(null)).toEqual({ icons: {}, suggested: [], defaultValue: '' });
  });

  it('lists the suggestions first, and finds every icon by the words of its name', () => {
    expect(searchIcons(catalog, '').names).toEqual(['WavingHand', 'DoorBack', 'Hiking', 'Home', 'HomeWork', 'Update']);
    expect(searchIcons(catalog, 'home').names).toEqual(['Home', 'HomeWork']);
    expect(searchIcons(catalog, 'work home').names).toEqual(['HomeWork']);
    expect(searchIcons(catalog, 'waving hand').names).toEqual(['WavingHand']);
    expect(searchIcons(catalog, 'nothing like it')).toEqual({ names: [], total: 0 });
    expect(searchIcons(catalog, '', 2)).toEqual({ names: ['WavingHand', 'DoorBack'], total: 6 });
  });

  it('labels icons in words and previews them as images, black on light grey', () => {
    expect(iconLabel('WavingHand')).toBe('Waving hand');
    expect(iconLabel('Diversity3')).toBe('Diversity3');
    const url = iconPreviewUrl('<path d="M1 1h2"/>');
    expect(url.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
    const svg = decodeURIComponent(url.slice(url.indexOf(',') + 1));
    expect(svg).toContain('fill="#E4E4E4"');
    expect(svg).toContain('<g fill="#000"><path d="M1 1h2"/></g>');
  });

  it('crops photos to their centred square and keeps each try under the request limit', () => {
    expect(centreSquare(900, 500)).toEqual({ sx: 200, sy: 0, side: 500 });
    expect(centreSquare(500, 900)).toEqual({ sx: 0, sy: 200, side: 500 });
    expect(centreSquare(640, 640)).toEqual({ sx: 0, sy: 0, side: 640 });
    expect(ENCODINGS[0]).toEqual({ size: 640, quality: 0.9 });
    expect(ENCODINGS.every((row, index) => index === 0 || row.size < ENCODINGS[index - 1]!.size || row.quality < ENCODINGS[index - 1]!.quality)).toBe(true);
    expect(base64Length(45_000)).toBe(60_000);
    expect(base64Length(45_001)).toBeGreaterThan(MAX_IMAGE_BASE64);
  });

  it('is registered, and a section holding only a picture shows the picture’s own title', () => {
    const read = (file: string) => readFileSync(path.resolve('src/platform/operatorConsole/client/src', file), 'utf8');
    expect(read('builders/operatorControlBuilderRegistry.tsx')).toContain("registerOperatorControlBuilder('generic.picture.v1', (props) => <PictureBuilder {...props} />);");
    expect(read('pages/plugins/PluginConfigEditor.tsx')).toContain("return builderId === 'generic.console-view.v1' || builderId === 'generic.picture.v1';");
    // Plugin SVG is only ever shown through <img> (no markup from a plugin enters the page).
    expect(read('builders/PictureBuilder.tsx')).not.toContain('dangerouslySetInnerHTML');
  });
});
