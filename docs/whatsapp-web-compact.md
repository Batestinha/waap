# Compact WhatsApp Web

The floating window starts in Phone layout. Its title bar switches between Phone
and Desktop; Phone windows resize freely from all four corners. Minimizing keeps
the viewer connected. On phones, use Accounts → WhatsApp Web: canvases up to
760 CSS pixels wide select the compact layout automatically.

In Interact mode, the menu opens WhatsApp's navigation rail and Back sends Escape
to WhatsApp. Tap clicks, swipe scrolls, and long-press opens the native context
menu. The keyboard button opens the local keyboard. View and Locked modes do not
forward these actions. One browser serves all viewers: its size follows the
controller, or the largest connected viewer when nobody has control.

`whatsappWebCompact.ts` is an original DOM adapter, installed with CDP in a named
isolated world before navigation. It uses `#app`, `#side`, `#main`, and the
navigation buttons' `data-navbar-item-index` attributes to find the common
column container. Its stylesheet targets only attributes it owns and only below
the compact breakpoint. It makes no network requests and never reads message
text, account storage, or WhatsApp's application globals. Health reports contain
only state and navigation/chat booleans; only the main frame's isolated context
is accepted. Missing anchors or a missing beacon fall back to desktop with a
notice in the console. Reloading retries injection; recognized anchors can also
recover after a slow initial page load.

Phone frames use device scale factor 2. Frame dimensions on the wire remain CSS
pixels, and client input mapping accounts for both pixel density and letterbox
space. Desktop mode retains the existing minimum browser size.

Validation:

```sh
npx vitest run tests/operatorConsoleWhatsAppWebSessionService.test.ts \
  tests/whatsappWebViewport.test.ts \
  src/platform/operatorConsole/client/src/pages/whatsappWeb/WhatsAppWebOverlay.test.tsx
PUPPETEER_EXECUTABLE_PATH=/path/to/chromium npx tsx scripts/test-whatsapp-web-compact.ts
```

The browser test intercepts every request and uses synthetic chats. It checks
the isolated world, navigation, composer, contact drawer, Escape, portrait and
landscape sizing, desktop layout, and anchor-loss fallback. Live probes should
only report structure and dimensions; do not retain message text or credentials.
