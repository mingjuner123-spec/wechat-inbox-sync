#!/usr/bin/env python3
"""Local SenseVoice transcription runner.

Produces the same two files as the whisper wrapper:
  <output>.txt            plain transcript text
  <output>.segments.json  { text, segments: [{ startMs, endMs, text, speaker }] }

Audio is normalized by ffmpeg to 16 kHz mono PCM. Silero VAD splits the audio
so SenseVoice never sees one multi-minute utterance. If the VAD model is
missing, the whole file is decoded as a single stream.
"""

import argparse
import json
import os
import subprocess
import sys
import tempfile
import wave

import numpy as np
import sherpa_onnx

SAMPLE_RATE = 16000
VAD_WINDOW = 512
VAD_FEED_SAMPLES = VAD_WINDOW * 4  # ~128 ms per accept_waveform call
PROGRESS_EVERY_SAMPLES = SAMPLE_RATE * 5
# VAD marks the first detected speech frame, which often clips the first
# syllable. Keep a short margin on both sides before decoding.
SEGMENT_PAD_SAMPLES = int(SAMPLE_RATE * 0.24)


def log(message):
    print(message, flush=True)


def decode_audio(ffmpeg, input_path, temp_dir):
    wav_path = os.path.join(temp_dir, "input.wav")
    command = [
        ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
        "-i", input_path, "-vn", "-ac", "1", "-ar", str(SAMPLE_RATE),
        "-sample_fmt", "s16", wav_path,
    ]
    subprocess.run(command, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    return wav_path


def read_wav(path):
    with wave.open(path, "rb") as handle:
        channels = handle.getnchannels()
        rate = handle.getframerate()
        width = handle.getsampwidth()
        frames = handle.getnframes()
        raw = handle.readframes(frames)
    if rate != SAMPLE_RATE:
        raise ValueError(f"expected {SAMPLE_RATE} Hz audio, got {rate} Hz")
    if width == 2:
        samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    elif width == 4:
        samples = np.frombuffer(raw, dtype=np.int32).astype(np.float32) / 2147483648.0
    else:
        raise ValueError(f"unsupported sample width: {width}")
    if channels > 1:
        samples = samples.reshape(-1, channels).mean(axis=1)
    return np.ascontiguousarray(samples, dtype=np.float32)


def build_recognizer(args):
    return sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=args.model,
        tokens=args.tokens,
        num_threads=args.threads,
        language=args.language,
        use_itn=True,
        debug=False,
    )


def build_vad(args):
    config = sherpa_onnx.VadModelConfig()
    config.silero_vad.model = args.vad_model
    config.silero_vad.threshold = 0.5
    config.silero_vad.min_silence_duration = 0.4
    config.silero_vad.min_speech_duration = 0.25
    config.silero_vad.max_speech_duration = 30
    config.silero_vad.window_size = VAD_WINDOW
    config.sample_rate = SAMPLE_RATE
    config.num_threads = args.threads
    return sherpa_onnx.VoiceActivityDetector(config, buffer_size_in_seconds=120)


def decode_chunk(recognizer, samples):
    stream = recognizer.create_stream()
    stream.accept_waveform(SAMPLE_RATE, np.ascontiguousarray(samples, dtype=np.float32))
    recognizer.decode_stream(stream)
    return str(stream.result.text or "").strip()


def take_segment(samples, segment):
    start = max(0, int(segment.start) - SEGMENT_PAD_SAMPLES)
    raw = np.asarray(segment.samples, dtype=np.float32)
    end = min(len(samples), int(segment.start) + raw.size + SEGMENT_PAD_SAMPLES)
    data = np.ascontiguousarray(samples[start:end], dtype=np.float32)
    return start, data


def collect_vad_chunks(samples, vad, on_progress):
    chunks = []
    next_progress = PROGRESS_EVERY_SAMPLES
    for offset in range(0, len(samples), VAD_FEED_SAMPLES):
        vad.accept_waveform(samples[offset:offset + VAD_FEED_SAMPLES])
        while not vad.empty():
            segment = vad.front
            start, data = take_segment(samples, segment)
            vad.pop()
            if data.size:
                chunks.append((start, data))
        if offset >= next_progress:
            next_progress += PROGRESS_EVERY_SAMPLES
            on_progress(min(offset + VAD_FEED_SAMPLES, len(samples)), len(samples))
    vad.flush()
    while not vad.empty():
        segment = vad.front
        start, data = take_segment(samples, segment)
        vad.pop()
        if data.size:
            chunks.append((start, data))
    return chunks


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--language", default="zh")
    parser.add_argument("--model", required=True)
    parser.add_argument("--tokens", required=True)
    parser.add_argument("--vad-model", default="")
    parser.add_argument("--ffmpeg", default="ffmpeg")
    parser.add_argument("--threads", type=int, default=max(1, min(8, os.cpu_count() or 1)))
    args = parser.parse_args()

    output_base = args.output[:-4] if args.output.lower().endswith(".txt") else args.output
    output_txt = output_base + ".txt"
    output_segments = output_base + ".segments.json"

    recognizer = build_recognizer(args)
    with tempfile.TemporaryDirectory(prefix="sensevoice-") as temp_dir:
        wav_path = decode_audio(args.ffmpeg, args.input, temp_dir)
        samples = read_wav(wav_path)

    total_ms = int(len(samples) / SAMPLE_RATE * 1000)
    log(f"audioMs={total_ms}")

    if args.vad_model and os.path.isfile(args.vad_model):
        vad = build_vad(args)
        chunks = collect_vad_chunks(
            samples, vad,
            lambda done, total: log(f"progressA={done}:{total}"),
        )
    else:
        # No VAD model: keep the single stream path so the caller still gets a
        # transcript, but long recordings are known to degrade.
        log("vad=missing")
        chunks = [(0, samples)]

    segments = []
    texts = []
    previous_end_ms = 0
    for index, (start, data) in enumerate(chunks, start=1):
        text = decode_chunk(recognizer, data)
        log(f"progressB={index}:{len(chunks)}")
        if not text:
            continue
        start_ms = int(start / SAMPLE_RATE * 1000)
        end_ms = int((start + len(data)) / SAMPLE_RATE * 1000)
        # Padding makes neighbouring segments overlap; keep timestamps monotonic
        # so downstream gap-based grouping never sees a negative gap.
        start_ms = max(start_ms, previous_end_ms)
        if end_ms < start_ms:
            end_ms = start_ms
        previous_end_ms = end_ms
        segments.append({
            "startMs": start_ms,
            "endMs": end_ms,
            "text": text,
            "speaker": "",
        })
        texts.append(text)

    text = "\n".join(texts).strip()
    os.makedirs(os.path.dirname(output_txt) or ".", exist_ok=True)
    with open(output_txt, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text + ("\n" if text else ""))
    with open(output_segments, "w", encoding="utf-8", newline="\n") as handle:
        json.dump({"text": text, "segments": segments}, handle, ensure_ascii=False)

    if not text:
        log("no_speech=1")
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
