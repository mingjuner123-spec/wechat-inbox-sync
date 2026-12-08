#!/bin/bash
# SenseVoice native runner for macOS. The plugin keeps calling transcribe.sh
# with the same --input/--output/--language arguments, so the engine swap stays
# invisible to it. If the native component is unavailable or fails, the
# preserved whisper wrapper is used as the fallback.
SENSEVOICE_ENGINE_VERSION="sensevoice-native-v1"
set -u

ROOT="$(cd "$(dirname "$0")" && pwd)"
NATIVE_ROOT="$ROOT/sensevoice-native"
BIN_DIR="$NATIVE_ROOT/bin"
LIB_DIR="$NATIVE_ROOT/lib"
EXE="$BIN_DIR/sherpa-onnx-vad-with-offline-asr"
VAD="$NATIVE_ROOT/models/silero_vad.onnx"
MODEL_DIR="$NATIVE_ROOT/models/sensevoice"
MODEL="$MODEL_DIR/model.int8.onnx"
TOKENS="$MODEL_DIR/tokens.txt"
WHISPER_WRAPPER="$ROOT/transcribe-whisper.sh"

INPUT=""
OUTPUT=""
LANGUAGE="zh"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --input) INPUT="${2:-}"; shift 2 ;;
    --output) OUTPUT="${2:-}"; shift 2 ;;
    --language) LANGUAGE="${2:-}"; shift 2 ;;
    *) shift ;;
  esac
done
if [ -z "$INPUT" ] || [ -z "$OUTPUT" ]; then
  echo "Usage: transcribe.sh --input <file> --output <file.txt> --language zh|en" >&2
  exit 64
fi
case "$LANGUAGE" in
  zh|en) ;;
  *) LANGUAGE="zh" ;;
esac

OUTPUT_BASE="${OUTPUT%.txt}"

write_engine_state() {
  local engine="$1"
  local fallback="$2"
  local reason="$3"
  {
    printf '{"engine":"%s","fallback":%s,"reason":"%s","at":"%s"}' \
      "$engine" "$fallback" "$reason" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  } > "${OUTPUT_BASE}.engine.json" 2>/dev/null || true
}

install_fallback() {
  local reason="$1"
  if [ ! -f "$WHISPER_WRAPPER" ]; then
    echo "Neither SenseVoice nor whisper wrapper is available. Please reinstall the local ASR component." >&2
    exit 1
  fi
  write_engine_state "whisper" "true" "$reason"
  exec /bin/bash "$WHISPER_WRAPPER" --input "$INPUT" --output "$OUTPUT" --language "$LANGUAGE"
}

FFMPEG="$(find "$ROOT/ffmpeg" -type f -name ffmpeg 2>/dev/null | head -n 1)"
if [ ! -x "$EXE" ] || [ ! -f "$VAD" ] || [ ! -f "$MODEL" ] || [ ! -f "$TOKENS" ] || [ -z "$FFMPEG" ]; then
  install_fallback "native-not-ready"
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/wechat-inbox-sensevoice.XXXXXX")" || install_fallback "temp-dir-failed"
TMP_WAV="$TMP_DIR/input.wav"
TMP_OUT="$TMP_DIR/stdout.txt"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

if ! "$FFMPEG" -hide_banner -loglevel error -y -i "$INPUT" -vn -ac 1 -ar 16000 -sample_fmt s16 "$TMP_WAV"; then
  install_fallback "ffmpeg-failed"
fi

THREADS="$(sysctl -n hw.ncpu 2>/dev/null || echo 4)"
case "$THREADS" in
  ''|*[!0-9]*) THREADS=4 ;;
esac
if [ "$THREADS" -gt 8 ]; then THREADS=8; fi
if [ "$THREADS" -lt 2 ]; then THREADS=2; fi

export DYLD_LIBRARY_PATH="$LIB_DIR:$BIN_DIR${DYLD_LIBRARY_PATH:+:$DYLD_LIBRARY_PATH}"
"$EXE" \
  "--silero-vad-model=$VAD" \
  "--silero-vad-min-silence-duration=0.4" \
  "--silero-vad-max-speech-duration=30" \
  "--tokens=$TOKENS" \
  "--sense-voice-model=$MODEL" \
  "--sense-voice-language=$LANGUAGE" \
  "--sense-voice-use-itn=true" \
  "--num-threads=$THREADS" \
  "$TMP_WAV" > "$TMP_OUT" 2>/dev/null
NATIVE_EXIT=$?
if [ "$NATIVE_EXIT" -ne 0 ]; then
  install_fallback "native-exit-$NATIVE_EXIT"
fi

# Native output lines look like "0.480 -- 3.200: text".
sed -nE 's/^[[:space:]]*([0-9]+([.][0-9]+)?)[[:space:]]*--[[:space:]]*([0-9]+([.][0-9]+)?):[[:space:]]*(.*)$/\1	\3	\5/p' "$TMP_OUT" > "${OUTPUT_BASE}.segments.tsv"
cut -f3- "${OUTPUT_BASE}.segments.tsv" > "$OUTPUT" 2>/dev/null || : > "$OUTPUT"
if [ ! -s "$OUTPUT" ]; then
  rm -f "${OUTPUT_BASE}.segments.tsv"
  write_engine_state "sensevoice" "false" "no-speech"
  exit 2
fi
write_engine_state "sensevoice" "false" ""
exit 0
