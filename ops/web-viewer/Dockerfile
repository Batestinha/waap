# The WhatsApp Web browser runtime has its own Chromium, display and sound devices.
# Deliberately separate from the WABP image, so Chromium can be
# updated or rolled back without restarting the console or a bot. It holds no database
# URL or bot secret. Build from the repository root:
#   docker build -f ops/web-viewer/Dockerfile .
# node:22-bookworm-slim, reviewed 2026-08-20.
# The engine (protocol 2): the page code the console used to run, bundled from the same WABP
# sources, so a compact-layout or page fix ships with the viewer. Puppeteer stays external.
# The viewer uses the installed whatsapp-web.js public API on its existing page.
FROM docker.io/library/node@sha256:d649c27dae7ba0137b3cef5dd75baa422c08dc3d9e3fc0c23dfb172dc3cc6436 AS engine
WORKDIR /build
COPY ops/web-viewer/package.json ops/web-viewer/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund && rm -rf /root/.npm
COPY packages/web-viewer-protocol/src ./packages/web-viewer-protocol/src
COPY packages/web-viewer/src ./packages/web-viewer/src
COPY src/platform/operatorConsole/whatsappWeb*.ts ./src/platform/operatorConsole/
# The live compatibility journeys and the private probes they read (protocol 2 checks).
COPY src/platform/webCompatibility/ ./src/platform/webCompatibility/
COPY src/platform/transport/whatsappWebVersion.ts ./src/platform/transport/
COPY src/platform/transport/privateProbes/ ./src/platform/transport/privateProbes/
RUN node_modules/.bin/esbuild packages/web-viewer/src/host.ts --bundle --platform=node --format=esm --target=node22 \
    --external:puppeteer --external:whatsapp-web.js \
    --banner:js='import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' --legal-comments=none --outfile=engine.mjs

FROM docker.io/library/node@sha256:d649c27dae7ba0137b3cef5dd75baa422c08dc3d9e3fc0c23dfb172dc3cc6436 AS viewer

ENV PUPPETEER_SKIP_DOWNLOAD=true PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium

# Debian packages come only from this immutable snapshot. Chromium updates change the
# snapshot date and the chromium version together.
RUN set -eux; \
  printf '%s\n' \
    'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/20261217T000000Z bookworm main' \
    'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/20261217T000000Z bookworm-updates main' \
    'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/20261217T000000Z bookworm-security main' \
    > /etc/apt/sources.list; \
  rm -f /etc/apt/sources.list.d/*; \
  apt-get update; \
  apt-get -y --no-install-recommends --with-new-pkgs --no-remove upgrade; \
  apt-get install -y --no-install-recommends \
    ca-certificates=20250419~deb12u2 \
    chromium=156.0.8078.149-1~deb12u1 \
    dumb-init=1.2.5-2 \
    gir1.2-gst-plugins-bad-1.0=1.22.0-4+deb12u8 \
    gir1.2-gst-plugins-base-1.0=1.22.0-3+deb12u7 \
    gstreamer1.0-nice=0.1.21-1 \
    gstreamer1.0-plugins-bad=1.22.0-4+deb12u8 \
    gstreamer1.0-plugins-good=1.22.0-5+deb12u4 \
    gstreamer1.0-pulseaudio=1.22.0-5+deb12u4 \
    gstreamer1.0-tools=1.22.0-2+deb12u1 \
    gstreamer1.0-x=1.22.0-3+deb12u7 \
    pulseaudio=16.1+dfsg1-2+b1 \
    pulseaudio-utils=16.1+dfsg1-2+b1 \
    python3-gi=3.42.2-3+b1 \
    xvfb=2:21.1.7-3+deb12u13 \
    fonts-liberation=1:1.07.4-11 \
    fonts-noto-color-emoji=2.042-0+deb12u1 \
    fonts-noto-core=20201225-1 \
    fonts-noto-cjk=1:20220127+repack1-1 \
    ; \
  rm -rf /var/lib/apt/lists/*; \
  groupadd --gid 62003 topomare-wabp; \
  useradd --uid 62003 --gid 62003 --home-dir /app --no-create-home --shell /usr/sbin/nologin topomare-wabp

# Chats can hold any script: each needs a font, and Latin text keeps the fonts it had.
COPY ops/web-viewer/fonts.conf /etc/fonts/local.conf
RUN set -eu; \
  for lang in ar fa he hi bn ta th ja zh-cn ko am; do test -n "$(fc-list ":lang=$lang" family)" || { echo "no font for $lang"; exit 1; }; done; \
  for pair in 'sans-serif=Liberation Sans' 'serif=Liberation Serif' 'monospace=Liberation Mono' 'emoji=Noto Color Emoji'; do \
    test "$(fc-match -f '%{family}' "${pair%%=*}")" = "${pair#*=}" || { echo "wrong default font: $pair"; exit 1; }; done

WORKDIR /app
COPY ops/web-viewer/package.json ops/web-viewer/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && rm -rf /root/.npm
COPY scripts/whatsapp-web-runtime ./scripts/whatsapp-web-runtime
COPY --from=engine /build/engine.mjs ./scripts/whatsapp-web-runtime/engine.mjs
RUN node --check scripts/whatsapp-web-runtime/server.mjs \
  && node -e "import('./scripts/whatsapp-web-runtime/engine.mjs').then(m => { if (typeof m.hostEngine !== 'function') process.exit(1); })" \
  && chromium --version

ENV NODE_ENV=production HOME=/tmp WABP_WEB_RUNTIME_SOCKET=/run/wabp-web/control.sock
USER topomare-wabp
ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "scripts/whatsapp-web-runtime/server.mjs"]
