# Low-memory personal email agent for CasaOS / Docker home labs.
# Chromium is installed with Playwright but only launched on demand for Outlook.
# Base: Ubuntu Jammy (amd64/arm64) with Playwright browsers preinstalled.
FROM mcr.microsoft.com/playwright:v1.51.0-jammy

WORKDIR /app

ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=8080 \
    TZ=America/New_York \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# Build-only: keep apt noninteractive without baking DEBIAN_FRONTEND into the final image ENV.
ARG DEBIAN_FRONTEND=noninteractive

# Optional noVNC stack for one-time Outlook MFA login (kept stopped unless ENABLE_OUTLOOK_VNC=true).
# tzdata is installed explicitly so digest cron uses TZ without interactive tzdata prompts.
# hadolint ignore=DL3008 -- jammy security pocket versions move; pin would break rebuilds
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      tzdata \
      xvfb \
      x11vnc \
      novnc \
      websockify \
 && ln -snf "/usr/share/zoneinfo/${TZ}" /etc/localtime \
 && echo "${TZ}" > /etc/timezone \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
# Skip browser download: the base image already ships Chromium under PLAYWRIGHT_BROWSERS_PATH.
RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --omit=dev \
 && npm cache clean --force

COPY tsconfig.json ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts

RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --no-save --no-fund --no-audit typescript@5.8.2 \
 && npx --yes tsc -p tsconfig.json \
 && npm prune --omit=dev

RUN mkdir -p /data/state /data/browser-profile

COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh /app/scripts/*.sh

VOLUME ["/data"]
EXPOSE 8080 6080 5900

ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "dist/index.js"]
