#!/bin/sh
# Prepare generated assets that are not committed (binary files cannot ride
# the repo snapshot push): app icon, bundled rule-sets, and the web UI.
# Run from anywhere; CI runs this after `npm run build`.
set -eu
repo=$(cd "$(dirname "$0")/../.." && pwd)

# App icon: decode the Android client's cat-girl icon (base64 text).
base64 -d < "$repo/android/app/icon/ic_catgirl.png.b64" \
  > "$repo/ios/App/Assets.xcassets/AppIcon.appiconset/AppIcon.png"
# Source icon is 512px; the marketing slot wants 1024 (sips ships with macOS).
if command -v sips >/dev/null 2>&1; then
  sips -z 1024 1024 "$repo/ios/App/Assets.xcassets/AppIcon.appiconset/AppIcon.png" >/dev/null
fi

# Bundled rule-sets for the extension.
python3 "$repo/ios/scripts/extract-rulesets.py"

# Web UI: copy dist/ into the app bundle resources.
if [ -d "$repo/dist" ]; then
  mkdir -p "$repo/ios/App/www"
  # Keep .gitkeep so the folder exists in fresh checkouts.
  find "$repo/ios/App/www" -mindepth 1 ! -name .gitkeep -exec rm -rf {} +
  cp -R "$repo/dist/." "$repo/ios/App/www/"
else
  echo "warning: $repo/dist not found; run npm run build first" >&2
fi
echo "assets prepared"
