import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('lets Android theme the installed app’s system navigation bar', () => {
  const manifest = JSON.parse(readFileSync('src/platform/operatorConsole/client/public/manifest.json', 'utf8'));
  expect(manifest.display).toBe('standalone');
  // A fixed manifest theme color also paints the three-button bar in fitted Chrome windows.
  expect(manifest).not.toHaveProperty('theme_color');
});
