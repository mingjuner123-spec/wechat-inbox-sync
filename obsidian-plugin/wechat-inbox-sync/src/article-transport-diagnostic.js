'use strict';
// Fixed technical vocabulary only. Never return an exception message or URL.
const ARTICLE_TRANSPORT_CODES = new Set([
  'ECONNRESET','ECONNREFUSED','ENOTFOUND','EAI_AGAIN','ETIMEDOUT','EPIPE',
  'ENETUNREACH','EHOSTUNREACH','NODE_HTTP_TIMEOUT','ERR_CONNECTION_RESET',
  'ERR_CONNECTION_CLOSED','ERR_CONNECTION_REFUSED','ERR_TIMED_OUT',
  'ERR_NAME_NOT_RESOLVED','ERR_CERT_AUTHORITY_INVALID','ERR_CERT_DATE_INVALID',
  'ERR_SSL_PROTOCOL_ERROR','ERR_HTTP2_PROTOCOL_ERROR','ERR_ABORTED',
  'WECHAT_ACCESS_PAUSED','WECHAT_VERIFICATION_REQUIRED','BROWSER_UNAVAILABLE',
  'RESPONSE_TOO_LARGE','REDIRECT_REJECTED','TYPE_ERROR','REFERENCE_ERROR',
]);
function sanitizeArticleTransportDiagnostic(value) {
  if (!value || typeof value !== 'object') return null;
  const result = {};
  for (const stage of ['node','browser']) {
    const item = value[stage];
    if (!item || typeof item !== 'object') continue;
    const out = {};
    if (ARTICLE_TRANSPORT_CODES.has(item.code)) out.code = item.code;
    if (Number.isInteger(item.httpStatus) && item.httpStatus >= 100 && item.httpStatus <= 599) out.httpStatus = item.httpStatus;
    if (Object.keys(out).length) result[stage] = out;
  }
  return Object.keys(result).length ? result : null;
}
function captureArticleTransportFailure(error) {
  const message = String(error?.message || '');
  let code = ARTICLE_TRANSPORT_CODES.has(error?.code) ? error.code
    : ARTICLE_TRANSPORT_CODES.has(error?.cause?.code) ? error.cause.code : '';
  if (!code) {
    const embedded = /\b(?:net::)?(ERR_[A-Z_]+|ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT)\b/.exec(message)?.[1];
    if (ARTICLE_TRANSPORT_CODES.has(embedded)) code = embedded;
    else if (message === '当前 Obsidian 环境不支持隐藏浏览器渲染') code = 'BROWSER_UNAVAILABLE';
    else if (message === 'manifest too large') code = 'RESPONSE_TOO_LARGE';
    else if (message === 'invalid manifest redirect') code = 'REDIRECT_REJECTED';
    else if (error?.name === 'TypeError') code = 'TYPE_ERROR';
    else if (error?.name === 'ReferenceError') code = 'REFERENCE_ERROR';
  }
  const httpStatus = Number(error?.status || error?.statusCode || error?.response?.status
    || /\b(?:HTTP|status(?: code)?)\s*[:=]?\s*(\d{3})\b/i.exec(message)?.[1]);
  return sanitizeArticleTransportDiagnostic({node:{code,httpStatus}})?.node || {};
}
module.exports = {sanitizeArticleTransportDiagnostic,captureArticleTransportFailure};
