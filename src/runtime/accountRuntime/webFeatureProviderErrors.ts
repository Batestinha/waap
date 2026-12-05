// whatsapp-web.js runs only as a feature provider: it re-injects into the page from its own navigation listener,
// so a failure there surfaces as an unhandled rejection. These known navigation failures leave the Web provider to
// reconnect or re-pair and must not exit the account runtime.
export function isWhatsappWebFeatureProviderNavigationRace(error: unknown): boolean {
  if (!(error instanceof Error) || !error.stack?.includes('whatsapp-web.js/src/')) {
    return false;
  }
  return error.message.includes('Execution context was destroyed')
    // After a logout navigation the new page may not show a binding Puppeteer still holds (whatsapp-web.js patch 006).
    || /^Failed to add page binding with name \w+: window\['\w+'\] already exists!?$/.test(error.message);
}
