'use strict';

const crypto = require('crypto');

function cloudFallbackRecordSourceFingerprint(record) {
  const metadata = record && record.metadata || {};
  return crypto.createHash('sha256').update(JSON.stringify([
    record && record.type || '', record && record.content || '', record && record.fileID || '',
    metadata.url || '', metadata.originalUrl || '', metadata.fileID || '',
  ])).digest('hex');
}

const CONNECTION_TICKET_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CONNECTION_TICKET_PAYLOAD_LENGTH = 12;
const CONNECTION_TICKET_PATTERN = new RegExp(
  `^CNT[${CONNECTION_TICKET_ALPHABET}]{${CONNECTION_TICKET_PAYLOAD_LENGTH}}$`,
);

const TERMINAL_CLOUD_FALLBACK_STATUSES = new Set([
  'succeeded',
  'no_speech',
  'needs_action',
  'cancelled',
  // The note is written locally and the cloud copy has been released. The
  // status only appears while an acknowledgement is being reconciled.
  'acknowledged',
]);

const CLOUD_FALLBACK_STATUSES = new Set([
  'queued',
  'acquiring',
  'transcribing',
  'submitting',
  'submission_unknown',
  ...TERMINAL_CLOUD_FALLBACK_STATUSES,
]);

function normalizeConnectionTicket(value) {
  const compact = String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '');
  if (!CONNECTION_TICKET_PATTERN.test(compact)) return '';
  const payload = compact.slice(3);
  return `CNT-${payload.slice(0, 4)}-${payload.slice(4, 8)}-${payload.slice(8, 12)}`;
}

function isConnectionTicket(value) {
  return Boolean(normalizeConnectionTicket(value));
}

function normalizeCloudFallbackStatus(value) {
  const status = String(value || '').trim().toLowerCase();
  return CLOUD_FALLBACK_STATUSES.has(status) ? status : 'failed';
}

function normalizeCloudFallbackError(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const code = String(value.code || '').trim().slice(0, 120);
  const message = String(value.message || '').trim().slice(0, 2000);
  if (!code && !message) return null;
  return {
    ...(code ? { code } : {}),
    ...(message ? { message } : {}),
    ...(typeof value.retryable === 'boolean' ? { retryable: value.retryable } : {}),
    ...(String(value.stage || '').trim() ? { stage: String(value.stage).trim().slice(0, 80) } : {}),
  };
}

function normalizeCloudFallbackRecordSnapshot(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const metadata = value.metadata && typeof value.metadata === 'object' && !Array.isArray(value.metadata)
    ? { ...value.metadata }
    : {};
  // A local snapshot is only used to finish a record whose server lease is
  // still active. Never persist transport credentials with that recovery
  // snapshot, even if an older resolver put them in record metadata.
  delete metadata.cookie;
  delete metadata.cookies;
  delete metadata.authorization;
  delete metadata.headers;
  delete metadata.proxy;
  const snapshot = {
    ...(String(value.id || '').trim() ? { id: String(value.id).trim().slice(0, 180) } : {}),
    ...(String(value._id || '').trim() ? { _id: String(value._id).trim().slice(0, 180) } : {}),
    ...(String(value.recordId || value.syncRecordId || '').trim()
      ? { recordId: String(value.recordId || value.syncRecordId).trim().slice(0, 180) }
      : {}),
    ...(String(value.type || '').trim() ? { type: String(value.type).trim().slice(0, 80) } : {}),
    ...(String(value.fileID || '').trim() ? { fileID: String(value.fileID).trim().slice(0, 512) } : {}),
    ...(String(value.content || '').trim() ? { content: String(value.content).slice(0, 240000) } : {}),
    ...(String(value.title || '').trim() ? { title: String(value.title).trim().slice(0, 2000) } : {}),
    ...(String(value.description || '').trim() ? { description: String(value.description).trim().slice(0, 12000) } : {}),
    ...(String(value.createdAt || '').trim() ? { createdAt: String(value.createdAt).trim().slice(0, 80) } : {}),
    ...(String(value.uploadedAt || '').trim() ? { uploadedAt: String(value.uploadedAt).trim().slice(0, 80) } : {}),
    ...(String(value.source || '').trim() ? { source: String(value.source).trim().slice(0, 120) } : {}),
    ...(String(value.platform || '').trim() ? { platform: String(value.platform).trim().slice(0, 120) } : {}),
    ...(Number.isFinite(Number(value.retryCount))
      ? { retryCount: Math.max(0, Math.floor(Number(value.retryCount))) }
      : {}),
    metadata,
  };
  try {
    if (Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > 320000) return null;
  } catch (_) {
    return null;
  }
  return snapshot;
}

function normalizeCloudFallbackJob(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const jobId = String(value.jobId || value.id || '').trim();
  if (!jobId || jobId.length > 180) return null;
  const sourceType = String(value.sourceType || '').trim().toLowerCase();
  if (!['uploaded_file', ...CLOUD_FALLBACK_URL_SOURCE_TYPES].includes(sourceType)) return null;
  const status = normalizeCloudFallbackStatus(value.status);
  const recordId = String(value.recordId || value.syncRecordId || '').trim().slice(0, 180);
  const sourceUrl = String(value.sourceUrl || value.url || '').trim().slice(0, 4096);
  const fileID = String(value.fileID || value.audioFileID || value.fileId || '').trim().slice(0, 512);
  const transcription = String(value.transcription || '').trim();
  if (transcription.length > 2 * 1024 * 1024 || String(value.content?.markdown || '').length > 1024 * 1024) {
    // A malformed cached result must not break settings startup for other
    // records. Leave the identity discoverable, but never write a prefix.
    return normalizeCloudFallbackJob({ ...value, transcription: '', content: null });
  }
  const content = normalizeCloudFallbackContent(value.content);
  const recordSnapshot = normalizeCloudFallbackRecordSnapshot(value.recordSnapshot);
  return {
    jobId,
    recordId,
    sourceType,
    bindingFingerprint: String(value.bindingFingerprint || '').trim().slice(0, 80),
    clientId: String(value.clientId || '').trim().slice(0, 180),
    sourceFingerprint: String(value.sourceFingerprint || '').trim().slice(0, 80),
    ...(value.deliveryKey ? {
      deliveryKey: String(value.deliveryKey).trim().slice(0, 64),
      recordSourceFingerprint: String(value.recordSourceFingerprint || '').trim().slice(0, 64),
    } : {}),
    ...(sourceUrl ? { sourceUrl } : {}),
    ...(fileID ? { fileID } : {}),
    status,
    stage: String(value.stage || '').trim().slice(0, 100),
    progress: Number.isFinite(Number(value.progress))
      ? Math.max(0, Math.min(100, Number(value.progress)))
      : 0,
    attemptId: String(value.attemptId || '').trim().slice(0, 180),
    ...(String(value.syncAttemptId || '').trim() ? { syncAttemptId: String(value.syncAttemptId).trim().slice(0, 180) } : {}),
    ...(String(value.syncLeaseUntil || '').trim() ? { syncLeaseUntil: String(value.syncLeaseUntil).trim().slice(0, 80) } : {}),
    provider: String(value.provider || '').trim().slice(0, 120),
    providerRequestId: String(value.providerRequestId || '').trim().slice(0, 180),
    ...(transcription ? { transcription } : {}),
    ...(content ? { content } : {}),
    ...(status === 'no_speech' && value.error?.stage === 'doubao-20000003'
      && value.backend === 'doubao' && value.phase === 'asr' && value.mediaReady === true
      && value.mediaFormat === 'mp3' && Number.isSafeInteger(value.mediaSize) && value.mediaSize > 0
      ? { backend:'doubao', phase:'asr', mediaReady:true, mediaSize:value.mediaSize, mediaFormat:'mp3' } : {}),
    error: normalizeCloudFallbackError(value.error),
    clientRequestId: String(value.clientRequestId || value.idempotencyKey || '').trim().slice(0, 240),
    createdAt: String(value.createdAt || '').trim(),
    updatedAt: String(value.updatedAt || '').trim(),
    completedAt: String(value.completedAt || '').trim(),
    ...(typeof value.expiresAt === 'string' && Number.isFinite(Date.parse(value.expiresAt))
      ? { expiresAt: new Date(value.expiresAt).toISOString() } : {}),
    retryCount: Math.max(0, Number(value.retryCount) || 0),
    ...(Number.isFinite(Number(value.recordRetryCount))
      ? { recordRetryCount: Math.max(0, Math.floor(Number(value.recordRetryCount))) }
      : {}),
    retryable: value.retryable === true,
    ...(recordSnapshot ? { recordSnapshot } : {}),
  };
}

function normalizeCloudFallbackJobs(value, { forDelivery = false, previous = [] } = {}) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const normalized = value.map(normalizeCloudFallbackJob).filter((job) => {
    if (!job) return false;
    // A server job ID is only unique within its owner/client/record/source
    // scope. Keep same-ID jobs from different bindings so polling cannot
    // accidentally reuse one account's terminal result for another.
    const sourceIdentity = job.sourceFingerprint
      || [job.sourceType, job.sourceUrl || job.fileID || ''].join(':');
    const identity = [
      job.jobId,
      job.bindingFingerprint,
      job.clientId,
      job.recordId,
      sourceIdentity,
    ].join('\u001f');
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
  const pending = normalized.filter((job) => isCloudFallbackPendingStatus(job.status)
    || (job.status === 'failed' && job.retryable === true));
  const terminal = normalized.filter(isCloudFallbackJobTerminal);
  // The recovery scan already has a page budget. Its delivery candidates must
  // survive until scope, source, generation and lease checks have run.
  const historyLimit = 100;
  if (forDelivery || terminal.length <= historyLimit) return [...pending, ...terminal];

  // Limit only stored history. Keep outstanding results ahead of failures,
  // preferring already-held deliveries when the cache cannot fit them all.
  const key = job => JSON.stringify([job.bindingFingerprint, job.clientId, job.jobId,
    job.recordId, job.recordRetryCount, job.deliveryKey, job.sourceFingerprint]);
  const isResult = job => job?.status === 'succeeded' || job?.status === 'no_speech';
  const held = new Set(Array.isArray(previous) ? previous.filter(isResult).map(key) : []);
  const history = [], incoming = [], retained = [];
  for (const job of terminal) {
    if (!isResult(job)) history.push(job);
    else if (held.has(key(job))) retained.push(job);
    else incoming.push(job);
  }
  const keep = new Set([...history, ...incoming, ...retained].slice(-historyLimit));
  return [...pending, ...terminal.filter(job => keep.has(job))];
}

function isCloudFallbackTerminalStatus(value) {
  return TERMINAL_CLOUD_FALLBACK_STATUSES.has(String(value || '').trim().toLowerCase());
}

function isCloudFallbackPendingStatus(value) {
  const status = String(value || '').trim().toLowerCase();
  return CLOUD_FALLBACK_STATUSES.has(status) && !TERMINAL_CLOUD_FALLBACK_STATUSES.has(status);
}

function isCloudFallbackJobTerminal(value) {
  const job = value && typeof value === 'object' ? value : { status: value };
  const status = String(job.status || '').trim().toLowerCase();
  return isCloudFallbackTerminalStatus(status)
    || (status === 'failed' && job.retryable !== true);
}

function isCloudFallbackJobPending(value) {
  const job = value && typeof value === 'object' ? value : { status: value };
  const status = String(job.status || '').trim().toLowerCase();
  return isCloudFallbackPendingStatus(status)
    || (status === 'failed' && job.retryable === true);
}

function sameCloudFallbackDelivery(a, b) {
  if (!a || !b || a.recordId !== b.recordId || a.clientId !== b.clientId
    || a.bindingFingerprint !== b.bindingFingerprint
    || Number(a.recordRetryCount || 0) !== Number(b.recordRetryCount || 0)) return false;
  if (a.deliveryKey || b.deliveryKey) return Boolean(a.deliveryKey && a.deliveryKey === b.deliveryKey);
  // Old jobs may only be combined when their media identity is known. Never
  // treat merely sharing a record ID as proof of matching transcripts.
  return Boolean(a.sourceFingerprint && a.sourceFingerprint === b.sourceFingerprint && a.sourceType === b.sourceType);
}

function selectCloudFallbackDelivery(jobs, record) {
  const candidates = jobs.filter(job => job.recordId === String(record?._id || record?.id || record?.recordId || job.recordId)
    && Number(job.recordRetryCount || 0) === Number(record?.retryCount || 0));
  const timestamp = job => Date.parse(job?.updatedAt || job?.createdAt || '') || 0;
  const anchorId = record?.metadata?.cloudFallbackJobId;
  const anchor = candidates.find(job => job.jobId === anchorId)
    || candidates.slice().sort((a, b) => timestamp(b) - timestamp(a))[0];
  if (!anchor) return null;
  const equivalent = candidates.filter(job => job.jobId === anchor.jobId || sameCloudFallbackDelivery(job, anchor));
  return equivalent.find(job => job.status === 'succeeded' && String(job.transcription || '').trim())
    || equivalent.find(job => job.status === 'succeeded' && job.content)
    || (anchor.status === 'no_speech' && equivalent.find(job => job.status === 'succeeded'))
    || equivalent.find(isCloudFallbackJobPending) || anchor;
}

// A pending acknowledgement records the user's intent to release a finished
// cloud job. It is persisted before the request so an offline or interrupted
// sync retries the release instead of leaking the stored transcription.
function normalizeCloudFallbackAck(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const jobId = String(value.jobId || value.id || '').trim();
  const bindingFingerprint = String(value.bindingFingerprint || '').trim();
  const clientId = String(value.clientId || '').trim();
  if (!jobId || jobId.length > 180 || !bindingFingerprint || !clientId) return null;
  return {
    jobId,
    bindingFingerprint: bindingFingerprint.slice(0, 80),
    clientId: clientId.slice(0, 180),
    recordId: String(value.recordId || '').trim().slice(0, 180),
    queuedAt: String(value.queuedAt || '').trim().slice(0, 80),
    attempts: Math.max(0, Math.floor(Number(value.attempts) || 0)),
  };
}

function normalizeCloudFallbackAcks(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  return value.map(normalizeCloudFallbackAck).filter((ack) => {
    if (!ack) return false;
    const identity = [ack.jobId, ack.bindingFingerprint, ack.clientId].join('\u001f');
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  }).slice(-100);
}

const CLOUD_FALLBACK_URL_SOURCE_TYPES = ['x_url', 'douyin_url', 'xiaohongshu_url', 'wechat_article', 'zhihu_article', 'toutiao_article', 'wechat_channels_url', 'bilibili_url', 'xiaoyuzhou_url'];
const MAX_CLOUD_FALLBACK_CONTENT_MARKDOWN = 1024 * 1024;
const MAX_CLOUD_FALLBACK_CONTENT_IMAGES = 60;
const MAX_CLOUD_FALLBACK_CONTENT_TAGS = 40;

function normalizeCloudFallbackSourceType(value) {
  const sourceType = String(value || '').trim().toLowerCase();
  return ['uploaded_file', ...CLOUD_FALLBACK_URL_SOURCE_TYPES].includes(sourceType) ? sourceType : '';
}

function isCloudFallbackUrlSourceType(value) {
  return CLOUD_FALLBACK_URL_SOURCE_TYPES.includes(String(value || '').trim().toLowerCase());
}

// A graphic note has no audio.  The cloud answer for it is the extracted
// article, carried alongside the job so the normal note-building path can
// write it exactly like a locally extracted note.
function normalizeCloudFallbackContent(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const markdown = String(value.markdown || '')
    .replace(/\r\n?/g, '\n')
    .slice(0, MAX_CLOUD_FALLBACK_CONTENT_MARKDOWN)
    .trim();
  const imageUrls = [];
  (Array.isArray(value.imageUrls) ? value.imageUrls : []).forEach((item) => {
    const url = String(item || '').trim();
    if (!/^https?:\/\//i.test(url) || url.length > 4096 || imageUrls.includes(url)) return;
    if (imageUrls.length < MAX_CLOUD_FALLBACK_CONTENT_IMAGES) imageUrls.push(url);
  });
  const tags = [];
  (Array.isArray(value.tags) ? value.tags : []).forEach((item) => {
    const tag = String(item || '').trim().slice(0, 60);
    if (!tag || tags.includes(tag)) return;
    if (tags.length < MAX_CLOUD_FALLBACK_CONTENT_TAGS) tags.push(tag);
  });
  if (!markdown && !imageUrls.length) return null;
  return {
    title: String(value.title || '').trim().slice(0, 300),
    author: String(value.author || '').trim().slice(0, 160),
    ...(Number.isInteger(value.videoCount) && value.videoCount > 0 && value.videoCount <= 8
      && value.noSpeechVideoCount === value.videoCount
      ? {videoCount:value.videoCount, noSpeechVideoCount:value.videoCount} : {}),
    markdown,
    imageUrls,
    tags,
  };
}

function isControlledCloudFallbackFileId(value) {
  const fileID = String(value || '').trim();
  return Boolean(fileID)
    && fileID.length <= 512
    && !/[?&#\s]/.test(fileID)
    && (!/^[a-z][a-z0-9+.-]*:\/\//i.test(fileID) || /^cloud:\/\//i.test(fileID))
    && !/["'<>]/.test(fileID);
}

module.exports = {
  CONNECTION_TICKET_ALPHABET,
  CONNECTION_TICKET_PAYLOAD_LENGTH,
  normalizeConnectionTicket,
  isConnectionTicket,
  normalizeCloudFallbackStatus,
  normalizeCloudFallbackError,
  normalizeCloudFallbackRecordSnapshot,
  normalizeCloudFallbackJob,
  normalizeCloudFallbackJobs,
  normalizeCloudFallbackAck,
  normalizeCloudFallbackAcks,
  isCloudFallbackTerminalStatus,
  isCloudFallbackPendingStatus,
  isCloudFallbackJobTerminal,
  isCloudFallbackJobPending,
  sameCloudFallbackDelivery,
  selectCloudFallbackDelivery,
  cloudFallbackRecordSourceFingerprint,
  normalizeCloudFallbackSourceType,
  isCloudFallbackUrlSourceType,
  normalizeCloudFallbackContent,
  isControlledCloudFallbackFileId,
};
