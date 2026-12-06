import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Browser, Page } from 'puppeteer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeWhatsNew } from '../src/platform/webCompatibility/panelControls';
import { evidenceDirectories } from '../src/platform/webCompatibility/viewerEvidence';

// The structure WhatsApp Web 2.3000.1057578925 showed on a relinked fixture (12-06), texts replaced.
const icon = (name: string) => '<span aria-hidden="true"><svg viewBox="0 0 24 24"><title>' + name + '</title><path d="M0 0h24v24H0z"/></svg></span>';
const popup = (title: string, footer: string) =>
  '<div tabindex="-1" data-testid="confirm-popup"><div data-animate-modal-backdrop="true">' +
  '<div role="dialog" aria-modal="true" aria-labelledby="t"><div data-animate-modal-popup="true" data-testid="confirm-popup">' +
  '<div data-animate-modal-body="true"><h1 data-testid="popup-title" id="t"><div><div>' + title + '</div></div></h1>' +
  '<div data-testid="popup-contents"><div><div><div>' + icon('ic-history') + '</div><div>Row</div></div></div>' + footer + '</div>' +
  '</div></div></div></div></div>';
const closeButton = '<div><button type="button" aria-label="Fechar"><div><div><div>' + icon('ic-close') + '</div></div></div></button></div>';
const whatsNew = popup(icon('wds-picto-whatsapp-outline') + '<span>Novidades</span>' + closeButton, '<div><button type="button">Continuar</button></div>');
const logOut = popup('<span>Log out?</span>', '<div><button type="button">Cancel</button><button type="button">Log out</button></div>');
const closableNotice = popup('<span>Something else</span>' + closeButton, '<div><button type="button">OK</button></div>');

let browser: Browser;
let evidence: string;

beforeAll(async () => {
  const { default: puppeteer } = await import('puppeteer');
  browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
    ...(process.env.PUPPETEER_EXECUTABLE_PATH ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH } : {})
  });
  evidence = mkdtempSync(path.join(tmpdir(), 'whats-new-'));
  evidenceDirectories.set(browser, evidence);
}, 30_000);

afterAll(async () => {
  await browser?.close();
  if (evidence) rmSync(evidence, { recursive: true, force: true });
});

async function page(html: string): Promise<Page> {
  const tab = await browser.newPage();
  await tab.setContent('<main><input id="search" type="text"></main>' + html, { waitUntil: 'domcontentloaded' });
  // WhatsApp removes the popup when any of its buttons is clicked; record which one was.
  await tab.evaluate(() => {
    for (const button of Array.from(document.querySelectorAll('[data-testid="confirm-popup"] button'))) {
      button.addEventListener('click', () => {
        document.body.dataset.clicked = button.getAttribute('aria-label') ?? button.textContent ?? '';
        document.querySelector('[data-testid="confirm-popup"]')?.remove();
      });
    }
  });
  return tab;
}

describe('closeWhatsNew', () => {
  it('closes the What\'s new notice with its close icon and keeps a notice record', async () => {
    const tab = await page(whatsNew);
    try {
      expect(await closeWhatsNew(tab)).toBe(true);
      expect(await tab.$('[data-testid="confirm-popup"]')).toBeNull();
      expect(await tab.evaluate(() => document.body.dataset.clicked)).toBe('Fechar');
      expect(readdirSync(evidence).filter(name => name.startsWith('notice-')).map(name => path.extname(name)).sort()).toEqual(['.json', '.png']);
    } finally {
      await tab.close();
    }
  }, 30_000);

  it('never answers a real confirmation or another notice, and does nothing without a popup', async () => {
    for (const html of [logOut, closableNotice, '']) {
      const tab = await page(html);
      try {
        expect(await closeWhatsNew(tab)).toBe(false);
        expect(await tab.evaluate(() => document.body.dataset.clicked ?? null)).toBeNull();
        expect(!!await tab.$('[data-testid="confirm-popup"]')).toBe(html !== '');
      } finally {
        await tab.close();
      }
    }
  }, 30_000);
});
