# The primary-device sidecar: drives WhatsApp for Android on the Waydroid primary device over
# adb, so the console registers accounts and links providers without a person at a device.
# Separate from the WABP image: a WhatsApp or Android change is fixed and released here without
# restarting the console or a bot. It holds no database URL, bot secret or WhatsApp session.
# Build from the repository root:
#   docker build -f ops/primary-device/Dockerfile .
# node:22-bookworm-slim, the digest the web viewer uses (reviewed 2026-08-20).

# The accessibility helper, compiled against stubs (android/stubs/README.md) and dexed by D8.
FROM docker.io/library/node@sha256:d649c27dae7ba0137b3cef5dd75baa422c08dc3d9e3fc0c23dfb172dc3cc6436 AS helper
RUN set -eux; \
  printf '%s\n' \
    'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/20261202T000000Z bookworm main' \
    'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/20261202T000000Z bookworm-security main' \
    > /etc/apt/sources.list; \
  rm -f /etc/apt/sources.list.d/*; \
  apt-get update; \
  apt-get install -y --no-install-recommends openjdk-17-jdk-headless; \
  rm -rf /var/lib/apt/lists/*
# R8 (BSD-3-Clause) from Google's Maven repository; D8 is its dexer.
ADD --checksum=sha256:4707833a0187bc2715a0f7da0193954a27e411bfdf2f4ebdd320d35fdb630a35 \
  https://dl.google.com/android/maven2/com/android/tools/r8/9.5.34/r8-9.5.34.jar /build/r8.jar
COPY ops/primary-device/android /build/android
RUN /build/android/build.sh /build/r8.jar /build/ui-helper.jar

# The service, type-checked, tested against the recorded screens, and bundled.
FROM docker.io/library/node@sha256:d649c27dae7ba0137b3cef5dd75baa422c08dc3d9e3fc0c23dfb172dc3cc6436 AS service
WORKDIR /build/ops/primary-device
COPY ops/primary-device/package.json ops/primary-device/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund && rm -rf /root/.npm
COPY packages/primary-device-protocol/src /build/packages/primary-device-protocol/src
COPY packages/primary-device/src /build/packages/primary-device/src
COPY ops/primary-device/tsconfig.json ./
COPY ops/primary-device/test ./test
RUN npm run -s typecheck && npm test && npm run -s bundle

FROM docker.io/library/node@sha256:d649c27dae7ba0137b3cef5dd75baa422c08dc3d9e3fc0c23dfb172dc3cc6436
# Debian packages come only from this immutable snapshot.
RUN set -eux; \
  printf '%s\n' \
    'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/20261202T000000Z bookworm main' \
    'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/20261202T000000Z bookworm-updates main' \
    'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/20261202T000000Z bookworm-security main' \
    > /etc/apt/sources.list; \
  rm -f /etc/apt/sources.list.d/*; \
  apt-get update; \
  apt-get -y --no-install-recommends --with-new-pkgs --no-remove upgrade; \
  apt-get install -y --no-install-recommends adb dumb-init=1.2.5-2; \
  rm -rf /var/lib/apt/lists/*; \
  groupadd --gid 62003 topomare-wabp; \
  useradd --uid 62003 --gid 62003 --home-dir /var/lib/wabp-primary-device --no-create-home --shell /usr/sbin/nologin topomare-wabp; \
  # The state volume is new on a first install: Docker gives it this directory's owner, so the
  # service can write its adb key and inventory. Without it the volume is root's and the service exits.
  install -d -o 62003 -g 62003 -m 0700 /var/lib/wabp-primary-device /run/wabp-primary-device

WORKDIR /app
COPY --from=helper /build/ui-helper.jar ./ui-helper.jar
COPY --from=service /build/ops/primary-device/dist/service.mjs ./service.mjs
COPY ops/primary-device/health.mjs ./health.mjs
RUN node --check service.mjs && node --check health.mjs && adb version \
  && test "$(stat -c %u:%g:%a /var/lib/wabp-primary-device)" = 62003:62003:700 \
  && node -e "if (!require('fs').readFileSync('ui-helper.jar').includes('classes.dex')) process.exit(1)"

ENV NODE_ENV=production \
  HOME=/var/lib/wabp-primary-device \
  PRIMARY_DEVICE_ADB=/usr/bin/adb \
  PRIMARY_DEVICE_HELPER=/app/ui-helper.jar \
  PRIMARY_DEVICE_STATE=/var/lib/wabp-primary-device \
  PRIMARY_DEVICE_RUN=/run/wabp-primary-device \
  PRIMARY_DEVICE_ADB_SOCKET=/tmp/wabp-primary-device-adb.sock
USER topomare-wabp
ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "/app/service.mjs"]
