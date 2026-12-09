# Control layer: accounts, tasks, agents, the workspace proxy and the sandbox gateway.
# It holds no Docker access; sandboxes are reached only through sandbox nodes.
FROM node:26-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.server.json ./
COPY scripts ./scripts
COPY src/common ./src/common
COPY src/control ./src/control
RUN npx tsc -p tsconfig.server.json && node scripts/copy-server-assets.mjs

FROM node:26-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
# The Codex CLI keeps this deployment's own ChatGPT login (in the data volume, made with
# `deploy/pa.mjs codex-login`) and refreshes it; sandboxes only get short-lived tokens.
# Same version as the sandboxes' Codex (PA_SANDBOX_CODEX_VERSION in src/control/config.ts).
# It verifies TLS against the system store, which the slim image lacks (Node carries its own).
# ffmpeg reads pictures out of Home Assistant camera recordings (src/control/camera.ts).
ARG CODEX_VERSION=0.170.0
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates ffmpeg && rm -rf /var/lib/apt/lists/* \
  && npm install -g --no-audit --no-fund @openai/codex@${CODEX_VERSION} && npm cache clean --force
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/dist/control ./dist/control
COPY --from=build /app/dist/common ./dist/common
COPY bin/create-user.mjs bin/reset-user-password.mjs bin/set-user-model.mjs bin/suspend-user.mjs bin/publish-gadget-firmware.mjs bin/support-card.mjs bin/voice-replay.mjs ./bin/
RUN mkdir -p /data && chown node:node /data
ARG PA_VERSION=dev
ARG PA_API=
ARG PA_API_MIN=
ARG PA_SANDBOX_PROTOCOL_MIN=
ARG PA_SANDBOX_PROTOCOL_MAX=
LABEL ai.pa.component="control" ai.pa.version="${PA_VERSION}" \
  ai.pa.api="${PA_API}" ai.pa.api.min="${PA_API_MIN}" \
  ai.pa.sandbox-protocol.min="${PA_SANDBOX_PROTOCOL_MIN}" ai.pa.sandbox-protocol.max="${PA_SANDBOX_PROTOCOL_MAX}"
# ChatGPT models stay off until the deployment has logged in (compose: PA_COMPOSE_HOST_CODEX=on).
ENV PA_VERSION=${PA_VERSION} PA_DATA_DIR=/data PA_BIND=0.0.0.0 PA_PORT=4992 PA_HOST_CODEX=off PA_HOST_CODEX_HOME=/data/codex-home
USER node
VOLUME ["/data"]
EXPOSE 4992 4996
HEALTHCHECK --interval=15s --timeout=8s --start-period=30s --retries=4 \
  CMD node -e "fetch('http://127.0.0.1:4992/healthz').then(r=>r.json()).then(j=>process.exit(j.compatible?0:1),()=>process.exit(1))"
CMD ["node", "dist/control/index.js"]
