#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
project=$(cd .. && pwd)
output="$project/dist/native"
mkdir -p "$output"
stage=$(mktemp -d "$output/.package.XXXXXX")
trap 'rm -rf "$stage"' EXIT
app='原型行为分析-Native.app'
zip='原型行为分析-Native-macOS-arm64.zip'
bundle="$stage/$app/Contents"
swift build -c release --arch arm64 --product NativeStudio
bin=$(swift build -c release --arch arm64 --show-bin-path)
mkdir -p "$bundle/MacOS" "$bundle/Resources/Native"
install -m 755 "$bin/NativeStudio" "$bundle/MacOS/NativeStudio"
strip -x "$bundle/MacOS/NativeStudio"
cp Packaging/Info.plist "$bundle/Info.plist"
cp "$project/ui/icon.icns" "$bundle/Resources/"
ditto --noextattr --norsrc "$project/ui" "$bundle/Resources/ui"
ditto --noextattr --norsrc "$project/mobile-web" "$bundle/Resources/mobile-web"
ditto --noextattr --norsrc Resources "$bundle/Resources/Native"
cp "$project/shared/"{recorder-core,desktop-recorder,desktop-replay}.js "$bundle/Resources/Native/"
codesign --force --deep --sign - "$stage/$app"
codesign --verify --deep --strict "$stage/$app"
(cd "$stage" && ditto -c -k --sequesterRsrc --keepParent "$app" "$zip")
bytes=$(stat -f %z "$stage/$zip")
if (( bytes > 8000000 )); then
  echo "ZIP exceeds the 8 MB limit ($bytes bytes)" >&2
  exit 1
fi
# Keep the last runnable native build until the new app and zip have both verified.
if [[ -e "$output/$app" ]]; then mv "$output/$app" "$stage/previous.app"; fi
if ! mv "$stage/$app" "$output/$app"; then
  if [[ -e "$stage/previous.app" ]]; then mv "$stage/previous.app" "$output/$app"; fi
  exit 1
fi
mv -f "$stage/$zip" "$output/$zip"
echo "$output/$app"
echo "$output/$zip ($bytes bytes)"
