# Holds subscription sign-ins and runs the official clients for the assistant.
# Deliberately separate from the WABP image: it has no WhatsApp session, database
# access or bot secret, and its clients can be upgraded without restarting the bot.
# node:22-bookworm-slim, reviewed 2026-11-03.
FROM docker.io/library/node@sha256:4b150b48b4116e2a22f2c39cc27025fbf4f153e2078fd3b14d159fdb5c7279da
RUN apt-get update \
  && apt-get install -y --no-install-recommends bubblewrap bsdutils ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && install -d -o node -g node -m 0700 /data \
  && npm install -g @openai/codex@0.159.3 @anthropic-ai/claude-code@2.1.286
COPY server.mjs /app/server.mjs
USER node
ENV HOME=/tmp NODE_ENV=production DISABLE_AUTOUPDATER=1
CMD ["node", "/app/server.mjs"]
