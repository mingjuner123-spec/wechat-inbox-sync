'use strict';

// Only existing machine codes are promoted. Never index raw messages, paths,
// URLs or arbitrary nested data. Categories and business decisions stay intact.
const FAILURE_DETAILS = Object.freeze({
  PDF_PASSWORD_REQUIRED: ["PDF 已加密或需要密码，未能读取文本。","请使用无需密码的 PDF 后再试；原始附件保持不变。"],
  PDF_INVALID: ["PDF 格式不完整或损坏，未能读取文本。","请确认原文件可正常打开，必要时重新导出；无需因此重装转写组件。"],
  PDFJS_OPEN_FAILED: ["PDF 解析器未能打开这份文件。","请保留任务编号排查解析原因；不能仅据此认定文件损坏。"],
  PDFJS_LOAD_FAILED: ["PDF 解析器加载失败。","请更新插件并正常重启 Obsidian；仍失败时保留任务编号。"],
  PDFJS_NOT_READY: ["PDF 解析器尚未就绪。","请正常重启 Obsidian 后再试；仍失败时保留任务编号。"],
  PDF_SCAN_OCR_REQUIRED: ["PDF 未取得可用文本层，OCR 也未产出可保存的文本。","请在插件设置中检查 OCR 组件状态；组件可用时继续排查识别，不能据此认定未安装。"],
  PLUGIN_UPDATE_REQUIRED: ['当前处理需要更新插件。', '请更新插件后使用正常新任务验证，保留原有绑定与设置。'],
  PLUGIN_VERSION_MISMATCH: ['插件安装版本与正在运行的代码不一致。', '请保存内容并正常重启 Obsidian，再核对插件版本。'],
  PLUGIN_VERSION_UNSUPPORTED: ['当前插件版本不支持本次处理。', '请更新插件后使用正常新任务验证。'],
  ECONNRESET: ["连接在处理过程中被中断。","请检查网络或代理后再试；当前证据不能确定是本机网络还是远端断开，无需因此重装组件。"],
  ETIMEDOUT: ["处理所需的连接超时。","请检查网络或代理后再试；持续失败时保留任务编号排查具体请求。"],
  ECONNREFUSED: ["目标连接被拒绝。","请检查当前网络与代理是否可用；不要关闭证书校验或重复安装组件。"],
  ENOTFOUND: ["处理所需的域名未能解析。","请检查网络、DNS或代理后再试。"],
  EAI_AGAIN: ["域名解析暂时失败。","请在网络恢复后再试。"],
  AGGREGATE_ERROR: ["多次底层处理尝试均失败。","已保留可取得的子错误码；缺少子错误时还不能确定根因，无需反复重新上传。"],
  MEDIA_TOO_LARGE: ["此次处理遇到了媒体大小限制。","请更新插件后再试；新版X视频使用流式本地下载，云端附件上传仍有独立限制。"],
  LOCAL_ASR_LANGUAGE_UNSUPPORTED: ["当前本地组件不支持所选的英文转写。","请在插件设置中安装或更新本地转写组件，完成后再试；无需重新购买权益。"],
  ENOENT: ["本地文件操作找不到所需的文件或目录。","请检查目标库及临时目录是否可用；当前证据不足以认定模型或程序缺失，不要盲目重装。"],
  INVALID_SOURCE: ["云端未接受此次兜底提交，来源格式未通过校验。","请更新插件后再试；仍失败时保留任务编号，由我们核对来源识别与提交。"],
  SOURCE_ATTEMPT_CONFLICT: ["此次兜底提交与已有来源尝试不一致。","已保留原任务身份保护；请保留任务编号，由我们核对提交关联，不要重复上传。"],
  X_MEDIA_RESOLUTION_EMPTY: ["没有取得这条X内容可用的视频地址。","请确认原帖可正常打开；可打开仍失败时保留任务编号排查媒体识别。"],
  X_MEDIA_TIMEOUT: ["X视频下载超时，尚未完成下载。","请检查网络或代理后再试；无需因此重装转写组件。"],
  X_MEDIA_INCOMPLETE: ["X视频下载不完整，尚未开始转写。","请在连接恢复后再试；插件会丢弃本次不完整的临时文件。"],
  X_MEDIA_DISK_SPACE_LOW: ["本地临时磁盘空间不足，无法完成视频下载。","请释放临时磁盘空间后再试。"],
  X_MEDIA_DISK_CHECK_UNAVAILABLE: ["当前运行环境无法检查临时磁盘空间。","请更新Obsidian后再试，保留原有插件设置。"],
  X_MEDIA_HTTP_403: ["X媒体下载请求被来源返回HTTP 403拒绝。","请确认原帖仍可访问；这不能直接证明账号或本地组件有问题。"],
  X_MEDIA_HTTP_404: ["X媒体地址返回HTTP 404。","请确认原帖仍可访问，更新插件后使用正常的新任务验证。"],
  X_POST_FETCH_FAILED: ["未能取得这条X帖子的可用内容。","当前记录缺少更具体的提取原因；请保留任务编号，不要反复上传。"],
  DIAGNOSTIC_REPORT_INVALID: ["本次同步失败，上传的技术报告格式不完整。","这是诊断记录的问题，暂不能据此判断转写根因；我们需要修复报告保留，无需你提交正文。"],
  DOUYIN_LOGIN_REQUIRED: ['抖音登录校验未通过。', '请在插件设置中确认抖音登录状态后重试；已登录仍失败时，保留任务编号排查登录校验连接。'],
  OPERATOR_WECHAT_ARTICLE_EMPTY: ['云端节点未取得公众号正文。', '请确认原文可打开，保留任务编号；无需重装本地组件。'],
  OPERATOR_WECHAT_ARTICLE_CAPTCHA: ['公众号要求云端节点完成访问验证。', '我们需要处理节点访问验证，请保留任务编号；无需调整你的本地组件。'],
  CHANNELS_RESOLVE_NO_MEDIA: ['视频号解析服务未提供可用的视频地址，尚未开始转写。', '请保留任务编号，由我们排查视频号解析；无需重装本地组件或重复付费。'],
  OPERATOR_MEDIA_ACQUIRE_EMPTY: ['云端节点未提取到可用音频。', '请确认原内容可打开，保留任务编号排查云端提取。'],
  OPERATOR_MEDIA_RESOLUTION_EMPTY: ['云端节点未取得可下载的媒体。', '请保留任务编号排查云端提取，无需重装本地组件。'],
  CLOUD_MEDIA_UPLOAD_WINDOW_EXPIRED: ['云端节点上传音频未在有效时间内完成。', '请保留任务编号排查节点上传连接，无需重装本地组件。'],
  OPERATOR_DOUBAO_ACCESS_DENIED: ['云端语音服务权限校验失败。', '需要我们恢复云端服务配置，无需你重新购买Pro或重装组件。'],
  OPERATOR_ASR_EMPTY: ['云端节点未生成有效转写文本。', '请保留任务编号排查云端转写结果。'],
  PRO_REQUIRED: ['本次处理未通过 Pro 权益校验。', '请核对当前绑定对应的 Pro 权益；已开通请检查绑定和权益状态，不要重复购买。'],
  XIAOHONGSHU_PRO_REQUIRED: ['本次小红书处理未通过 Pro 权益校验。', '请核对当前绑定对应的 Pro 权益；已开通请检查绑定和权益状态，不要重复购买。'],
  LOCAL_TRANSCRIPTION_MEMBERSHIP_REQUIRED: ['本地转写未通过会员权益校验。', '请在插件设置中检查当前绑定和权益状态；已开通不要重复购买。'],
  LOCAL_TRANSCRIPTION_BINDING_REQUIRED: ['本地转写需要有效绑定。', '请在插件设置中检查当前绑定状态后重试，不要提交绑定令牌。'],
  LOCAL_COMPONENT_SETUP_REQUIRED: ['本地转写组件尚未就绪。', '请在插件设置中完成所需组件安装或修复后重试。'],
  LOCAL_COMPONENT_BLOCKED_BY_SMART_APP_CONTROL: ['插件检测到 Windows 智能应用控制已开启，本地组件在预检时暂停。', '请保留安全设置和任务编号，以便排查组件兼容性。'],
  RECORD_PROCESSING_TIMEOUT: ['单条记录处理长时间没有进展，已停止这一条。', '插件已跳过并继续处理后续记录；请在小程序里重试这条记录。'],
  NODE_HTTP_TIMEOUT: ['处理所需的网络请求超时。', '请在网络恢复后重试；若持续失败，保留此任务编号排查请求环节，无需因此重装转写组件。'],
  MEDIA_DOWNLOAD_INTERRUPTED: ['媒体下载中断，未完成下载。', '请在网络恢复后重试；仍失败时保留任务编号排查媒体链接与下载环节。'],
  ERR_SSL_BAD_PACKET_LENGTH: ['下载连接的 TLS 通信失败。', '请检查当前网络或代理后重试，保留安全证书校验。'],
  DOUYIN_NOTE_TRANSCRIPTION_UNSUPPORTED: ['当前处理路径未能处理这条抖音图文。', '新版插件已支持抖音图文，请检查更新后重试；已是最新版仍失败时，保留任务编号排查图文识别路径。'],
  DOUYIN_BROWSER_COOLDOWN: ['抖音浏览器处理处于冷却状态。', '请等待冷却结束后再试，避免连续重复提交；这不等于未登录。'],
  DOUYIN_NO_MEDIA: ['未获得与这条抖音内容匹配的媒体。', '请确认原内容仍可打开；若可以，保留任务编号排查提取路径，不要仅因此重装转写组件。'],
  XIAOHONGSHU_CONTENT_UNAVAILABLE: ['未取得这条小红书内容。', '请确认原内容仍可打开；可正常打开时保留任务编号排查提取路径。'],
  XIAOHONGSHU_LINK_UNAVAILABLE: ['小红书链接已失效或笔记不可见，原笔记可能已删除、设为私密或链接已过期。', '请在小红书 App 中重新打开该笔记，点“分享 → 复制链接”后再同步；重试原链接不会成功。'],
  XIAOHONGSHU_SHARE_TOKEN_MISSING: ['这条小红书链接缺少分享令牌，通常是直接复制了网页地址栏里的链接。', '请在小红书里打开笔记，点“分享 → 复制链接”后重新同步；从地址栏复制的链接无法匿名读取。'],
  XIAOHONGSHU_REDNOTE_REDIRECT: ['小红书短链接跳转到了国际版 RedNote（rednote.com），当前只支持中国大陆版小红书。', '请关闭代理或 VPN 后重试；若人在海外，请在插件设置中开启「云端兜底」，由云端节点解析这条链接。'],
  XIAOHONGSHU_EXTERNAL_REDIRECT_BLOCKED: ['小红书短链接跳转到了其他网站，已停止访问。', '请回到小红书 App 重新“分享 → 复制链接”；这不是本地组件问题，无需重装组件。'],
  WECHAT_ARTICLE_BODY_MISSING: ['未取得公众号文章正文。', '请确认原文可打开，并在插件中检查公众号访问验证；仍失败时保留任务编号。'],
  CHANNELS_OPERATION_FAILED: ['视频号处理操作未完成。', '请保留任务编号排查具体操作环节，不要反复重新提交。'],
  CHANNELS_PRIVACY_RESTRICTED: ['作者设置了隐私，暂时无法查看这条内容。', '这是平台限制，重试也无法获取；无需重装本地组件。'],
  CHANNELS_CONTENT_VIOLATION: ['该内容因违规无法播放。', '这是平台下架状态，重试无效；无需重装本地组件。'],
  CHANNELS_IMAGE_TEXT_UNSUPPORTED: ['暂不支持视频号图文内容。', '请改用视频、文字或其他方式收集；不要反复重试。'],
  CHANNELS_CONTENT_UNAVAILABLE: ['平台返回：此内容暂时无法播放（可能已删除、失效或当前不可见）。', '请确认原链接仍可打开；仍失败时保留任务编号排查。'],
  CHANNELS_SERVICE_UNAVAILABLE: ['视频号内容解析服务暂不可用，未能取得内容。', '请稍后重试；仍失败时保留任务编号，无需重装本地组件。'],
  CLOUD_MEDIA_TOO_LONG: ['音视频超过 30 分钟，云端兜底未转写。', '可在本地转写，或分段后重新提交。'],
  CLOUD_MEDIA_DURATION_UNKNOWN: ['未能确认音视频时长，云端兜底未转写。', '请检查源文件，或改用本地转写。'],
  CLOUD_FALLBACK_FAILED: ['本次云端兜底处理失败，尚未交付结果。', '请保留任务编号查看后续处理；无需因此重装自己电脑的转写组件。'],
  CLOUD_MEDIA_UPLOAD_TIMEOUT: ['发送媒体到云端的请求超时。', '请保留任务编号排查上传连接；这不是本地转写组件安装失败，无需因此重装组件。'],
  CLOUD_FALLBACK_EXPIRED: ['这条云端任务超过 24 小时未完成，已停止等待。', '请重新提交这条内容；不会重复扣费。'],
  CLOUD_FALLBACK_DISPATCH_RETIRED: ['这条云端任务由旧版本创建，已无法继续处理。', '请重新提交这条内容。'],
});
const DETAIL_CODES = new Set(Object.keys(FAILURE_DETAILS));
const TERMINAL_FALLBACK_CODES = new Set([
  'CHANNELS_RESOLVE_NO_MEDIA',
  'CHANNELS_PRIVACY_RESTRICTED',
  'CHANNELS_CONTENT_VIOLATION',
  'CHANNELS_IMAGE_TEXT_UNSUPPORTED',
  'CHANNELS_CONTENT_UNAVAILABLE',
  'CHANNELS_SERVICE_UNAVAILABLE',
  'CLOUD_FALLBACK_EXPIRED',
  'CLOUD_FALLBACK_DISPATCH_RETIRED',
]);
const VERSION_CODES = new Set(['PLUGIN_UPDATE_REQUIRED', 'PLUGIN_VERSION_MISMATCH', 'PLUGIN_VERSION_UNSUPPORTED']);
const codeOf = value => typeof value === 'string' ? value.trim().toUpperCase() : '';
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};

function selectFailureDetail(error = {}) {
  const diagnostic = object(error.diagnostic);
  const media = object(error.mediaResolutionDiagnostic || diagnostic.mediaResolutionDiagnostic || diagnostic);
  const legacyMessages = { '媒体下载大小超限': 'MEDIA_TOO_LARGE', 'AggregateError': 'AGGREGATE_ERROR',
    '当前本地转写组件不支持 English。请在插件设置中点击“安装／更新本地组件”后重试。': 'LOCAL_ASR_LANGUAGE_UNSUPPORTED' };
  const exactLegacy = Object.prototype.hasOwnProperty.call(legacyMessages, error.message) ? legacyMessages[error.message] : '';
  const top = codeOf(error.code);

  const terminal = object(diagnostic.cloudFallback || error.cloudFallback);
  if (top === 'CLOUD_FALLBACK_FAILED' && terminal.status === 'failed'
    && (TERMINAL_FALLBACK_CODES.has(codeOf(terminal.code))
      || (/^(OPERATOR_|CLOUD_MEDIA_)/.test(codeOf(terminal.code)) && DETAIL_CODES.has(codeOf(terminal.code))))) return codeOf(terminal.code);
  // A cloud failure must not be relabelled as the end user's local failure.
  if (VERSION_CODES.has(top) || /^CLOUD_/.test(top) && DETAIL_CODES.has(top)) return top;
  const candidates = [top, codeOf(diagnostic.errorCode), codeOf(diagnostic.failureCode),
    codeOf(diagnostic.code), codeOf(media.failureCode), codeOf(media.errorCode), codeOf(object(media.failure).code)];
  const primary = candidates.find(code => VERSION_CODES.has(code)) || candidates.find(code => DETAIL_CODES.has(code)) || '';
  // A short link that only reached the Xiaohongshu homepage says more about
  // the link than "content unavailable": the browser recovery failed, which
  // usually means the note was deleted, made private, or the link expired.
  if (primary === 'XIAOHONGSHU_CONTENT_UNAVAILABLE') {
    const request = object(diagnostic.request || object(error.xiaohongshuDiagnostic).request);
    const fromShortLink = /(^|\.)xhslink\.(com|cn)$/i.test(String(request.sourceHost || ''));
    if (fromShortLink && (request.genericLanding === true || request.pageType === 'xiaohongshu-generic-landing')) {
      return 'XIAOHONGSHU_LINK_UNAVAILABLE';
    }
  }
  if (primary === 'XIAOHONGSHU_EXTERNAL_REDIRECT_BLOCKED') {
    const request = object(diagnostic.request || object(error.xiaohongshuDiagnostic).request);
    const finalHost = String(request.finalHost || '').toLowerCase();
    if (finalHost === 'rednote.com' || finalHost.endsWith('.rednote.com')) return 'XIAOHONGSHU_REDNOTE_REDIRECT';
  }
  if (primary || /^CLOUD_/.test(top)) return primary;
  if (terminal.status === 'not_submitted' && terminal.stage === 'eligibility' && terminal.code === 'DOUYIN_LOGIN_REQUIRED') return 'DOUYIN_LOGIN_REQUIRED';
  return exactLegacy || (error.name === 'AggregateError' ? 'AGGREGATE_ERROR' : '');
}

function observedFailureStage(error = {}, fallback = 'sync') {
  if (/^CLOUD_/.test(codeOf(error.code))) return fallback;
  const diagnostic = object(error.diagnostic);
  const media = object(error.mediaResolutionDiagnostic || diagnostic.mediaResolutionDiagnostic || diagnostic);
  const map = { prepare: 'fetch', download: 'fetch', fetch: 'fetch', fetching: 'fetch', parse: 'parse',
    transcribe: 'transcribe', transcription: 'transcribe', ocr: 'ocr', write: 'write', writeFile: 'write', upload: 'upload', auth: 'auth' };
  for (const value of [object(media.failure).stage, diagnostic.failureStage, error.stage]) {
    if (typeof value === 'string' && Object.prototype.hasOwnProperty.call(map, value)) return map[value];
  }
  return fallback;
}

function failureGuidance(code) {
  const detail = FAILURE_DETAILS[codeOf(code)];
  if (!detail) return null;
  return { reason: detail[0], nextStep: detail[1], reasonCode: `detail_${codeOf(code).toLowerCase()}`, evidenceSufficiency: 'observed' };
}
const LINK_LEVEL_CODES = new Set(['XIAOHONGSHU_LINK_UNAVAILABLE', 'XIAOHONGSHU_REDNOTE_REDIRECT', 'XIAOHONGSHU_EXTERNAL_REDIRECT_BLOCKED', 'XIAOHONGSHU_SHARE_TOKEN_MISSING']);
function failureMessage(error) {
  // Use the original terminal job error for display only. Keep the diagnostic wire contract unchanged.
  const fallback = error?.diagnostic?.cloudFallback;
  if (error?.code === 'CLOUD_FALLBACK_FAILED' && fallback?.status === 'failed'
    && fallback.code === 'X_FXEMBED_IMAGE_INVALID') {
    return 'X 备用来源的配图地址未通过校验，这条帖子未能通过云端交付。请单独重试该帖。';
  }
  if (error?.code === 'CLOUD_FALLBACK_FAILED' && fallback?.status === 'failed'
    && fallback.code === 'LOCAL_ASR_TIMEOUT') {
    return '云端节点识别语音超时，未能完成转写。请保留任务编号反馈，无需重装本地转写组件。';
  }
  const code = selectFailureDetail(error);
  const guidance = failureGuidance(code);
  const gateMessage = error && typeof error.cloudFallbackGateMessage === 'string' ? error.cloudFallbackGateMessage : '';
  // A dead share link is not repaired by installing a local component; do not
  // let "待安装组件" advice disguise the real reason. Other gate messages
  // (for example Pro requirements) stay visible.
  const hideComponentGate = LINK_LEVEL_CODES.has(codeOf(code))
    && /^待安装组件/.test(String(gateMessage || '').trim());
  const tail = ['XIAOHONGSHU_LINK_UNAVAILABLE', 'XIAOHONGSHU_REDNOTE_REDIRECT', 'XIAOHONGSHU_SHARE_TOKEN_MISSING'].includes(codeOf(code)) || hideComponentGate
    ? (guidance && guidance.nextStep)
    : (gateMessage || (guidance && guidance.nextStep));
  return guidance ? `${guidance.reason}${tail || ''}` : '';
}

// Legacy clients already attach this report. Read only its documented failure
// object; do not search raw text or unrelated attempts for plausible reasons.
function reportedFailureDetail(event = {}) {
  if (event.outcome === 'succeeded') return '';
  const top = codeOf(event.errorCode);
  if (VERSION_CODES.has(top) || (DETAIL_CODES.has(top) && top !== 'CLOUD_FALLBACK_FAILED')) return top;
  if (/^CLOUD_/.test(top) && top !== 'CLOUD_FALLBACK_FAILED') return '';
  const fallbackDetail = top === 'CLOUD_FALLBACK_FAILED' ? top : '';
  const report = object(event.technicalReport);
  if (report.kind !== 'sync_failure' || report.truncated === true || typeof report.text !== 'string'
    || Buffer.byteLength(report.text, 'utf8') > 128 * 1024) return fallbackDetail;
  try {
    const parsed = JSON.parse(report.text);
    if (parsed.kind !== 'sync_failure' || parsed.schemaVersion !== 1) return fallbackDetail;
    const failure = object(parsed.failure);
    return selectFailureDetail(top === 'CLOUD_FALLBACK_FAILED' ? { ...failure, code: top } : failure);
  } catch (_) { return fallbackDetail; }
}
function observedCustomerFeedback(event, existing) {
  if (event.outcome !== 'failed') return existing || null;
  if (existing && existing.category !== 'investigating') return existing;
  const code = reportedFailureDetail(event);
  let guidance = failureGuidance(code);
  let reportInvalid = false;
  const report = event.technicalReport;
  if (!guidance && report && report.kind === 'sync_failure' && report.truncated !== true && typeof report.text === 'string' && report.text.length > 0 && report.text.length <= 128 * 1024) {
    try { JSON.parse(report.text); } catch (_) { reportInvalid = true; guidance = failureGuidance('DIAGNOSTIC_REPORT_INVALID'); }
  }
  if (!guidance) return existing || null;
  const product = reportInvalid || code === 'DIAGNOSTIC_REPORT_INVALID';
  const userAction = VERSION_CODES.has(code) || ['LOCAL_ASR_LANGUAGE_UNSUPPORTED','LOCAL_COMPONENT_SETUP_REQUIRED','LOCAL_TRANSCRIPTION_BINDING_REQUIRED','LOCAL_TRANSCRIPTION_MEMBERSHIP_REQUIRED','PRO_REQUIRED','XIAOHONGSHU_PRO_REQUIRED','DOUYIN_LOGIN_REQUIRED','X_MEDIA_DISK_SPACE_LOW','X_MEDIA_DISK_CHECK_UNAVAILABLE'].includes(code);
  return { schemaVersion: 1, revision: Math.max(1, Number(existing && existing.revision) || 1),
    category: product ? 'product_defect' : userAction ? 'user_action' : 'observed_failure', releaseKind: 'diagnostic',
    conclusion: guidance.reason, actionSuggestion: guidance.nextStep,
    workStatus: product ? 'pending' : userAction ? 'action_required' : 'investigating', fixVersion: '' };
}
module.exports = { observedCustomerFeedback, DETAIL_CODES, selectFailureDetail, observedFailureStage, failureGuidance, failureMessage, reportedFailureDetail };
