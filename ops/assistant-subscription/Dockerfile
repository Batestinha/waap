# Holds subscription sign-ins and runs the official clients for the assistant.
# Deliberately separate from the WABP image: it has no WhatsApp session, database
# access or bot secret, and its clients can be upgraded without restarting the bot.
# Automatic updates rewrite the Node base and the two client versions; keep their form.
# node:22.23.5-bookworm-slim
FROM docker.io/library/node@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS app
RUN apt-get update \
  && apt-get install -y --no-install-recommends bubblewrap bsdutils ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && install -d -o node -g node -m 0700 /data \
  && npm install -g @openai/codex@0.172.0 @anthropic-ai/claude-code@2.1.333
COPY server.mjs /app/server.mjs
USER node
ENV HOME=/tmp NODE_ENV=production DISABLE_AUTOUPDATER=1
CMD ["node", "/app/server.mjs"]
