# Low-memory personal email agent for CasaOS / Docker home labs.
# Chromium is installed with Playwright but only launched on demand for Outlook.
# Base: Ubuntu Jammy + Node 22 (amd64/arm64) with Playwright browsers preinstalled.
FROM mcr.microsoft.com/playwright:v1.51.0-jammy AS build

WORKDIR /app

# Build needs devDependencies (typescript, @types/*). Do not set NODE_ENV=production here.
ENV NODE_ENV=development \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
# Use the local typescript binary — never `npx tsc` (wrong package on npm).
RUN ./node_modules/.bin/tsc -p tsconfig.json \
 && test -f dist/index.js

# -----------------------------------------------------------------------------
FROM mcr.microsoft.com/playwright:v1.51.0-jammy AS final

WORKDIR /app

ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=8080 \
    TZ=America/New_York \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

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
RUN npm ci --omit=dev \
 && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY public ./public
COPY scripts ./scripts
COPY docker/entrypoint.sh /entrypoint.sh

# Stay root: named volumes for /data are root-owned by default on plain Docker;
# switching to pwuser would break writable digest/browser-profile dirs without chown.
RUN chmod +x /entrypoint.sh /app/scripts/*.sh \
 && mkdir -p /data/state /data/browser-profile \
 && test -f /app/dist/index.js \
 && test -f /app/public/index.html

VOLUME ["/data"]
EXPOSE 8080 6080 5900

ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "dist/index.js"]
