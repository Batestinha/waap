import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { platformName, platformExpansion, storeName, storeExpansion } from '../src/platform/operatorConsole/brand';
import { waapsPath } from '../src/platform/operatorConsole/pluginNavigation';
import { DEFAULT_WAAPS_INDEX_URL } from '../src/platform/pluginRuntime/manager/waapsIndex';

const client = 'src/platform/operatorConsole/client';
const read = (file: string) => readFileSync(file, 'utf8');

describe('waap and waaps identities', () => {
  it('uses the exact names and localizes the expansions', () => {
    expect([platformName, storeName]).toEqual(['WAAP', 'WAAPS']);
    expect(platformExpansion).toEqual({ en: 'Platform for WhatsApp Automation', 'pt-PT': 'Plataforma de Automação para WhatsApp' });
    expect(storeExpansion).toEqual({ en: 'Plugin Store for WAAP', 'pt-PT': 'Loja de Plugins para WAAP' });
    expect(JSON.parse(read('package.json'))).toMatchObject({ name: platformName.toLowerCase(), description: platformExpansion.en });
    expect(JSON.parse(read('packages/plugin-sdk/package.json')).name).toBe('@waaps/plugin-sdk');
    expect(DEFAULT_WAAPS_INDEX_URL).toBe('https://batestinha.github.io/waaps/index.json');
    expect(waapsPath).toBe('/plugins/waaps');
  });
  it('keeps installed app identity, icon paths and browser titles consistent', () => {
    const manifest = JSON.parse(read(join(client, 'public/manifest.json')));
    expect(manifest).toMatchObject({ id: '/', name: platformName, short_name: platformName, description: platformExpansion.en });
    for (const icon of manifest.icons) expect(existsSync(join(client, 'public', icon.src))).toBe(true);
    const html = read(join(client, 'index.html'));
    expect(html).toContain('<title>WAAP</title>');
    expect(html).toContain('name="apple-mobile-web-app-title" content="WAAP"');
    for (const file of ['index.html', 'public/manifest.json', 'src/pages/LoginPage.tsx', 'src/pages/plugins/PluginsPage.tsx']) {
      expect(read(join(client, file))).not.toMatch(/\b(?:WABP|WABS)\b|WhatsApp Bot (?:Store|Platform)/);
    }
  });
});
