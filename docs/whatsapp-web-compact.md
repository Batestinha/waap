# Compact WhatsApp Web

The floating window starts in Phone layout. Its title bar switches between Phone
and Desktop; Phone windows resize freely from all four corners. Minimizing keeps
the viewer connected. On phones, use Accounts → WhatsApp Web: canvases up to
760 CSS pixels wide select the compact layout automatically.

In Interact mode, the menu opens WhatsApp's navigation rail. The phone/browser
Back button and the viewer's Back arrow close that rail first, or send Escape to
WhatsApp to close its current menu, drawer, or chat. At the chat list, browser
Back leaves the workspace normally. View/Locked mode, losing control, closing the
viewer, and explicit workspace navigation release this interception. A single
same-URL history entry is reused; Back never pushes another entry, remounts the
viewer, or grows history. Reload and forward navigation skip retired entries.

Tap clicks, dragging follows the finger, and flicks use Chromium's native
momentum scrolling. Touching the list stops momentum; a long press opens
WhatsApp's context menu. The keyboard button opens the local keyboard. View and Locked modes do not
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

Mobile input forwards native touch gestures. The last two motion samples travel
with finger release, preserving their timing on the server clock so a slow
round trip cannot suppress the flick. These samples flush within 50 ms when the
finger rests. One request is active and unsent movement stays bounded; gesture boundaries remain ordered. Cancellation, losing
control, and hiding the viewer release the remote touch. Ordered text/key input
has a finite queue and visibly pauses control on connection failure or overload;
key-down/key-up pairs stay together. Slow video streams retain the latest frame
and status until the socket drains, with no backlog of obsolete JPEGs.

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
  tests/whatsappWebViewport.test.ts tests/whatsappWebTouch.test.ts tests/whatsappWebStream.test.ts \
  src/platform/operatorConsole/client/src/pages/whatsappWeb/WhatsAppWebOverlay.test.tsx
PUPPETEER_EXECUTABLE_PATH=/path/to/chromium npx tsx scripts/test-whatsapp-web-compact.ts
PUPPETEER_EXECUTABLE_PATH=/path/to/chromium npx tsx scripts/test-whatsapp-web-touch.ts
PUPPETEER_EXECUTABLE_PATH=/path/to/chromium node scripts/test-whatsapp-web-workspace.cjs
PUPPETEER_EXECUTABLE_PATH=/path/to/firefox node scripts/test-whatsapp-web-workspace.cjs --firefox
PUPPETEER_EXECUTABLE_PATH=/path/to/chromium node scripts/test-whatsapp-web-back.cjs
PUPPETEER_EXECUTABLE_PATH=/path/to/firefox node scripts/test-whatsapp-web-back.cjs --firefox
```

The browser test intercepts every request and uses synthetic chats. It checks
the isolated world, navigation, composer, contact drawer, Escape, portrait and
landscape sizing, uncropped dialogs, empty panel borders, desktop layout, and
anchor-loss fallback. The workspace test renders the actual Accounts page and
console shell at desktop, phone, keyboard-height, and landscape sizes, verifies
there is no workspace scrolling, and holds a resize response to check client
backpressure. The touch test sends real mobile pointer gestures through the
production viewer and service into a second browser with synthetic content. It
checks taps, long presses, flick momentum, stopping inertia, cancellation, IME
text, and a delayed connection without workspace scrolling. The Back test uses
the real BrowserRouter and browser history to check nested Back, exit at the chat
list, sidebar navigation, Forward, reload, and releasing control without duplicate
history stops. Live probes should
only report structure and dimensions; do not retain message text or credentials.
