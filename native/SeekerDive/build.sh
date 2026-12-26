#!/bin/bash
# Builds "Seeker Dive.app" into native/build/ and signs it ad hoc. `--install` also copies it to ~/Applications.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$(cd "$HERE/.." && pwd)/build"
APP="$OUT/Seeker Dive.app"
VERSION="0.1.0"

cd "$HERE"
swift build -c release
BIN="$(swift build -c release --show-bin-path)/SeekerDive"

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/SeekerDive"

# The app icon is drawn by the app itself (the same robot as the menu bar), so there is no image file to keep in sync.
ICONSET="$(mktemp -d)/AppIcon.iconset"
"$BIN" --write-iconset "$ICONSET"
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/AppIcon.icns"
rm -rf "$(dirname "$ICONSET")"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>dev.seeker.dive</string>
  <key>CFBundleName</key><string>Seeker Dive</string>
  <key>CFBundleDisplayName</key><string>Seeker Dive</string>
  <key>CFBundleExecutable</key><string>SeekerDive</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSMicrophoneUsageDescription</key><string>Seeker Dive listens for spoken instructions only while you have the microphone turned on. Audio is never saved.</string>
  <key>NSSpeechRecognitionUsageDescription</key><string>Seeker Dive turns your spoken instructions into text, on this Mac when supported.</string>
</dict>
</plist>
PLIST

codesign --force --sign - --identifier dev.seeker.dive "$APP"
codesign --verify --verbose=1 "$APP"
echo "Built $APP"

if [[ "${1:-}" == "--install" ]]; then
  mkdir -p "$HOME/Applications"
  rm -rf "$HOME/Applications/Seeker Dive.app"
  cp -R "$APP" "$HOME/Applications/"
  echo "Installed to $HOME/Applications/Seeker Dive.app"
fi
