'use strict';

const SUBMISSION_CODES = new Set(['SOURCE_ATTEMPT_CONFLICT', 'RECORD_GENERATION_CONFLICT', 'RECORD_SOURCE_CONFLICT', 'SOURCE_FINGERPRINT_CONFLICT', 'RECORD_NOT_PROCESSABLE']);
const GATE_CODES = new Set([...SUBMISSION_CODES, 'CLOUD_FALLBACK_DISABLED', 'CLOUD_FALLBACK_BINDING_REQUIRED',
  'LOCAL_TRANSCRIPTION_MEMBERSHIP_REQUIRED', 'LOCAL_COMPONENT_SETUP_REQUIRED',
  'DOUYIN_LOGIN_REQUIRED', 'DOUYIN_RESOLVER_NOT_INSTALLED', 'SOURCE_UNAVAILABLE',
  'XIAOHONGSHU_LINK_UNAVAILABLE', 'XIAOHONGSHU_LEGACY_HANDOFF_UNSUPPORTED',
  'XIAOHONGSHU_RESPONSE_NOT_RETRIABLE']);
const GATE_STAGES = new Set(['eligibility', 'source', 'compatibility', 'submission']);
function sanitizeFallbackDecision(value) {
  const terminalCodes = new Set(['CHANNELS_RESOLVE_NO_MEDIA', 'OPERATOR_WECHAT_ARTICLE_EMPTY', 'OPERATOR_WECHAT_ARTICLE_CAPTCHA', 'OPERATOR_MEDIA_ACQUIRE_EMPTY', 'OPERATOR_MEDIA_RESOLUTION_EMPTY', 'CLOUD_MEDIA_UPLOAD_TIMEOUT', 'CLOUD_MEDIA_UPLOAD_FAILED', 'CLOUD_MEDIA_UPLOAD_WINDOW_EXPIRED', 'OPERATOR_DOUBAO_ACCESS_DENIED', 'OPERATOR_ASR_EMPTY', 'OPERATOR_NODE_FAILED', 'CLOUD_FALLBACK_EXPIRED', 'CLOUD_FALLBACK_DISPATCH_RETIRED']);
  if (value && value.status === 'failed' && terminalCodes.has(value.code)) {
    return { status: 'failed', code: value.code, stage: ['acquiring', 'upload', 'transcribing'].includes(value.stage) ? value.stage : 'unknown' };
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
  const code = SUBMISSION_CODES.has(submissionError && submissionError.code)
    ? submissionError.code : 'CLOUD_FALLBACK_SUBMIT_FAILED';
  const message = code === 'SOURCE_ATTEMPT_CONFLICT' || code === 'RECORD_GENERATION_CONFLICT'
    ? '云端兜底未提交：本次处理标识已变化，请刷新同步状态后再试。'
    : '云端兜底提交被拒绝，请查看同步历史中的具体原因。';
  return attachFallbackDecision(error, { gateCode: code, gateStage: 'submission', gateMessage: message });
}
module.exports = { sanitizeFallbackDecision, attachFallbackDecision, attachFallbackSubmissionFailure };
