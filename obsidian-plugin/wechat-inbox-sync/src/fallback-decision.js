'use strict';

const SUBMISSION_CODES = new Set(['SOURCE_ATTEMPT_CONFLICT', 'RECORD_GENERATION_CONFLICT', 'RECORD_SOURCE_CONFLICT', 'SOURCE_FINGERPRINT_CONFLICT', 'RECORD_NOT_PROCESSABLE',
  'RECORD_NOT_FOUND', 'RECORD_NOT_PENDING', 'FALLBACK_ELIGIBILITY_UNAVAILABLE', 'PRO_REQUIRED',
  'DELIVERY_CAPACITY', 'IDEMPOTENCY_CONFLICT', 'FALLBACK_LEGACY_RECONCILIATION_REQUIRED', 'CLOUD_FALLBACK_SOURCE_INVALID']);
const DAILY_LIMIT = 'FALLBACK_DAILY_LIMIT';
const DAILY_MESSAGE = '这条内容超出上传当天的云端兜底限额，不会自动再次提交。仍可在本地处理和同步。';
function dailyLimitGate(error) {
  return error?.code === DAILY_LIMIT
    ? { gateCode: DAILY_LIMIT, gateStage: 'eligibility', gateMessage: DAILY_MESSAGE }
    : null;
}
const GATE_CODES = new Set([...SUBMISSION_CODES, DAILY_LIMIT, 'CLOUD_FALLBACK_DISABLED', 'CLOUD_FALLBACK_BINDING_REQUIRED',
  'LOCAL_TRANSCRIPTION_MEMBERSHIP_REQUIRED', 'LOCAL_COMPONENT_SETUP_REQUIRED',
  'DOUYIN_LOGIN_REQUIRED', 'DOUYIN_RESOLVER_NOT_INSTALLED', 'SOURCE_UNAVAILABLE',
  'XIAOHONGSHU_LINK_UNAVAILABLE', 'XIAOHONGSHU_LEGACY_HANDOFF_UNSUPPORTED',
  'XIAOHONGSHU_RESPONSE_NOT_RETRIABLE']);
const GATE_STAGES = new Set(['eligibility', 'source', 'compatibility', 'submission']);
const TERMINAL_CODES = new Set([
  'CHANNELS_RESOLVE_NO_MEDIA', 'OPERATOR_WECHAT_ARTICLE_EMPTY', 'OPERATOR_WECHAT_ARTICLE_CAPTCHA',
  'OPERATOR_MEDIA_ACQUIRE_EMPTY', 'OPERATOR_MEDIA_RESOLUTION_EMPTY', 'CLOUD_MEDIA_UPLOAD_TIMEOUT',
  'CLOUD_MEDIA_UPLOAD_FAILED', 'CLOUD_MEDIA_UPLOAD_WINDOW_EXPIRED', 'OPERATOR_DOUBAO_ACCESS_DENIED',
  'OPERATOR_ASR_EMPTY', 'OPERATOR_NODE_FAILED', 'CLOUD_FALLBACK_EXPIRED', 'CLOUD_FALLBACK_DISPATCH_RETIRED',
  'OPERATOR_TOUTIAO_LOGIN_REQUIRED', 'OPERATOR_TOUTIAO_FETCH_FAILED', 'OPERATOR_CHANNELS_MEDIA_EMPTY',
  'EXCEED_MAX_PAYLOAD_SIZE',
]);
function sanitizeFallbackDecision(value) {
  if (value?.status === 'failed') {
    const jobId = typeof value.jobId === 'string' && /^cfb_[a-f0-9]{32}$/.test(value.jobId) ? value.jobId : '';
    if (!jobId && !TERMINAL_CODES.has(value.code)) return null;
    return {
      status: 'failed',
      code: TERMINAL_CODES.has(value.code) ? value.code : 'OPERATOR_NODE_FAILED',
      stage: ['acquiring', 'upload', 'transcribing'].includes(value.stage) ? value.stage : 'unknown',
      ...(jobId ? { jobId } : {}),
      ...(jobId && Number.isSafeInteger(value.recordRetryCount) && value.recordRetryCount >= 0
        ? { recordRetryCount: value.recordRetryCount } : {}),
    };
  }
  if (!value || value.status !== 'not_submitted') return null;
  const code = GATE_CODES.has(value.code) ? value.code : 'CLOUD_FALLBACK_SUBMIT_FAILED';
  const stage = GATE_STAGES.has(value.stage) ? value.stage : code === 'CLOUD_FALLBACK_SUBMIT_FAILED' ? 'submission' : 'eligibility';
  return { status: 'not_submitted', code, stage };
}
function attachFallbackDecision(error, decision) {
  if (!error || !decision || !decision.gateMessage) return error;
  error.diagnostic = { ...(error.diagnostic || {}), cloudFallback: sanitizeFallbackDecision({
    status: 'not_submitted', code: decision.gateCode, stage: decision.gateStage,
  }) };
  error.cloudFallbackGateMessage = decision.gateMessage;
  // The caller already redacts the error for display and diagnostics.
  error.message = [error.message, decision.gateMessage].filter(Boolean).join('；');
  return error;
}
function submissionGate(error) {
  return dailyLimitGate(error) || {
    gateCode: SUBMISSION_CODES.has(error?.code) ? error.code : 'CLOUD_FALLBACK_SUBMIT_FAILED',
    gateStage: 'submission', gateMessage: '云端兜底未接收任务，请查看同步历史中的具体原因。',
  };
}
function attachFallbackSubmissionFailure(error, submissionError) {
  const limit = dailyLimitGate(submissionError);
  if (limit) {
    if (error?.diagnostic?.cloudFallback?.code === DAILY_LIMIT) return error;
    return attachFallbackDecision(error, limit);
  }
  const code = SUBMISSION_CODES.has(submissionError && submissionError.code)
    ? submissionError.code : 'CLOUD_FALLBACK_SUBMIT_FAILED';
  const message = code === 'SOURCE_ATTEMPT_CONFLICT' || code === 'RECORD_GENERATION_CONFLICT'
    ? '云端兜底未提交：本次处理标识已变化，请刷新同步状态后再试。'
    : '云端兜底提交被拒绝，请查看同步历史中的具体原因。';
  return attachFallbackDecision(error, { gateCode: code, gateStage: 'submission', gateMessage: message });
}

const crypto = require('crypto');
const endpoint = base => crypto.createHash('sha256').update(String(base || '')).digest('hex');
const digest = s => /^[a-f0-9]{64}$/.test(s || '');
const attempt = s => /^[A-Za-z0-9_-]{8,128}$/.test(s || '');
const reasons = new Set(['WAITING', 'NETWORK', 'TIMEOUT', 'RATE_LIMIT', 'SERVICE', 'RESPONSE', 'GATE', 'SOURCE']);
const watchdog = signal => signal?.aborted && signal.reason?.code === 'RECORD_PROCESSING_TIMEOUT';
const timedOut = error => ['RECORD_PROCESSING_TIMEOUT', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'TRANSCRIPTION_TIMEOUT'].includes(error?.code)
  || error?.name === 'TimeoutError' || (!error?.code && /timeout|timed out|超时/i.test(error?.message || ''));

function excluded(error) {
  return Boolean(error?.linkExpired || error?.channelsTerminal || error?.transcriptionSetupRequired || error?.partialSaved
    || /(?:^|_)(?:UNSUPPORTED|NOT_SUPPORTED|NO_SPEECH|TOO_LARGE|CANCELLED)$/.test(error?.code || '')
    || ['TRANSCRIPTION_PENDING', 'LOCAL_ASR_BUSY', 'TRANSCRIPTION_LOW_QUALITY', 'LOCAL_COMPONENT_SETUP_REQUIRED',
      'XIAOHONGSHU_SHARE_TOKEN_MISSING', 'XIAOHONGSHU_LINK_UNAVAILABLE', 'XIAOHONGSHU_REDNOTE_REDIRECT',
      'CLOUD_FALLBACK_SUBMISSION_UNCERTAIN', 'CLOUD_FALLBACK_QUEUED'].includes(error?.code));
}

function reason(error) {
  const status = Number(error?.statusCode || error?.status);
  if (status === 429) return 'RATE_LIMIT';
  if (status === 408 || timedOut(error)) return 'TIMEOUT';
  if (status >= 500) return 'SERVICE';
  if (status >= 200 || error?.code === 'INVALID_FALLBACK_RESPONSE') return 'RESPONSE';
  return 'NETWORK';
}

// Never serialize a request, record snapshot, error text, session or signed URL.
// A query-bearing share link is reconstructed only from the same inbox source.
function locator(source) {
  return /^(?:https?|cloud):\/\/[a-z0-9._:-]+\/[a-z0-9_./~-]*$/i.test(source || '') ? source : '';
}

function fields(value) {
  if (!digest(value.recordSourceFingerprint) || !digest(value.endpointHash)) return {};
  return {
    recordSourceFingerprint: value.recordSourceFingerprint,
    endpointHash: value.endpointHash,
    ...(attempt(value.sourceAttemptId) ? { sourceAttemptId: value.sourceAttemptId } : {}),
    requiresASR: value.requiresASR !== false,
    attempts: Math.max(0, Math.min(10, Math.floor(Number(value.attempts) || 0))),
    notBefore: Math.min(Date.now() + 900000, Math.max(0, Number(value.notBefore) || 0)),
    lastCode: reasons.has(value.lastCode) ? value.lastCode : 'WAITING',
  };
}

function defer(item, lastCode = 'WAITING') {
  const attempts = Math.min(10, (item?.attempts || 0) + 1);
  return { attempts, notBefore: Date.now() + Math.min(900000, 30000 * 2 ** (attempts - 1)), lastCode };
}

function sameJob(job, item) {
  return job.jobId && job.bindingFingerprint === item.bindingFingerprint && job.clientId === item.clientId
    && job.recordId === item.recordId && job.recordRetryCount === item.recordRetryCount
    && (job.deliveryKey ? job.recordSourceFingerprint === item.recordSourceFingerprint
      : job.clientRequestId === item.clientRequestId && job.sourceFingerprint === item.sourceFingerprint);
}

const fallbackOutbox = { endpoint, watchdog, timedOut, excluded, reason, locator, fields, defer, sameJob };

module.exports = { fallbackOutbox, submissionGate, DAILY_LIMIT, DAILY_MESSAGE, dailyLimitGate, sanitizeFallbackDecision, attachFallbackDecision, attachFallbackSubmissionFailure };
