#!/bin/bash
# macOS launcher: same role as start.cmd on Windows.
cd "$(dirname "$0")" || exit 1

if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 was not found. Install the Xcode Command Line Tools with: xcode-select --install"
  read -r -p "Press Enter to close..."
  exit 1
fi

exec python3 server.py "$@"
