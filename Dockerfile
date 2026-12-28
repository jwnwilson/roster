# Roster as a headless server: the same app the desktop runs, served over HTTP
# and WebSocket by out/main/server.js. No Electron is installed or run here.
#
# Build for both architectures:
#   docker buildx build --platform linux/arm64,linux/amd64 -t roster:dev .
#
# Run with ROSTER_PUBLIC_URL set to the origin the browser uses. The server
# listens beyond loopback, so it refuses to start without that origin.

FROM node:24-bookworm AS build
WORKDIR /src

COPY package.json package-lock.json ./
# Lifecycle scripts are skipped. The postinstall rebuilds the native modules for
# Electron's ABI, which this image never loads; they are rebuilt below for Node.
RUN npm ci --ignore-scripts

COPY . .
RUN npm rebuild better-sqlite3 node-pty \
 && npm run build \
 && npm prune --omit=dev --ignore-scripts

FROM node:24-bookworm-slim
# git: agents work in git worktrees. bash: the terminal's default shell.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# The agent CLIs, pinned to the versions the SDKs in package.json expect. Their
# API keys come from the environment at run time, never from the image.
RUN npm install -g @anthropic-ai/claude-code@2.1.347 @openai/codex@0.160.0 \
 && npm cache clean --force

ENV NODE_ENV=production \
    ROSTER_HOME=/data \
    ROSTER_WEB_HOST=0.0.0.0 \
    ROSTER_WEB_PORT=7878 \
    ROSTER_RENDERER_DIR=/app/out/renderer
WORKDIR /app
COPY --from=build --chown=node:node /src/package.json ./
COPY --from=build --chown=node:node /src/node_modules ./node_modules
COPY --from=build --chown=node:node /src/out ./out
COPY --from=build --chown=node:node /src/resources ./resources
RUN mkdir -p /data && chown node:node /data

USER node
VOLUME ["/data"]
EXPOSE 7878
CMD ["node", "out/main/server.js"]
