'use strict';

const SUBMISSION_CODES = new Set(['SOURCE_ATTEMPT_CONFLICT', 'RECORD_GENERATION_CONFLICT', 'RECORD_SOURCE_CONFLICT', 'SOURCE_FINGERPRINT_CONFLICT', 'RECORD_NOT_PROCESSABLE']);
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
module.exports = { DAILY_LIMIT, DAILY_MESSAGE, dailyLimitGate, sanitizeFallbackDecision, attachFallbackDecision, attachFallbackSubmissionFailure };
