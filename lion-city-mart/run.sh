#!/bin/bash
# Starts the dev server with whatever Node is available: system node, or the Node built into VS Code.
cd "$(dirname "$0")"
if command -v node >/dev/null 2>&1; then exec node serve.js "$@"; fi
for app in "/Applications/Visual Studio Code.app" "$HOME/Applications/Visual Studio Code.app" "/Applications/Visual Studio Code - Insiders.app"; do
  for bin in Electron Code "Code - Insiders"; do
    if [ -x "$app/Contents/MacOS/$bin" ]; then ELECTRON_RUN_AS_NODE=1 exec "$app/Contents/MacOS/$bin" serve.js "$@"; fi
  done
done
echo "Could not find node or VS Code. Run: node serve.js" >&2; exit 1
