'use strict';
const { hasOnlySoundAnnotations } = require('./readable-content-utils');

const { Converter } = require('opencc-js/t2cn');
const toSimplifiedConverter = Converter({ from: 't', to: 'cn' });

const NO_SPEECH_MESSAGE = '仅识别到音乐/静音标记，未识别到可转写语音。';
const NO_SPEECH_SAVED_MESSAGE = '本次未检测到可转写语音，已保存原内容和链接。';
const RECOGNIZED_NO_SPEECH_EVIDENCE = new Set([
  'cloud-confirmed-no-speech',
  'non-speech-markers',
  'full-decode-and-vad-no-speech-segments',
  'empty-transcript-after-success',
]);

function createNoSpeechTranscriptionError(text) {
  if (!hasOnlySoundAnnotations(text)) return null;
  return Object.assign(new Error(NO_SPEECH_MESSAGE), {
    code: 'TRANSCRIPTION_NO_SPEECH', noSpeechEvidence: 'non-speech-markers',
  });
}

// The engine can finish cleanly on a video with no spoken words and write an
// empty transcript. That is "nothing to transcribe", not a failed run: the
// record must be saved with the no-speech marker instead of being retried as
// a transcription failure (or sent to the cloud fallback lane).
function createEmptyNoSpeechTranscriptionError() {
  return Object.assign(new Error(NO_SPEECH_MESSAGE), {
    code: 'TRANSCRIPTION_NO_SPEECH', noSpeechEvidence: 'empty-transcript-after-success',
  });
}

function isRecognizedNoSpeechMetadata(metadata = {}) {
  return metadata.transcriptionStatus === 'no_speech'
    && metadata.conversionStatus === 'no_speech'
    && RECOGNIZED_NO_SPEECH_EVIDENCE.has(metadata.noSpeechEvidence)
    && !String(metadata.transcription || '').trim()
    && !metadata.transcriptionError && !metadata.conversionError;
}

function toSimplifiedChinese(text) {
  return toSimplifiedConverter(String(text || ''));
}

function dedupeRepeatedTranscriptionLines(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return '';

  const deduped = [];
  let previousLine = '';
  for (const line of lines) {
    if (line === previousLine) {
      continue;
    } else {
      previousLine = line;
    }
    deduped.push(line);
  }
  return deduped.join('\n').trim();
}

function normalizeTranscriptionQualityUnit(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

function getTranscriptionQualityUnits(text) {
  const source = String(text || '').trim();
  if (!source) return [];

  const lines = source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const rawUnits = lines.length >= 3
    ? lines
    : (source.match(/[^。！？!?；;\r\n]+[。！？!?；;]?/g) || lines);
  return rawUnits
    .map(normalizeTranscriptionQualityUnit)
    .filter((unit) => unit.length >= 4);
}

function getTranscriptionQualityIssue(text) {
  const units = getTranscriptionQualityUnits(text);
  if (!units.length) return '';

  const promptLeakPattern = /^(?:请|請)(?:输入|輸入|输出|輸出)(?:简体|簡體)中文$/;
  const promptLeakCount = units.filter((unit) => promptLeakPattern.test(unit)).length;
  if (promptLeakCount >= 2 || (promptLeakCount === 1 && units.length === 1)) {
    return 'prompt-leak';
  }

  const counts = new Map();
  let longestConsecutiveRun = 1;
  let currentRun = 1;
  let previousUnit = '';
  units.forEach((unit) => {
    counts.set(unit, (counts.get(unit) || 0) + 1);
    if (unit === previousUnit) {
      currentRun += 1;
      longestConsecutiveRun = Math.max(longestConsecutiveRun, currentRun);
    } else {
      currentRun = 1;
      previousUnit = unit;
    }
  });

  const maxCount = Math.max(...counts.values());
  const repeatedShare = maxCount / units.length;
  const consecutiveShare = longestConsecutiveRun / units.length;
  if (
    // A normal course can repeat an important sentence across chunks. Only
    // reject a repeat when it dominates the recognised transcription.
    (units.length <= 5 && longestConsecutiveRun >= 3 && consecutiveShare >= 0.6)
    || (longestConsecutiveRun >= 4 && consecutiveShare >= 0.5)
    || (maxCount >= 6 && repeatedShare >= 0.6)
  ) {
    return 'repeated-lines';
  }
  return '';
}

function createTranscriptionQualityError(text, source = '转写') {
  const issue = getTranscriptionQualityIssue(text);
  if (!issue) return null;
  const reason = issue === 'prompt-leak' ? '检测到提示词泄漏' : '检测到重复句循环';
  const error = new Error(`${source}结果质量异常：${reason}，已拒绝当前转写结果。`);
  error.code = 'TRANSCRIPTION_LOW_QUALITY';
  error.qualityIssue = issue;
  return error;
}

function assertUsableTranscription(text, source = '转写') {
  const transcription = toSimplifiedChinese(text).trim();
  if (!transcription) {
    throw new Error(`${source}命令没有返回文本`);
  }
  const qualityError = createTranscriptionQualityError(transcription, source);
  if (qualityError) throw qualityError;
  return transcription;
}

module.exports = {
  NO_SPEECH_MESSAGE,
  NO_SPEECH_SAVED_MESSAGE,
  createNoSpeechTranscriptionError,
  createEmptyNoSpeechTranscriptionError,
  isRecognizedNoSpeechMetadata,
  assertUsableTranscription,
  createTranscriptionQualityError,
  dedupeRepeatedTranscriptionLines,
  getTranscriptionQualityIssue,
  getTranscriptionQualityUnits,
  normalizeTranscriptionQualityUnit,
  toSimplifiedChinese,
};
