# Holds subscription sign-ins and runs the official clients for the assistant.
# Deliberately separate from the WABP image: it has no WhatsApp session, database
# access or bot secret, and its clients can be upgraded without restarting the bot.
# Automatic updates rewrite the Node base and the two client versions; keep their form.
# node:22.24.0-bookworm-slim
FROM docker.io/library/node@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS app
RUN apt-get update \
  && apt-get install -y --no-install-recommends bubblewrap bsdutils ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && install -d -o node -g node -m 0700 /data \
  && npm install -g @openai/codex@0.179.0 @anthropic-ai/claude-code@2.1.353
COPY server.mjs /app/server.mjs
USER node
ENV HOME=/tmp NODE_ENV=production DISABLE_AUTOUPDATER=1
CMD ["node", "/app/server.mjs"]
