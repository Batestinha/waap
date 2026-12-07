# The telephony sidecar: owns the cellular modem (Quectel EG25-G) and its eSIM card, reads WhatsApp
# verification SMS for the console, and keeps prepaid numbers alive by their carriers' rules.
# Separate from the WABP image: a modem or carrier change is fixed and released here without
# restarting the console or a bot. It holds no database URL, bot secret or WhatsApp session.
# Build from the repository root:
#   docker build -f ops/telephony/Dockerfile .
# node:22-trixie-slim (index digest read 2026-12-07). Trixie, not bookworm as the other sidecars:
# lpac's QMI backend needs libqmi-glib >= 1.35.5 (trixie 1.36.0, bookworm 1.32.2).

# lpac (https://github.com/estkme-group/lpac): the eSIM card's local profile assistant. Its CLI is
# AGPL-3.0-only, libeuicc LGPL-2.1-only, the drivers MIT; built unmodified from the release tarball,
# and the license texts ship in the image (/usr/local/share/lpac/LICENSES).
FROM docker.io/library/node@sha256:f0960f8dc047f358e3fb428f36ccba21732194fa5f0cac849f401e63e62fb9e6 AS lpac
RUN set -eux; \
  printf '%s\n' \
    'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/20261202T000000Z trixie main' \
    'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/20261202T000000Z trixie-security main' \
    > /etc/apt/sources.list; \
  rm -f /etc/apt/sources.list.d/*; \
  apt-get update; \
  apt-get install -y --no-install-recommends gcc libc6-dev make cmake pkgconf libcurl4-openssl-dev libqmi-glib-dev; \
  rm -rf /var/lib/apt/lists/*
ADD --checksum=sha256:661dffbd1e9e5732dab4a0bb0a9837d4906c8c66bd748bda262fe3e8d3e420f6 \
  https://github.com/estkme-group/lpac/archive/refs/tags/v2.3.0.tar.gz /build/lpac.tar.gz
RUN set -eux; \
  cd /build; tar -xzf lpac.tar.gz; cd lpac-2.3.0; \
  # No git in a tarball, and src/applet/version.c never reads the header its build generates (its quoted include
  # finds applet/version.h first): it falls back to "#ifndef LPAC_VERSION", so the version comes as a definition.
  cmake -S . -B out -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=/opt/lpac \
    -DCMAKE_C_FLAGS="-DLPAC_VERSION=\\\"v2.3.0\\\"" \
    -DLPAC_WITH_APDU_PCSC=OFF -DLPAC_WITH_APDU_AT=ON -DLPAC_WITH_APDU_QMI=ON -DLPAC_WITH_HTTP_CURL=ON; \
  cmake --build out -j2; \
  cmake --install out; \
  install -d /opt/lpac/share/lpac; \
  cp -r LICENSES REUSE.toml /opt/lpac/share/lpac/; \
  printf '%s\n' 'lpac v2.3.0 built unmodified from https://github.com/estkme-group/lpac/archive/refs/tags/v2.3.0.tar.gz' \
    'sha256 661dffbd1e9e5732dab4a0bb0a9837d4906c8c66bd748bda262fe3e8d3e420f6' > /opt/lpac/share/lpac/SOURCE.txt
# What the install holds (the runtime stage copies the binary and share/ only): a driver or library built as a separate
# file would show here.
RUN find /opt/lpac -type f -o -type l | sort

# The service, type-checked, tested against a scripted modem, and bundled.
FROM docker.io/library/node@sha256:f0960f8dc047f358e3fb428f36ccba21732194fa5f0cac849f401e63e62fb9e6 AS service
WORKDIR /build/ops/telephony
COPY ops/telephony/package.json ops/telephony/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund && rm -rf /root/.npm
COPY packages/telephony-protocol/src /build/packages/telephony-protocol/src
COPY packages/telephony/src /build/packages/telephony/src
# The scripted modem and card, shared with the console's tests (tests/telephony.test.ts).
COPY packages/telephony/test /build/packages/telephony/test
COPY ops/telephony/tsconfig.json ops/telephony/carriers.seed.json ./
COPY ops/telephony/test ./test
RUN npm run -s typecheck && npm test && npm run -s bundle

FROM docker.io/library/node@sha256:f0960f8dc047f358e3fb428f36ccba21732194fa5f0cac849f401e63e62fb9e6
# Debian packages come only from this immutable snapshot.
RUN set -eux; \
  printf '%s\n' \
    'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/20261202T000000Z trixie main' \
    'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/20261202T000000Z trixie-updates main' \
    'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/20261202T000000Z trixie-security main' \
    > /etc/apt/sources.list; \
  rm -f /etc/apt/sources.list.d/*; \
  apt-get update; \
  apt-get -y --no-install-recommends --with-new-pkgs --no-remove upgrade; \
  # libqmi-proxy: lpac opens the QMI device through qmi-proxy (QMI_DEVICE_OPEN_FLAGS_PROXY), which
  # it spawns on an abstract socket inside the container's own network namespace.
  apt-get install -y --no-install-recommends libqmi-glib5 libqmi-proxy libcurl4t64 ca-certificates dumb-init; \
  rm -rf /var/lib/apt/lists/*; \
  # Its own user, in WABP's group: the console (62003:62003) reaches the socket through the group,
  # nothing else of this sidecar's.
  groupadd --gid 62003 topomare-wabp; \
  useradd --uid 62004 --gid 62003 --home-dir /var/lib/wabp-telephony --no-create-home --shell /usr/sbin/nologin topomare-wabp-telephony; \
  # New volumes take these directories' owners and modes (Docker copies into an empty volume), so
  # the service can write its state, and the console can open the socket's directory.
  install -d -o 62004 -g 62003 -m 0700 /var/lib/wabp-telephony; \
  install -d -o 62004 -g 62003 -m 0750 /run/wabp-telephony

WORKDIR /app
COPY --from=lpac /opt/lpac/bin/lpac /usr/local/bin/lpac
COPY --from=lpac /opt/lpac/share/lpac /usr/local/share/lpac
COPY --from=service /build/ops/telephony/dist/service.mjs ./service.mjs
COPY ops/telephony/health.mjs ops/telephony/carriers.seed.json ./
# Each check names itself, so a failing build says which one (12-07: the first build stopped here without saying).
RUN set -eu; \
  node --check service.mjs; node --check health.mjs; \
  version=$(LPAC_APDU=stdio LPAC_HTTP=stdio /usr/local/bin/lpac version 2>&1 || true); echo "lpac version: $version"; \
  echo "lpac libraries:"; ldd /usr/local/bin/lpac; \
  echo "qmi-proxy: $(ls /usr/libexec/qmi-proxy /usr/lib/*/qmi-proxy /usr/lib/qmi-proxy 2>/dev/null | tr '\n' ' ')"; \
  echo "$version" | grep -q 'v2\.3\.0' || { echo "CHECK FAILED: lpac does not report v2.3.0"; exit 1; }; \
  ldd /usr/local/bin/lpac | grep -q libqmi-glib || { echo "CHECK FAILED: lpac is not linked to libqmi-glib (QMI backend)"; exit 1; }; \
  ! ldd /usr/local/bin/lpac | grep -q 'not found' || { echo "CHECK FAILED: lpac misses a library"; exit 1; }; \
  test -x /usr/libexec/qmi-proxy || { echo "CHECK FAILED: no /usr/libexec/qmi-proxy"; exit 1; }; \
  command -v stty >/dev/null || { echo "CHECK FAILED: no stty"; exit 1; }; \
  test "$(stat -c %u:%g:%a /var/lib/wabp-telephony)" = 62004:62003:700 || { echo "CHECK FAILED: state directory owner or mode"; exit 1; }; \
  test "$(stat -c %u:%g:%a /run/wabp-telephony)" = 62004:62003:750 || { echo "CHECK FAILED: socket directory owner or mode"; exit 1; }; \
  echo "image checks passed"

ENV NODE_ENV=production \
  HOME=/var/lib/wabp-telephony \
  TELEPHONY_LPAC=/usr/local/bin/lpac \
  TELEPHONY_STATE=/var/lib/wabp-telephony \
  TELEPHONY_RUN=/run/wabp-telephony \
  TELEPHONY_SEEDS=/app/carriers.seed.json
USER topomare-wabp-telephony
ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "/app/service.mjs"]
