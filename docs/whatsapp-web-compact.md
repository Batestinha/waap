# Compact WhatsApp Web

The floating window starts in Phone layout. Its title bar switches between Phone
and Desktop; both layouts resize freely from all four corners. Minimizing keeps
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
controller, or the largest visible viewer when nobody has control. A minimized
viewer releases control and does not resize Chromium until restored.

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
key-down/key-up pairs stay together. Adjacent unsent typing is combined without
crossing clicks or editing keys. Mouse hover is forwarded too; only adjacent
unsent hover positions are replaced, while dragging retains its full sequence.
Slow video streams retain the latest frame
and status until the socket drains, with no backlog of obsolete JPEGs.

`whatsappWebCompact.ts` is an original DOM adapter, installed with CDP in a named
isolated world before navigation. It uses `#app`, `#side`, `#main`, and the
navigation buttons' `data-navbar-item-index` attributes to find the common
column container. Calls can duplicate the side-pane IDs; the adapter preserves
the chat column as its anchor. Nested navigation drawers fill the compact frame,
and the drawer WhatsApp focuses stays above an existing inspector. Its stylesheet
uses adapter-owned attributes and the Media hub’s semantic test attributes to
keep native tab labels on a separate row. Checkbox and switch wrappers retain
their native minimum widths and hit targets. Column layout
changes apply below the compact breakpoint; the native 512-pixel minimum height
is removed at every width so short windows keep the composer visible.
It makes no network requests and never reads message
text, account storage, or WhatsApp's application globals. Health reports contain
only state and navigation/chat booleans; only the main frame's isolated context
is accepted. Missing anchors or a missing beacon fall back to desktop with a
notice in the console. Reloading retries injection; recognized anchors can also
recover after a slow initial page load.

Phone frames use device scale factor 2. Frame dimensions on the wire remain CSS
pixels. Chromium uses the actual frame width and height, with no desktop minimum
that would shrink the text or introduce letterboxing. The supported browser
viewport range is 240–3840 by 160–2160 CSS pixels. Floating windows clamp to the
available screen and keep the opposite corner fixed when resized; pointer
capture keeps the drag working over embedded archive frames.

Native attachment selection opens a file picker in the operator browser. Files
then appear in WhatsApp's normal preview before sending. Native downloads appear
under the viewer toolbar's download button. Transfers are scoped to the current
browser and controller, with opaque request IDs, streaming uploads, a 100 MB
per-file limit, up to 10 selected files, and a 200 MB session limit. Private
temporary files expire after 30 minutes or are removed when the viewer browser
closes. Control handoff cancels a pending selection and revokes downloads.
WhatsApp's native Copy actions forward text to the controlling operator browser.
If that browser requires another gesture, a copy dialog provides the text and a
button. The bridge does not poll or read the host clipboard, and copied text is
not saved to the account profile or broadcast to other viewers. Anchored emoji
menus retain their native positioning instead of becoming full-screen dialogs.

Validation:

```sh
npx vitest run tests/operatorConsoleWhatsAppWebSessionService.test.ts \
  tests/whatsappWebViewport.test.ts tests/whatsappWebTouch.test.ts tests/whatsappWebStream.test.ts tests/whatsappWebFiles.test.ts tests/whatsappWebClipboard.test.ts \
  src/platform/operatorConsole/client/src/pages/whatsappWeb/WhatsAppWebOverlay.test.tsx
PUPPETEER_EXECUTABLE_PATH=/path/to/chromium npx tsx scripts/test-whatsapp-web-compact.ts
PUPPETEER_EXECUTABLE_PATH=/path/to/chromium npx tsx scripts/test-whatsapp-web-touch.ts
PUPPETEER_EXECUTABLE_PATH=/path/to/chromium npx tsx scripts/test-whatsapp-web-files.ts
PUPPETEER_EXECUTABLE_PATH=/path/to/chromium node src/platform/webCompatibility/workspaceBrowser.cjs
PUPPETEER_EXECUTABLE_PATH=/path/to/firefox node src/platform/webCompatibility/workspaceBrowser.cjs --firefox
PUPPETEER_EXECUTABLE_PATH=/path/to/chromium node scripts/test-whatsapp-web-back.cjs
PUPPETEER_EXECUTABLE_PATH=/path/to/firefox node scripts/test-whatsapp-web-back.cjs --firefox
```

The browser test intercepts every request and uses synthetic chats. It checks
the isolated world, navigation, composer, contact drawer, Escape, portrait and
landscape sizing, uncropped dialogs, nested settings scrolling, Calls duplicate
IDs, focused-drawer stacking, Media tabs, switch hit targets, empty panel borders,
desktop layout, and anchor-loss fallback. A synthetic WhatsApp Business drawer
covers the Business journey: Tools below the fold of a short rail, its panels,
the profile editor's column stacking and width, and the Business attachment items. The workspace test renders the actual Accounts page and
console shell at desktop, phone, keyboard-height, and landscape sizes, verifies
there is no workspace scrolling, and holds a resize response to check client
backpressure. In the floating Native UI window it checks that each tool of the
title bar's row stays inside the window; narrow windows show the place, mode and
Media tools as icons. The touch test sends real mobile pointer gestures through the
production viewer and service into a second browser with synthetic content. It
checks taps, long presses, flick momentum, stopping inertia, cancellation, IME
text, and a delayed connection without workspace scrolling. The Back test uses
the real BrowserRouter and browser history to check nested Back, exit at the chat
list, sidebar navigation, Forward, reload, and releasing control without duplicate
history stops. Live probes should
only report structure and dimensions; do not retain message text or credentials.
The file test drives real Chromium file inputs and downloads with tiny fixtures,
checks their contents, and verifies removal of the exact temporary directory.

Groups with shared media render their thumbnail gallery as an inline dialog
inside Group info. The adapter sizes the drawer from its native header and
keeps this gallery inside its scrollable body.

The compact fixture and the live compatibility monitor also open a group chat,
tap its header, check the Group info controls at 390 and 240 CSS pixels, scroll
to a detail action, and close the drawer back to the same group. Set the exact
fixture group name under Accounts → WhatsApp Web → session information for
each test account that should run this journey. A designated account without
a configured group raises a setup incident. Keep at least one shared image
in the fixture so each run exercises the inline gallery. The message menu check
uses a mounted message in the same group.

Before Group info, and again in the account's own chat, the journey checks the
open chat at 390 × 740 and 240 × 340. The chat's name must show (at least 96 CSS
pixels of it, uncovered), and every header button must sit inside the pane and
take a click. No message bubble may leave the pane, no reply-button label may be
clipped, and no bubble may cover its sender's picture. A WhatsApp Business chat
header keeps about 280 pixels for its buttons. In one pane, the adapter gives the
name its own row when both do not fit, and lets the buttons wrap. Below 300
pixels it narrows the header's side padding and draws the buttons at 90%, so
WhatsApp Business's group and 1:1 headers (235 and 242 pixels of buttons) keep
them in one row under the name. Message rows lose the desktop's side gutters (62
and 57 pixels), keeping 58 on the left in chats that show sender pictures. The
list mounts only the pictures in view, so once a chat has shown one, the adapter
keeps that gutter until another chat opens; otherwise every bubble moved 46
pixels sideways while scrolling. Fixed-width bubbles (an image, reply buttons:
336 pixels) shrink to the pane, and reply-button labels wrap. The fixture
group's shared image is a fixed-width bubble, so each run exercises this check.

At each size the journey also hovers the newest bubble in view. WhatsApp shows
React and Forward beside the bubble, past the edge of a phone-width pane. The
adapter moves them just inside the pane, onto the bubble's top edge and below
the header. They stay part of the bubble, so the pointer keeps them open on its
way there. The check needs each React button inside the pane, below the header,
and taking a click. A chat that shows no such buttons within three seconds is
not checked.

For each configured fixture, the live monitor searches the chat list, opens
in-chat search, checks the poll composer and sticker picker, and previews a
local one-pixel PNG through the native file chooser. It opens Contact info in
the account’s own chat. It checks viewport bounds and pointer targets at
390 × 740 and 240 × 340, dismisses drafts, and returns to the composer.

A fixture registered in WhatsApp Business also runs the Business journey. The
monitor reads the app from the account's Web client (falling back to the Tools
item in the navigation rail) and records it per account. The journey opens
Tools from the rail, reaches its rows, then opens Quick replies, Lists and
Catalog and returns from each. It opens the Business profile editor and closes
it unchanged. It checks the Catalog and Quick replies items in the attachment
menu and the business card in Contact info. It never adds, edits or saves.
WhatsApp Business opens the profile editor in a second column of the Tools
drawer. In one pane, the adapter puts the last column with a header on top. It
also lets the editor's form follow the viewer width. In short viewers, the rail
scrolls so its lower items stay reachable. Keep one fixture on WhatsApp
Business and one on WhatsApp: the report shows each fixture's app, and nothing
else warns when no fixture is a Business account.

The language matrix covers English (UK), Portuguese (Portugal), Spanish
(Spain) and right-to-left Arabic. The test tab requests each native locale on
navigation and checks WhatsApp’s translated chat filter. The monitor records
each completed locale and identifies the locale and panel on failure. Each
localized document opens in a new renderer process, by way of `about:blank`:
a renderer keeps the memory of every WhatsApp document it replaced, and one tab
reloaded eight times outgrew the viewer's memory limit. The journeys click a
control only once it holds still under the pointer, and drop a click that would
land on another control.

The console checks the published Web build hourly. It reruns live journeys
daily and on viewer or Web build changes, and the offline suites daily and on
image or Web build changes. Offline checks cover installed whatsapp-web.js patches, the compiled
whatsmeow daemon and vendored package tests, the platform adapters and private
probe fixtures, and Chromium viewer interactions. Live probe checks report
capability availability.

Live journeys follow the viewer rather than the console release around it. The
viewer is the runtime's revision and Chromium version, read from `GET /hello` on
its control socket, plus a hash of the viewer, journey and probe files in the
console. A console release that leaves all of these unchanged reruns the offline
suites and keeps the last live results. When the runtime cannot identify itself,
every new console image reruns the live journeys.

`GET /api/v1/whatsapp-web/compatibility` returns the installed Core API version
and source revision with the last check's status (`compatible`, `limited` or
`unknown`), Web builds and the capabilities it found unavailable. A private
probe whose WhatsApp module is missing fails before it acts.

The maintainers' private repository, `wabp-maintainers`, holds the job that
qualifies repairs for confirmed incidents, with its timers and the
`compatibility-repair/<component>` branch rules. Other installs see the same
incidents in the console and update to a newer WAAP release.

The maintainers' promotion uses both pinned images and the normal release controller. The
production monitor must return a fresh result for the new image, including
the real fixture journey and the offline suites. The controller checks for
new incidents and rolls back a candidate that fails verification.

## Media runtime qualification

In production the runtime is its own component, released apart from WAAP: see
[`ops/web-viewer`](../ops/web-viewer/README.md). There it also runs this page code
and the live journeys (protocol 2), so a layout fix or a Chromium update restarts
only the viewer. Elsewhere the console image
supplies it as the `whatsapp-web-runtime` service. When enabled, the console uses `/run/wabp-web/control.sock` in the shared
private volume. The runtime runs as UID/GID 62003. Both services see the same
existing LocalAuth volumes, so account-specific paths within those volumes
continue to resolve to the existing profiles.

To share a camera, provision `/dev/video71` through the host's v4l2loopback
configuration with `exclusive_caps=1` and add `docker-compose.camera.yml`; without
it the runtime runs without a camera. Give the runtime's supplemental video group read and
write access to that node and map it only into the runtime. The
host must create the node before the signed console plane starts.

In production the `whatsapp-web-runtime` service stays defined and hardened, behind its
own Compose profile, which the canonical `up` never names. WAAP's `securityServices` in
the signed host profile keeps listing it: a WAAP release requires that list to equal its
own service set, and the security overlay is rendered from it. Nothing starts the service
unless someone names the profile, as a manual rollback does.

Keep `WABP_WEB_MEDIA_ROLLOUT=off` until the fixture release is staged. For
fixture qualification set `WABP_WEB_RUNTIME_SOCKET=/run/wabp-web/control.sock`,
`WABP_WEB_MEDIA_ROLLOUT=fixtures`, and `WABP_WEB_MEDIA_FIXTURES` to the two
designated WhatsApp session IDs. Set `WABP_WEB_TURN_KEY_ID` to the Cloudflare
Realtime TURN Key ID and `WABP_WEB_TURN_HOST_FILE` to the host secret file
containing only its token. The Compose secret mounts read-only inside the
console. Use root ownership and mode 0440 with group 62003 for the token file.

Run `npm run test:whatsapp-web-runtime` in the admitted QA lane with pinned
Chromium, GStreamer, the PulseAudio server and the loopback device. The
scheduled compatibility monitor also runs the authenticated JPEG journey on
image or WhatsApp Web build changes and during the daily check. JPEG remains
available when WebRTC video stalls or its peer closes.

With TURN egress available, set `WABP_WEB_QA_TURN_CONFIG` to a private
two-line file containing the TURN Key ID and token. Run
`npm run test:whatsapp-web-runtime -- --journey --relay` to require a TLS
relay candidate pair and verify decoded playback after renewal. Run
`npm run test:whatsapp-web-runtime -- --journey --bench` to compare JPEG and
WebRTC bandwidth, frame rate, input latency and text luminance on the same
synthetic motion sequence.
