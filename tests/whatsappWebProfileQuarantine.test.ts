import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { expireQuarantinedProfiles, quarantineProfile } from '../src/platform/operatorConsole/whatsappWebSessionService';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const DAY = 24 * 60 * 60 * 1000;

it('sets a wrong-account profile aside, keeps only the newest, and deletes it after 7 days', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wabp-quarantine-'));
  roots.push(root);
  const profile = path.join(root, 'operator-console-browser');
  mkdirSync(profile);
  writeFileSync(path.join(profile, 'Cookies'), 'first');
  quarantineProfile(profile, 1_000);
  expect(existsSync(profile)).toBe(false);
  mkdirSync(profile);
  writeFileSync(path.join(profile, 'Cookies'), 'second');
  quarantineProfile(profile, 2_000);
  expect(readdirSync(root)).toEqual(['operator-console-browser.quarantine-2000']);
  mkdirSync(profile);
  expireQuarantinedProfiles(profile, 2_000 + 7 * DAY);
  expect(readdirSync(root).sort()).toEqual(['operator-console-browser', 'operator-console-browser.quarantine-2000']);
  expireQuarantinedProfiles(profile, 2_001 + 7 * DAY);
  expect(readdirSync(root)).toEqual(['operator-console-browser']);
});
