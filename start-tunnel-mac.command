#!/bin/bash
# macOS version of start-tunnel.cmd. Needs the macOS build of cloudflared
# (cloudflared.exe in this folder is a Windows executable and does not run on macOS).
cd "$(dirname "$0")" || exit 1

PORT=3000
if [ -f .env ]; then
  line="$(grep -m 1 -E '^PORT=' .env | tr -d '\r')"
  if [ -n "$line" ]; then
    val="${line#PORT=}"
    val="${val%%#*}"
    val="${val//[[:space:]]/}"
    val="${val%\"}"; val="${val#\"}"
    val="${val%\'}"; val="${val#\'}"
    case "$val" in
      ''|*[!0-9]*) ;;
      *) PORT="$val" ;;
    esac
  fi
fi

CF="./cloudflared"
if [ ! -x "$CF" ]; then
  CF="$(command -v cloudflared 2>/dev/null)"
fi
if [ -z "$CF" ] || [ ! -x "$CF" ]; then
  echo "cloudflared was not found."
  echo "Install it once with: brew install cloudflared"
  echo "or download the macOS build from https://github.com/cloudflare/cloudflared/releases"
  echo "(cloudflared.exe in this folder is for Windows only.)"
  read -r -p "Press Enter to close..."
  exit 1
fi

echo "Starting HTTPS tunnel for http://localhost:$PORT ..."
echo "Wait a few seconds, then open the https://....trycloudflare.com URL on your phone."
echo "Keep this window open while practicing. Close it to stop the tunnel."
echo
exec "$CF" tunnel --url "http://localhost:$PORT" --http-host-header "localhost:$PORT"
