# Rebuild application sources on an already verified runtime dependency closure.
# Use only with an unchanged root package-lock.json and reviewed, statically
# compiled transport binaries from this exact source commit in release-build-bin.
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
ARG WABP_TYPESCRIPT_HEAP_MB=1536
USER root
COPY package-lock.json /tmp/candidate-package-lock.json
RUN cmp /app/package-lock.json /tmp/candidate-package-lock.json \
  && rm /tmp/candidate-package-lock.json \
  && rm -rf /app/src /app/dist /app/packages /app/scripts /app/docs /app/language-packs /app/ops
COPY package.json package-lock.json .npmrc Dockerfile docker-compose.yml docker-compose.production.yml docker-compose.dev.yml docker-compose.external-infra.yml docker-compose.host-ports.yml docker-compose.workspace-connector.yml .dockerignore .env.docker.example tsconfig.json tsconfig.build.json tsconfig.operator-console.json vite.operator-console.config.ts vitest.config.ts README.md AGENTS.md /app/
COPY prisma /app/prisma
COPY packages /app/packages
COPY src /app/src
COPY scripts /app/scripts
COPY docs /app/docs
COPY ops /app/ops
COPY language-packs /app/language-packs
COPY release-build-bin/wabp-whatsmeow-daemon release-build-bin/wabp-lifecycle-broker /usr/local/bin/
# Preserve ownership of inherited dependencies; avoid copying their unchanged
# filesystem layers just to assign the owner they already have.
RUN test "$(dpkg-query -W -f='${Version}' libjemalloc2)" = 5.3.0-1 \
  && npm run prisma:generate && npm run contracts:verify && npm run plugin-sdk:build \
  && NODE_OPTIONS=--max-old-space-size=1024 npm run operator-console:build \
  && NODE_OPTIONS=--max-old-space-size=${WABP_TYPESCRIPT_HEAP_MB} ./node_modules/.bin/tsc -p tsconfig.build.json \
  && rm -rf /app/.cache \
  && node scripts/check-plugin-bundle.mjs --image \
  && chown -R --from=root:root topomare-wabp:topomare-wabp /app
USER topomare-wabp
