#!/bin/bash
# Installs the SenseVoice-Small int8 native component for macOS from a package
# delivered by the plugin's authorized domestic component source. It never
# downloads from GitHub.
set -euo pipefail

INSTALL_ROOT=""
SOURCE_DIR=""
ZIP_URL=""
ZIP_PATH=""
ZIP_SHA256=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --install-root) INSTALL_ROOT="${2:-}"; shift 2 ;;
    --source-dir) SOURCE_DIR="${2:-}"; shift 2 ;;
    --zip-url) ZIP_URL="${2:-}"; shift 2 ;;
    --zip-path) ZIP_PATH="${2:-}"; shift 2 ;;
    --zip-sha256) ZIP_SHA256="${2:-}"; shift 2 ;;
    *) shift ;;
  esac
done

if [ -z "$INSTALL_ROOT" ]; then
  echo "install-sensevoice-native.sh: --install-root is required" >&2
  exit 64
fi

mkdir -p "$INSTALL_ROOT"
INSTALL_ROOT="$(cd "$INSTALL_ROOT" && pwd)"
NATIVE_ROOT="$INSTALL_ROOT/sensevoice-native"
BIN_DIR="$NATIVE_ROOT/bin"
LIB_DIR="$NATIVE_ROOT/lib"
MODEL_DIR="$NATIVE_ROOT/models/sensevoice"
VAD_PATH="$NATIVE_ROOT/models/silero_vad.onnx"
EXE="$BIN_DIR/sherpa-onnx-vad-with-offline-asr"
MODEL="$MODEL_DIR/model.int8.onnx"
TOKENS="$MODEL_DIR/tokens.txt"

native_ready() {
  [ -x "$EXE" ] && [ -f "$MODEL" ] && [ -f "$TOKENS" ] && [ -f "$VAD_PATH" ] || return 1
  DYLD_LIBRARY_PATH="$LIB_DIR:$BIN_DIR" "$EXE" --help >/dev/null 2>&1
}

if native_ready; then
  echo "SenseVoice native component is already installed."
  echo "SENSEVOICE_INSTALL_OK"
  exit 0
fi

CACHE_ROOT="${TMPDIR:-/tmp}/wechat-inbox-sensevoice-install"
mkdir -p "$CACHE_ROOT"
STAGING="$CACHE_ROOT/extract-$$"
rm -rf "$STAGING"
mkdir -p "$STAGING"

cleanup() {
  rm -rf "$STAGING"
}
trap cleanup EXIT

ZIP_FILE=""
if [ -n "$ZIP_PATH" ] && [ -f "$ZIP_PATH" ]; then
  ZIP_FILE="$ZIP_PATH"
elif [ -n "$ZIP_URL" ]; then
  ZIP_FILE="$CACHE_ROOT/sensevoice-native-macos.zip"
  echo "Downloading SenseVoice component package..."
  curl -L --fail --retry 2 --connect-timeout 30 -C - -o "$ZIP_FILE" "$ZIP_URL"
else
  echo "No authorized SenseVoice component package was provided." >&2
  exit 1
fi

if [ -n "$ZIP_SHA256" ]; then
  ACTUAL_SHA="$(shasum -a 256 "$ZIP_FILE" | awk '{print $1}')"
  if [ "$ACTUAL_SHA" != "$(printf '%s' "$ZIP_SHA256" | tr 'A-Z' 'a-z')" ]; then
    echo "SenseVoice component package SHA256 mismatch." >&2
    exit 1
  fi
fi

unzip -q -o "$ZIP_FILE" -d "$STAGING"
rm -rf "$NATIVE_ROOT"
mkdir -p "$NATIVE_ROOT"
cp -R "$STAGING"/. "$NATIVE_ROOT"/

if [ -n "$SOURCE_DIR" ]; then
  for name in transcribe-sensevoice.sh; do
    if [ -f "$SOURCE_DIR/$name" ]; then
      cp "$SOURCE_DIR/$name" "$INSTALL_ROOT/$name"
    fi
  done
fi

TRANSCRIBE="$INSTALL_ROOT/transcribe.sh"
WHISPER_WRAPPER="$INSTALL_ROOT/transcribe-whisper.sh"
SENSE_WRAPPER="$INSTALL_ROOT/transcribe-sensevoice.sh"
if [ -f "$TRANSCRIBE" ] && [ ! -f "$WHISPER_WRAPPER" ]; then
  cp "$TRANSCRIBE" "$WHISPER_WRAPPER"
fi
if [ -f "$SENSE_WRAPPER" ]; then
  cp "$SENSE_WRAPPER" "$TRANSCRIBE"
fi

chmod +x "$INSTALL_ROOT/transcribe.sh" 2>/dev/null || true
chmod +x "$INSTALL_ROOT/transcribe-sensevoice.sh" 2>/dev/null || true
chmod +x "$INSTALL_ROOT/transcribe-whisper.sh" 2>/dev/null || true
chmod +x "$EXE" 2>/dev/null || true
chmod +x "$LIB_DIR"/*.dylib 2>/dev/null || true
# curl/Node downloads normally carry no quarantine flag; clear it if present.
xattr -dr com.apple.quarantine "$NATIVE_ROOT" 2>/dev/null || true

if ! native_ready; then
  echo "Installed SenseVoice native component did not start." >&2
  exit 1
fi

for pair in "$MODEL:100000000:SenseVoice model" "$TOKENS:10000:SenseVoice tokens" "$VAD_PATH:500000:Silero VAD"; do
  path="${pair%%:*}"; rest="${pair#*:}"; min="${rest%%:*}"; label="${rest#*:}"
  if [ ! -f "$path" ] || [ "$(wc -c < "$path" | tr -d ' ')" -lt "$min" ]; then
    echo "$label is missing or incomplete: $path" >&2
    exit 1
  fi
done

INSTALLED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
cat > "$INSTALL_ROOT/sensevoice-install-state.json" <<EOF
{"schema":1,"engine":"sensevoice-native","runtime":"sherpa-onnx-v2.0.3","model":"sensevoice-zh-en-ja-ko-yue-int8-2024-07-17","installedAt":"$INSTALLED_AT","exe":"$EXE","modelPath":"$MODEL","tokensPath":"$TOKENS","vadPath":"$VAD_PATH"}
EOF

echo "SenseVoice native component installed to $NATIVE_ROOT"
echo "SENSEVOICE_INSTALL_OK"
