# Holds subscription sign-ins and runs the official clients for the assistant.
# Deliberately separate from the WABP image: it has no WhatsApp session, database
# access or bot secret, and its clients can be upgraded without restarting the bot.
FROM node:22-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends bubblewrap bsdutils ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g @openai/codex@0.159.3 @anthropic-ai/claude-code@2.1.286
COPY server.mjs /app/server.mjs
USER node
ENV HOME=/tmp NODE_ENV=production DISABLE_AUTOUPDATER=1
CMD ["node", "/app/server.mjs"]
