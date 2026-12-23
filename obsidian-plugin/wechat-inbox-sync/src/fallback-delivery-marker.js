'use strict';
const silence = require('./silence-proof');

const crypto = require('node:crypto');

// A record can have an attachment-only note or an older successful attempt.
// Neither proves that this particular fallback result has been committed.
function fallbackDeliveryId(record) {
  const metadata = record && record.metadata || {};
  const recordId = String(record && (record._id || record.id || record.recordId) || '').trim();
  const jobId = String(metadata.cloudFallbackJobId || '').trim();
  const deliveredNoSpeech = metadata.cloudFallbackStatus === 'no_speech'
    && metadata.cloudFallbackResultKind === 'no_speech'
    && metadata.noSpeechEvidence === 'cloud-confirmed-no-speech'
    && metadata.conversionStatus === 'no_speech' && metadata.transcriptionStatus === 'no_speech'
    && !String(metadata.transcription || '').trim() && !metadata.transcriptionError && !metadata.conversionError
    && /^[a-f0-9]{64}$/.test(metadata.cloudFallbackDeliveryKey || '')
    && metadata.cloudFallbackError?.code === 'TRANSCRIPTION_NO_SPEECH'
    && metadata.cloudFallbackError.retryable === false && !metadata.cloudFallbackRetryable
    && (metadata.platform === 'X'
      ? metadata.cloudFallbackError.stage === 'all-x-videos-verified' && !!String(metadata.markdown || '').trim()
      : silence.evidence.has(metadata.cloudFallbackError.stage) || metadata.cloudFallbackError.stage === 'doubao-20000003');
  if (!recordId || !jobId || !(metadata.cloudFallbackStatus === 'succeeded' || deliveredNoSpeech)) return '';
  return crypto.createHash('sha256').update(JSON.stringify([
    recordId, jobId, String(metadata.cloudFallbackDeliveryKey || ''),
  ])).digest('hex');
}

function fallbackDeliveryMarker(record) {
  const digest = fallbackDeliveryId(record);
  return digest ? `<!-- wechat-inbox-fallback-delivery: ${digest} -->` : '';
}

function hasFallbackDeliveryMarker(markdown, record) {
  const marker = fallbackDeliveryMarker(record);
  return Boolean(marker && String(markdown || '').split(/\r?\n/).some(line => line.trim() === marker));
}

function markFallbackDelivery(markdown, record) {
  const marker = fallbackDeliveryMarker(record);
  if (!marker || hasFallbackDeliveryMarker(markdown, record)) return markdown;
  return `${String(markdown || '').trimEnd()}\n\n${marker}\n`;
}

module.exports = { fallbackDeliveryId, fallbackDeliveryMarker, hasFallbackDeliveryMarker, markFallbackDelivery };
