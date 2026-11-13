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

The dedicated Accounts → WhatsApp Web workspace fills the available viewport,
including when a phone keyboard reduces it. Its compact toolbar keeps session
details under the information button; only WhatsApp's own content scrolls. The
floating launcher is omitted on this tab and remains available elsewhere when
enabled. Modal dialogs fit inside phone frames, and empty animated columns do
not leave desktop separator lines over the chat list.

Resize work is coalesced on both sides: one request/browser operation may be
active, with only the latest pending size retained. A controller change replaces
any pending size from the previous surface.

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
PUPPETEER_EXECUTABLE_PATH=/path/to/chromium node scripts/test-whatsapp-web-workspace.cjs
PUPPETEER_EXECUTABLE_PATH=/path/to/firefox node scripts/test-whatsapp-web-workspace.cjs --firefox
```

The browser test intercepts every request and uses synthetic chats. It checks
the isolated world, navigation, composer, contact drawer, Escape, portrait and
landscape sizing, uncropped dialogs, empty panel borders, desktop layout, and
anchor-loss fallback. The workspace test renders the actual Accounts page and
console shell at desktop, phone, keyboard-height, and landscape sizes, verifies
there is no workspace scrolling, and holds a resize response to check client
backpressure. Live probes should
only report structure and dimensions; do not retain message text or credentials.
