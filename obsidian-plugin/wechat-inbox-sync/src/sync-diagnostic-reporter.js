'use strict';

const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { DETAIL_CODES } = require('./failure-reason-utils');
const { normalizeTechnicalReport, compactTechnicalReport, unavailableTechnicalReport, bytes, UNAVAILABLE_REASONS } = require('./failure-technical-report');

// Local redaction and parsing of pre-upgrade diagnostic formats only.
const MAX_OUTBOX_ITEMS = 100;
const OUTBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BATCH_SIZE = 20;
const MAX_BATCH_BYTES = 256 * 1024;
const MAX_OUTBOX_BYTES = 2 * 1024 * 1024;
const ALLOWED_EVENT_FIELDS = Object.freeze([
  'eventId',
  'attemptId',
  'diagnosticId',
  'syncRecordId',
  'sourceUrl',
  'errorType',
  'stage',
  'pluginVersion',
  'platform',
  'occurredAt',
  'retryCount',
  'outcome',
  'evidenceCodes',
  'errorCode',
  'technicalReport',
]);

const SAFE_OUTCOMES = new Set(['failed']);
const SAFE_STAGES = new Set([
  'upload',
  'fetch',
  'parse',
  'transcribe',
  'ocr',
  'write',
  'sync',
  'auth',
]);
const SAFE_PLATFORMS = new Set(['windows', 'macos', 'linux', 'ios', 'android', 'unknown']);
const SAFE_ERROR_CODES = new Set([
  'AUTH_FAILED',
  'EXTRACTION_FAILED',
  'LOCAL_COMPONENT_UNAVAILABLE',
  'NETWORK_FAILED',
  'NONE',
  'OCR_FAILED',
  'SYNC_FAILED',
  'TRANSCRIPTION_FAILED',
  'WRITE_FAILED',
  'PLUGIN_UPDATE_REQUIRED',
  'PLUGIN_VERSION_MISMATCH',
  'PLUGIN_VERSION_UNSUPPORTED',
]);
const SAFE_ERROR_TYPES = new Set([...SAFE_ERROR_CODES].filter((code) => !code.startsWith('PLUGIN_')));
for (const code of DETAIL_CODES) SAFE_ERROR_CODES.add(code);
const SAFE_EVIDENCE_CODES = new Set([
  'network_timeout',
  'http_status',
  'dns_error',
  'auth_rejected',
  'http_403',
  'http_412',
  'http_5xx',
  'challenge_detected',
  'component_missing',
  'component_version',
  'parser_rejected',
  'asr_no_speech',
  'process_crashed',
  'component_crashed',
  'upgrade_required',
  'write_error',
  'sync_callback',
  'user_retry',
  'trusted_completion',
  'manual_review',
  'no_matching_evidence',
]);

const MAX_SOURCE_LINK_LENGTH = 2048;
const SOURCE_LINK_SECRET_KEY = /(?:^|_)(?:access_key|access_token|authorization|auth|cookie|credential|csrf|nonce|password|secret|session|session_id|sid|signature|sig|token|xsec_source|xsec_token|expires?|expiry|deadline|policy|key_pair_id|hdnts)(?:_|$)/i;
const SOURCE_LINK_MEDIA_PATH = /\.(?:3gp|aac|avi|flac|m4a|m4s|m3u8|mkv|mov|mp2|mp3|mp4|mpeg|mpg|ogg|opus|ts|wav|webm)(?:$|[/?])/i;
const SOURCE_LINK_MEDIA_HOST = /(?:^|[.-])(?:bilivideo|byteimg|cloudfront|douyinvod|fbcdn|googlevideo|pstatp)(?:[.-]|$)/i;

function isPrivateSourceLinkHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host === '::1'
    || /^(?:fc|fd)[0-9a-f]{2}:/i.test(host)
    || /^fe[89ab][0-9a-f]:/i.test(host)
    || /^::ffff:/i.test(host)) return true;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const octets = ipv4.slice(1).map(Number);
  if (octets.some((value) => value > 255)) return true;
  const [first, second] = octets;
  return first === 0 || first === 10 || first === 127 || first === 169 && second === 254
    || first === 172 && second >= 16 && second <= 31
    || first === 192 && second === 168
    || first === 100 && second >= 64 && second <= 127;
}

function isSourceLinkSecretKey(key) {
  const normalized = String(key || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');
  return SOURCE_LINK_SECRET_KEY.test(normalized);
}

function looksLikeEmbeddedCredential(value) {
  return /(?:^|[\s,;&])(?:authorization|bearer|cookie|access[_-]?key|access[_-]?token|credential|password|secret|session|signature|sig|token)\s*=/i.test(String(value || ''));
}

/**
 * Keep one authorized public page/share link for reproducing a failed sync.
 * This is intentionally separate from technical error text: it accepts only
 * http(s) page URLs, removes credential-like query parameters and fragments,
 * and rejects obvious media/CDN URLs. It returns no URL for successful events.
 */
function sanitizeSourceLink(value) {
  const raw = String(value || '').trim();
  if (!raw || raw.length > 32768) return '';
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_) {
    return '';
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return '';
  // Keep the reproducible article identity, not temporary WeChat share credentials.
  if (parsed.hostname === 'mp.weixin.qq.com' && /^\/s(?:\/[^/]+)?$/.test(parsed.pathname)) {
    const normalized = require('./wechat-article-utils').normalizeWechatArticleUrl(parsed.href);
    if (!normalized) return '';
    parsed = new URL(normalized);
  } else if (raw.length > MAX_SOURCE_LINK_LENGTH) return '';
  if (isPrivateSourceLinkHost(parsed.hostname)) return '';
  if (SOURCE_LINK_MEDIA_PATH.test(parsed.pathname) || SOURCE_LINK_MEDIA_HOST.test(parsed.hostname)) return '';
  for (const [key, valuePart] of [...parsed.searchParams.entries()]) {
    if (isSourceLinkSecretKey(key) || looksLikeEmbeddedCredential(valuePart)) parsed.searchParams.delete(key);
  }
  parsed.hash = '';
  const normalized = parsed.toString();
  return normalized.length <= MAX_SOURCE_LINK_LENGTH ? normalized : '';
}

function asFiniteInteger(value, fallback = 0, {min = 0, max = Number.MAX_SAFE_INTEGER} = {}) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(number)));
}

function normalizeSafeId(value, {min = 8, max = 128} = {}) {
  const source = String(value || '').trim();
  return new RegExp(`^[A-Za-z0-9_-]{${min},${max}}$`).test(source) ? source : '';
}

function normalizeRecordId(value) {
  return normalizeSafeId(value, { min: 1, max: 128 });
}

function normalizeTimestamp(value, now = Date.now()) {
  const source = String(value || '').trim();
  const timestamp = source ? new Date(source) : new Date(now);
  return Number.isNaN(timestamp.getTime()) ? new Date(now).toISOString() : timestamp.toISOString();
}

function normalizePluginVersion(value) {
  const source = String(value || '').trim();
  return /^\d{1,3}\.\d{1,3}\.\d{1,3}(?:[-+][A-Za-z0-9.-]+)?$/.test(source)
    ? source.slice(0, 64)
    : 'unknown';
}

function normalizePlatform(value) {
  const source = String(value || '').trim().toLowerCase();
  const aliases = {
    win32: 'windows',
    windows: 'windows',
    darwin: 'macos',
    mac: 'macos',
    macos: 'macos',
    linux: 'linux',
    ios: 'ios',
    android: 'android',
  };
  return aliases[source] || 'unknown';
}

function normalizeOutcome(value) {
  const source = String(value || '').trim().toLowerCase();
  if (source === 'success' || source === 'succeeded') return 'succeeded';
  if (source === 'failure' || source === 'failed') return 'failed';
  return 'failed';
}

function normalizeStage(value) {
  const source = String(value || '').trim().toLowerCase();
  const aliases = {
    fetching: 'fetch',
    processing: 'sync',
    writing: 'write',
    marking: 'sync',
    syncinbox: 'sync',
    finished: 'sync',
  };
  return SAFE_STAGES.has(source) ? source : (aliases[source] || 'sync');
}

function normalizeErrorCode(value, fallback = '') {
  const source = String(value || '').trim().toUpperCase();
  if (SAFE_ERROR_CODES.has(source)) return source;
  return SAFE_ERROR_CODES.has(fallback) ? fallback : '';
}

function normalizeEvidenceCodes(value, outcome, errorCode) {
  const values = Array.isArray(value) ? value : [];
  const result = [];
  for (const item of values) {
    const code = String(item || '').trim().toLowerCase();
    if (!SAFE_EVIDENCE_CODES.has(code) || result.includes(code)) continue;
    result.push(code);
    if (result.length >= 8) break;
  }
  if (outcome === 'succeeded' && !result.includes('sync_callback')) result.unshift('sync_callback');
  if (outcome === 'failed'
    && ['PLUGIN_UPDATE_REQUIRED', 'PLUGIN_VERSION_MISMATCH', 'PLUGIN_VERSION_UNSUPPORTED'].includes(errorCode)
    && !result.includes('upgrade_required')) result.unshift('upgrade_required');
  if (outcome === 'failed' && !result.length) {
    result.push('no_matching_evidence');
  }
  return result.slice(0, 8);
}

function getBindingFingerprint(bindingOrToken) {
  const source = bindingOrToken && typeof bindingOrToken === 'object'
    ? bindingOrToken.bindingFingerprint || bindingOrToken.token
    : bindingOrToken;
  const value = String(source || '').trim();
  if (!value) return '';
  if (/^[a-f0-9]{16,64}$/i.test(value) && (!bindingOrToken || !bindingOrToken.token)) {
    return value.toLowerCase();
  }
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 32);
}

function hashId(prefix, value) {
  return `${prefix}_${crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex').slice(0, 32)}`;
}

function createDiagnosticId({ binding, bindingFingerprint, syncRecordId, attemptId, seed } = {}) {
  const scope = getBindingFingerprint(bindingFingerprint || binding);
  const recordId = normalizeRecordId(syncRecordId);
  // diagnosticId is the incident id. It must remain stable when a server
  // attempt is retried; attemptId belongs in eventId only.
  const value = [scope, recordId].join(':');
  return hashId('diag', value || String(seed || '') || crypto.randomBytes(16).toString('hex'));
}

function buildEventId(input = {}) {
  const normalized = {
    attemptId: normalizeSafeId(input.attemptId),
    diagnosticId: normalizeSafeId(input.diagnosticId),
    syncRecordId: normalizeRecordId(input.syncRecordId),
    outcome: normalizeOutcome(input.outcome),
    errorType: normalizeErrorCode(input.errorType),
    errorCode: normalizeErrorCode(input.errorCode),
    stage: normalizeStage(input.stage),
    retryCount: asFiniteInteger(input.retryCount),
  };
  return hashId('event', JSON.stringify(normalized));
}

function normalizeDiagnosticEvent(input = {}, defaults = {}) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const outcome = normalizeOutcome(source.outcome || defaults.outcome);
  const inputErrorType = normalizeErrorCode(source.errorType || source.errorCode, 'SYNC_FAILED');
  const errorType = outcome === 'failed'
    ? (SAFE_ERROR_TYPES.has(inputErrorType) ? inputErrorType : 'SYNC_FAILED')
    : 'NONE';
  const errorCode = outcome === 'failed'
    ? normalizeErrorCode(source.errorCode || source.errorType, errorType)
    : 'NONE';
  const diagnosticId = normalizeSafeId(source.diagnosticId || defaults.diagnosticId)
    || createDiagnosticId({
      bindingFingerprint: defaults.bindingFingerprint,
      syncRecordId: source.syncRecordId || defaults.syncRecordId,
      attemptId: source.attemptId || defaults.attemptId,
      seed: defaults.seed,
    });
  const eventId = normalizeSafeId(source.eventId || defaults.eventId) || buildEventId({
    ...source,
    attemptId: source.attemptId || defaults.attemptId,
    syncRecordId: source.syncRecordId || defaults.syncRecordId,
    stage: source.stage || defaults.stage,
    retryCount: source.retryCount ?? defaults.retryCount,
    diagnosticId,
    outcome,
    errorType,
    errorCode,
  });
  const event = {
    eventId,
    pluginVersion: normalizePluginVersion(source.pluginVersion || defaults.pluginVersion),
    platform: normalizePlatform(source.platform || defaults.platform),
    occurredAt: normalizeTimestamp(source.occurredAt || defaults.occurredAt, defaults.now || Date.now()),
    retryCount: asFiniteInteger(source.retryCount ?? defaults.retryCount, 0, { min: 0, max: 100 }),
    outcome,
    evidenceCodes: normalizeEvidenceCodes(source.evidenceCodes || defaults.evidenceCodes, outcome, errorCode),
  };
  const attemptId = normalizeSafeId(source.attemptId || defaults.attemptId);
  const syncRecordId = normalizeRecordId(source.syncRecordId || defaults.syncRecordId);
  if (attemptId) event.attemptId = attemptId;
  event.diagnosticId = diagnosticId;
  if (syncRecordId) event.syncRecordId = syncRecordId;
  const stage = normalizeStage(source.stage || defaults.stage);
  event.stage = stage;
  if (outcome === 'failed') {
    event.errorType = errorType;
    event.errorCode = errorCode;
    // Accept the earlier client-side name as an input alias, but serialize one
    // server-facing field so storage, worker projection, and customer summary
    // do not split the source URL across two contracts.
    const sourceUrl = sanitizeSourceLink(
      source.sourceUrl || source.sourceLink || defaults.sourceUrl || defaults.sourceLink,
    );
    if (sourceUrl) event.sourceUrl = sourceUrl;
  } else {
    event.errorType = 'NONE';
  }
  if (Object.prototype.hasOwnProperty.call(source, 'technicalReport')) {
    event.technicalReport = normalizeTechnicalReport(source.technicalReport)
      || unavailableTechnicalReport('read_failed', defaults.now || Date.now());
  }
  // Rebuild by the explicit allowlist so a caller can never smuggle message,
  // title, body, URL, path, token, stack, or internal outbox fields into JSON.
  return ALLOWED_EVENT_FIELDS.reduce((result, key) => {
    if (Object.prototype.hasOwnProperty.call(event, key)) result[key] = event[key];
    return result;
  }, {});
}

function encodeFullTechnicalReport(value) {
  const report = normalizeTechnicalReport(value);
  if (!report) return null;
  try {
    const buffer = zlib.gzipSync(Buffer.from(report.text, 'utf8'));
    return {
      schemaVersion: report.schemaVersion,
      kind: report.kind,
      encoding: 'gzip+base64',
      data: buffer.toString('base64'),
      sha256: crypto.createHash('sha256').update(report.text, 'utf8').digest('hex'),
      capturedAt: report.capturedAt,
      truncated: report.truncated === true,
      originalBytes: report.originalBytes,
      ...(report.unavailableReason ? { unavailableReason: report.unavailableReason } : {}),
    };
  } catch (_) {
    return null;
  }
}
function decodeFullTechnicalReport(value) {
  if (!value || typeof value !== 'object' || value.encoding !== 'gzip+base64' || typeof value.data !== 'string') return null;
  if (value.data.length > 2 * 1024 * 1024 || !/^[A-Za-z0-9+/=]+$/.test(value.data)) return null;
  try {
    const text = zlib.gunzipSync(Buffer.from(value.data, 'base64')).toString('utf8');
    const originalBytesValue = Number(value.originalBytes);
    const originalBytes = Number.isSafeInteger(originalBytesValue) && originalBytesValue >= 0
      ? originalBytesValue
      : bytes(text);
    const report = normalizeTechnicalReport({
      schemaVersion: 1,
      kind: 'sync_failure',
      capturedAt: typeof value.capturedAt === 'string' ? value.capturedAt : new Date().toISOString(),
      text,
      truncated: value.truncated === true,
      originalBytes,
      ...(UNAVAILABLE_REASONS.has(value.unavailableReason) ? { unavailableReason: value.unavailableReason } : {}),
    });
    if (!report) return null;
    if (/^[a-f0-9]{64}$/i.test(String(value.sha256 || ''))
      && crypto.createHash('sha256').update(report.text, 'utf8').digest('hex') !== String(value.sha256).toLowerCase()) return null;
    return report;
  } catch (_) {
    return null;
  }
}
function normalizeOutbox(value, { now = Date.now(), maxItems = MAX_OUTBOX_ITEMS } = {}) {
  const current = Number(now) || Date.now();
  const byId = new Map();
  for (const item of Array.isArray(value) ? value : []) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const bindingFingerprint = getBindingFingerprint(item.bindingFingerprint);
    if (!bindingFingerprint) continue;
    const createdAt = normalizeTimestamp(item.createdAt, current);
    const createdAtMs = Date.parse(createdAt);
    if (!Number.isFinite(createdAtMs) || createdAtMs + OUTBOX_TTL_MS < current) continue;
    const event = normalizeDiagnosticEvent(item.event && typeof item.event === 'object' ? item.event : item, {
      now: current,
    });
    // Success is represented by the normal sync completion acknowledgement,
    // not by a diagnostic event. Drop legacy success entries while loading so
    // they cannot be uploaded after a restart.
    if (!SAFE_OUTCOMES.has(event.outcome)) continue;
    // Cloud aggregates count server-issued attempts. Discard legacy or
    // malformed snapshots without one instead of retrying a fabricated
    // denominator forever after restart.
    if (!event.eventId || !event.attemptId) continue;
    const nextAttemptAt = Math.max(
      current,
      Number.isFinite(Number(item.nextAttemptAt)) ? Number(item.nextAttemptAt) : current,
    );
    const fullEvidence = decodeFullTechnicalReport(item.fullEvidence)
      || normalizeTechnicalReport(item.fullTechnicalReport);
    const normalized = {
      event,
      ...(fullEvidence ? { fullEvidence: encodeFullTechnicalReport(fullEvidence) } : {}),
      bindingFingerprint,
      createdAt,
      nextAttemptAt,
      uploadAttempts: asFiniteInteger(item.uploadAttempts, 0, { min: 0, max: 1000 }),
    };
    const key = `${bindingFingerprint}:${event.eventId}`;
    byId.set(key, normalized);
  }
  const result = [...byId.values()]
    .sort((left, right) => {
      const leftTime = Date.parse(left.createdAt) || 0;
      const rightTime = Date.parse(right.createdAt) || 0;
      return leftTime - rightTime;
    })
    .slice(-Math.max(1, asFiniteInteger(maxItems, MAX_OUTBOX_ITEMS, { min: 1, max: 1000 })));
  const size = () => bytes(JSON.stringify(result));
  while (size() > MAX_OUTBOX_BYTES) {
    const candidate = result.find((item) => {
      const report = item.event.technicalReport;
      return report && report.text.length > 200 && !report.text.includes('"fullReportPending":true');
    });
    if (!candidate) break;
    const fullReport = decodeFullTechnicalReport(candidate.fullEvidence) || candidate.event.technicalReport;
    const compacted = compactTechnicalReport(fullReport, 'outbox_limit');
    if (!compacted) break;
    candidate.fullEvidence = candidate.fullEvidence || encodeFullTechnicalReport(fullReport);
    candidate.event.technicalReport = compacted;
  }
  // Complete evidence is retained for as many recent failures as the local
  // budget allows. If compressed evidence itself fills the budget, evict the
  // oldest entries only after every eligible report has been compacted.
  while (size() > MAX_OUTBOX_BYTES && result.length > 1) {
    const withoutFullEvidence = result.findIndex(item => !item.fullEvidence);
    result.splice(withoutFullEvidence >= 0 ? withoutFullEvidence : 0, 1);
  }
  return result;
}

module.exports = {
  ALLOWED_EVENT_FIELDS,
  MAX_OUTBOX_ITEMS,
  MAX_BATCH_SIZE,
  MAX_BATCH_BYTES,
  MAX_OUTBOX_BYTES,
  OUTBOX_TTL_MS,
  SAFE_ERROR_CODES,
  SAFE_EVIDENCE_CODES,
  buildEventId,
  createDiagnosticId,
  getBindingFingerprint,
  normalizeDiagnosticEvent,
  normalizeOutcome,
  normalizeOutbox,
  normalizePlatform,
  normalizeStage,
  sanitizeSourceUrl: sanitizeSourceLink,
  sanitizeSourceLink,
};
