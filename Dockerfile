# Low-memory personal email agent for CasaOS / Docker home labs.
# Chromium is installed with Playwright but only launched on demand for Outlook.
FROM mcr.microsoft.com/playwright:v1.51.0-jammy

WORKDIR /app

ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=8080 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# Optional noVNC stack for one-time Outlook MFA login (kept stopped unless ENABLE_OUTLOOK_VNC=true)
RUN apt-get update \
 && apt-get install -y --no-install-recommends xvfb x11vnc novnc websockify \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./
RUN npm install --omit=dev && npm cache clean --force

COPY tsconfig.json ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts

RUN npm install --no-save typescript@5.8.2 \
 && npx tsc -p tsconfig.json \
 && npm prune --omit=dev

RUN mkdir -p /data/state /data/browser-profile

COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh /app/scripts/*.sh

VOLUME ["/data"]
EXPOSE 8080 6080 5900

ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "dist/index.js"]
