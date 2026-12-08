#!/usr/bin/env bash
set -euo pipefail

# Keep idle footprint small: VNC/Xvfb only when explicitly enabled for Outlook MFA login.
if [[ "${ENABLE_OUTLOOK_VNC:-false}" =~ ^(1|true|yes|on)$ ]]; then
  echo "[entrypoint] Starting short-lived Xvfb + x11vnc + noVNC for Outlook sign-in"
  export DISPLAY=:99
  Xvfb :99 -screen 0 1280x800x24 >/tmp/xvfb.log 2>&1 &
  # Optional packages may be missing on slim images — best effort.
  if command -v x11vnc >/dev/null 2>&1; then
    x11vnc -display :99 -forever -shared -rfbport "${VNC_PORT:-5900}" -nopw >/tmp/x11vnc.log 2>&1 &
  fi
  if command -v websockify >/dev/null 2>&1; then
    websockify --web=/usr/share/novnc/ "${NOVNC_PORT:-6080}" "localhost:${VNC_PORT:-5900}" >/tmp/novnc.log 2>&1 &
  fi
else
  echo "[entrypoint] Outlook VNC idle (ENABLE_OUTLOOK_VNC not set). Browser stays off until an Outlook run."
fi

exec "$@"
