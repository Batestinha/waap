FROM node:22-bookworm-slim AS app

ENV PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    PUPPETEER_ARGS=--no-sandbox,--disable-setuid-sandbox,--disable-dev-shm-usage

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    chromium \
    dumb-init \
    fonts-liberation \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json .npmrc ./
RUN npm ci

COPY tsconfig.json ./
COPY prisma ./prisma
COPY scripts ./scripts
COPY src ./src

RUN npm run prisma:generate \
  && npm run build \
  && mkdir -p /app/data/wwebjs_auth /app/data/media-storage /app/data/plugin-installations /app/logs /app/tmp /app/backups \
  && chown -R node:node /app

ENV NODE_ENV=production

USER node

EXPOSE 3000 3100

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "dist/src/runtime/botInstance/main.js"]
