const { createRetention, sizeError, recognitionScope } = require('./operator-result-retention');
const silence = require('./silence-proof');
const xArticle = require('./x-article');
'use strict';
const duration = require('./operator-duration');
const { reconcileOperatorDoubaoTasks } = require('./operator-doubao-task');
const bilibiliDiagnostic = require('./bilibili-diagnostic-utils');
const { sanitizeArticleTransportDiagnostic } = require('./article-transport-diagnostic');

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMediaWatchdog } = require('./operator-media-stall');

// A driver can return its temp file after being cancelled. Only reclaim files
// created by our own random-name download/transcode helpers, never user paths.
async function discardLateMedia(result) {
  const file = typeof result === 'string' ? result : result?.tempPath || (result?.owned && result.path);
  if (!file || typeof file !== 'string' || path.dirname(file) !== os.tmpdir()) return;
  if (!/^wechat-inbox-(?:sync-(?:x-[a-f0-9]{24}|[0-9]+-[a-f0-9]{8})\.[a-z0-9]+|cloud-media-[0-9]+-[a-f0-9]{10}\.mp3)$/.test(path.basename(file))) return;
  await fs.promises.rm(file, { force: true });
}
const http = require('http');
const https = require('https');

const OPERATOR_NODE_ENABLED_ENV = 'WECHAT_INBOX_OPERATOR_NODE_ENABLED';
const OPERATOR_NODE_ID_ENV = 'WECHAT_INBOX_OPERATOR_NODE_ID';
const OPERATOR_NODE_TOKEN_ENV = 'WECHAT_INBOX_OPERATOR_NODE_TOKEN';
const OPERATOR_NODE_API_BASE_ENV = 'WECHAT_INBOX_OPERATOR_NODE_API_BASE';
const WORKER_PROTOCOL_VERSION = 'cfb-worker/v2';
const DEFAULT_CAPABILITIES = Object.freeze(['media_acquire', 'local_asr']);
// Advertised only while the plugin really exposes the Xiaohongshu capture path
// and the deployment's node registry accepted the capability.
const XIAOHONGSHU_CAPABILITY = 'xiaohongshu';
const WECHAT_ARTICLE_CAPABILITY = 'wechat_article';
const TOUTIAO_ARTICLE_CAPABILITY = 'toutiao_article';
const ZHIHU_ARTICLE_CAPABILITY = 'zhihu_article';
const WECHAT_CHANNELS_CAPABILITY = 'wechat_channels';
const BILIBILI_CAPABILITY = 'bilibili';
const XIAOYUZHOU_CAPABILITY = 'xiaoyuzhou';
const DOUBAO_CAPABILITY = 'doubao';
const MEDIA_TRANSCODE_CAPABILITY = 'media_transcode';
const DEFAULT_POLL_INTERVAL_MS = 15000;
// An idle node backs off to one claim per two minutes. This stays well under
// the worker capacity TTL, so a queued job is still noticed promptly.
const DEFAULT_MAX_IDLE_POLL_INTERVAL_MS = 120000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30000;
// v2 heartbeatJobState renews for five minutes. Never outlive that budget
// when a proxy hides the server clock or renewals stop reaching the worker.
const JOB_LEASE_MS = 5 * 60_000;
const serverTime = Symbol('worker response date');
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
const MAX_OPERATOR_RESPONSE_BYTES = 1024 * 1024;
const MAX_OPERATOR_MEDIA_BYTES = 100 * 1024 * 1024;

function nodeError(code, message, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function isOperatorNodeEnabled(env = process.env) {
  return String(env && env[OPERATOR_NODE_ENABLED_ENV] || '').trim() === '1'
    && Boolean(String(env && env[OPERATOR_NODE_ID_ENV] || '').trim())
    && Boolean(String(env && env[OPERATOR_NODE_TOKEN_ENV] || '').trim());
}

function readOperatorNodeConfig({ env = process.env, apiBase = '' } = {}) {
  const workerId = String(env && env[OPERATOR_NODE_ID_ENV] || '').trim();
  const workerToken = String(env && env[OPERATOR_NODE_TOKEN_ENV] || '').trim();
  const configuredApiBase = String(env && env[OPERATOR_NODE_API_BASE_ENV] || apiBase || '').trim().replace(/\/+$/, '');
  return {
    enabled: isOperatorNodeEnabled(env),
    workerId,
    workerToken,
    apiBase: configuredApiBase,
    tasksNotBefore: String(env.WECHAT_INBOX_OPERATOR_TASKS_NOT_BEFORE || '').trim(),
  };
}

function redactError(error) {
  const code = String(error && error.code || '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 80) || 'OPERATOR_NODE_FAILED';
  const safeInteger = (value) => Number.isFinite(Number(value)) && Number(value) >= 0
    ? Math.min(Math.floor(Number(value)), Number.MAX_SAFE_INTEGER)
    : null;
  const bytesSent = safeInteger(error && error.bytesSent);
  const totalBytes = safeInteger(error && error.totalBytes);
  const elapsedMs = safeInteger(error && error.elapsedMs);
  const sourceDiagnostic = error && (error.mediaResolutionDiagnostic
    || error.diagnostic && error.diagnostic.mediaResolutionDiagnostic);
  const stageNames = new Set(['mobile-share', 'authenticated-session', 'browser-refresh', 'browser-render', 'media-download', 'local-yt-dlp']);
  const safeMediaResolutionDiagnostic = sourceDiagnostic && sourceDiagnostic.source === 'douyin-resolution'
    && sourceDiagnostic.failureCode === 'OPERATOR_MEDIA_RESOLUTION_EMPTY'
    ? {
      source: 'douyin-resolution',
      outcome: 'failed',
      targetIdState: sourceDiagnostic.targetIdState === 'recognized' ? 'recognized' : 'missing',
      targetIdRecognized: sourceDiagnostic.targetIdRecognized === true,
      targetStageEligible: sourceDiagnostic.targetStageEligible === true,
      failureCode: 'OPERATOR_MEDIA_RESOLUTION_EMPTY',
      finalOutcome: sourceDiagnostic.finalOutcome === 'media-download-failed' ? 'media-download-failed' : 'no-media-candidates',
      mediaCandidateCount: safeInteger(sourceDiagnostic.mediaCandidateCount) === null
        ? 0 : Math.min(safeInteger(sourceDiagnostic.mediaCandidateCount), 20),
      stages: (Array.isArray(sourceDiagnostic.stages) ? sourceDiagnostic.stages : [])
        .slice(0, 12)
        .filter(item => item && stageNames.has(item.stage))
        .map(item => ({
          stage: item.stage,
          attempted: item.attempted === true,
          ok: item.ok === true,
          mediaCount: safeInteger(item.mediaCount) === null ? 0 : Math.min(safeInteger(item.mediaCount), 20),
        })),
    }
    : bilibiliDiagnostic.sanitize(sourceDiagnostic);
  return {
    code,
    ...(['body_empty', 'captcha', 'unavailable', 'timeout', 'request_failed'].includes(error && error.nodeFailure) ? { nodeFailure: error.nodeFailure } : {}),
    ...(['body_empty', 'captcha', 'unavailable', 'timeout', 'request_failed'].includes(error && error.browserFailure) ? { browserFailure: error.browserFailure } : {}),
    ...(Number.isInteger(error && error.uploadAttempts) && error.uploadAttempts >= 0 && error.uploadAttempts <= 2 ? { uploadAttempts: error.uploadAttempts } : {}),
    ...(bytesSent !== null ? { bytesSent } : {}),
    ...(totalBytes !== null ? { totalBytes } : {}),
    ...(elapsedMs !== null ? { elapsedMs } : {}),
    ...(safeMediaResolutionDiagnostic ? { mediaResolutionDiagnostic: safeMediaResolutionDiagnostic } : {}),
    ...(sanitizeArticleTransportDiagnostic(error && error.articleTransportDiagnostic)
      ? { articleTransportDiagnostic: sanitizeArticleTransportDiagnostic(error.articleTransportDiagnostic) } : {}),
  };
}

// The server stores a bounded error envelope. Keep upload progress limited to
// numeric byte counts and elapsed time; never forward raw URLs, paths or text.
// The reason below is a fixed vocabulary derived from the error - never the
// raw message, which can carry URLs, cookies or page fragments.
const FAILURE_REASON_PATTERNS = [
  // More specific media-production failures come first: their messages often
  // contain the generic words the later patterns match.
  [/CLOUD_MEDIA_TRANSCODER_UNAVAILABLE|ffmpeg not found|缺少 ffmpeg/i, 'transcoder-missing'],
  [/CLOUD_MEDIA_TRANSCODE|TRANSCODE_FAILED|exit code -22/i, 'transcode-failed'],
  [/WORKER_OPERATION_TIMEOUT|操作超时/i, 'worker-timeout'],
  [/CLOUD_MEDIA_TOO_LARGE|TOO_LARGE/i, 'media-too-large'],
  [/LOGIN|COOKIE|未登录|登录/i, 'login-required'],
  [/RISK|VERIFY|CAPTCHA|风控|验证/i, 'risk-control'],
  [/NOT_FOUND|NOTFOUND|NOT_FOUND|UNDELIVER|INVALID|失效|不存在|已删除/i, 'content-unavailable'],
  [/UNSUPPORTED|不支持/i, 'unsupported-content'],
  [/TIMEOUT|ETIMEDOUT|ECONNRESET|ENOTFOUND|ECONNREFUSED|socket|network|网络/i, 'network'],
  [/UPLOAD|SIGNED|PUT_/i, 'upload'],
  [/ASR|WHISPER|TRANSCRIB/i, 'transcription'],
];

function classifyFailureReason(error) {
  // The worker deadline identifies recognition, not the transport.
  if (error?.code === 'LOCAL_ASR_TIMEOUT') return 'transcription';
  const text = `${String(error && error.code || '')} ${String(error && error.name || '')} ${String(error && error.message || '')}`;
  const match = FAILURE_REASON_PATTERNS.find(([pattern]) => pattern.test(text));
  return match ? match[1] : 'unknown';
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw nodeError('OPERATOR_NODE_CANCELLED', '运营节点任务已取消', { name: 'AbortError' });
}

function requestJsonViaNode(baseUrl, path, token, body, {
  signal,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  allowInsecureLoopback = false,
} = {}) {
  let parsed;
  try {
    parsed = new URL(`${String(baseUrl || '').replace(/\/+$/, '')}${path}`);
  } catch (_) {
    return Promise.reject(nodeError('OPERATOR_NODE_API_INVALID', '运营节点 API 地址无效'));
  }
  const loopbackHost = ['127.0.0.1', '::1', 'localhost'].includes(String(parsed.hostname || '').toLowerCase());
  if (parsed.protocol !== 'https:' && !(allowInsecureLoopback === true && parsed.protocol === 'http:' && loopbackHost)) {
    return Promise.reject(nodeError('OPERATOR_NODE_API_INVALID', '运营节点 API 地址无效'));
  }
  throwIfAborted(signal);
  const transport = parsed.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(value);
    };
    let request;
    const abort = () => {
      if (request) request.destroy();
      finish(nodeError('OPERATOR_NODE_CANCELLED', '运营节点请求已取消', { name: 'AbortError' }));
    };
    try {
      request = transport.request({
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        method: 'POST',
        path: `${parsed.pathname || '/'}${parsed.search || ''}`,
        headers: {
          Authorization: `Bearer ${token}`,
          'X-Cloud-Transcription-Worker-Token': token,
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
      }, (response) => {
        let text = '';
        let responseBytes = 0;
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          responseBytes += Buffer.byteLength(String(chunk));
          if (responseBytes > MAX_OPERATOR_RESPONSE_BYTES) {
            response.destroy();
            if (request) request.destroy();
            finish(nodeError('OPERATOR_NODE_RESPONSE_TOO_LARGE', '运营节点 API 响应过大'));
            return;
          }
          text += chunk;
        });
        response.on('end', () => {
          let payload = null;
          try { payload = text ? JSON.parse(text) : {}; } catch (_) { payload = {}; }
          if (response.statusCode < 200 || response.statusCode >= 300) {
            const error = nodeError(
              String(payload && (payload.code || payload.errCode) || `HTTP_${response.statusCode}`).slice(0, 80),
              '运营节点 API 请求失败',
              { statusCode: response.statusCode },
            );
            finish(error);
            return;
          }
          if (payload && typeof payload === 'object' && response.headers?.date) {
            Object.defineProperty(payload, serverTime, { value: Date.parse(response.headers.date) });
          }
          finish(null, payload);
        });
      });
    } catch (error) {
      finish(nodeError('OPERATOR_NODE_REQUEST_FAILED', '运营节点 API 请求失败', { cause: error }));
      return;
    }
    if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => {
      request.destroy();
      finish(nodeError('OPERATOR_NODE_REQUEST_TIMEOUT', '运营节点 API 请求超时', { retryable: true }));
    }, Math.max(1000, Math.min(120000, Number(timeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS)));
    request.on('error', (error) => {
      if (settled) return;
      if (signal && signal.aborted) finish(nodeError('OPERATOR_NODE_CANCELLED', '运营节点请求已取消', { name: 'AbortError' }));
      else finish(nodeError('OPERATOR_NODE_REQUEST_FAILED', '运营节点 API 请求失败', { cause: error, retryable: true }));
    });
    request.end(JSON.stringify(body || {}));
  });
}

function normalizeJobs(response) {
  const data = response && response.data && typeof response.data === 'object' ? response.data : response;
  return Array.isArray(data) ? data : (Array.isArray(data && data.jobs) ? data.jobs : []);
}

function isDouyinSourceUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    return /^https?:$/.test(url.protocol) && /(^|\.)douyin\.com$/i.test(url.hostname);
  } catch (_) {
    return false;
  }
}

function isXiaohongshuSourceUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    return /^https?:$/.test(url.protocol)
      && (/(^|\.)xiaohongshu\.com$/i.test(url.hostname)
        || /(^|\.)xhslink\.com$/i.test(url.hostname)
        || /(^|\.)xhslink\.cn$/i.test(url.hostname));
  } catch (_) {
    return false;
  }
}

// A media job carries no platform field, so the pair (sourceType, sourceUrl)
// is the only thing that decides which capture path may run. An unknown pair is
// rejected instead of being guessed at, because claiming a job here takes it
// away from every other node.
function isWechatArticleSourceUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    return /^https?:$/.test(url.protocol) && /^mp\.weixin\.qq\.com$/i.test(url.hostname);
  } catch (_) {
    return false;
  }
}

function isToutiaoSourceUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    return url.protocol === 'https:' && !url.username && !url.password && !url.port
      && (host === 'toutiao.com' || host.endsWith('.toutiao.com'))
      && (/\/(?:article|group|item)\/\d+\/?$/i.test(url.pathname)
        || /\/[ai]\d{6,}\/?$/i.test(url.pathname)
        || (url.protocol === 'https:' && !url.port && host === 'm.toutiao.com'
          && /^\/is\/[A-Za-z0-9_-]{4,128}\/?$/.test(url.pathname)));
  } catch (_) {
    return false;
  }
}

function isZhihuSourceUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    return url.protocol === 'https:' && !url.username && !url.password && !url.port
      && (host === 'zhihu.com' || host.endsWith('.zhihu.com'))
      && /\/(?:answer|p)\/\d+\/?$/i.test(url.pathname);
  } catch (_) {
    return false;
  }
}

function isWechatChannelsSourceUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return false;
    return /^channels\.weixin\.qq\.com$/i.test(url.hostname)
      || (/^weixin\.qq\.com$/i.test(url.hostname) && /^\/sph\//i.test(url.pathname));
  } catch (_) {
    return false;
  }
}

function hasOfficialHost(value, domains) {
  try {
    const url = new URL(String(value || '').trim());
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return false;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    return domains.some(domain => host === domain || host.endsWith(`.${domain}`));
  } catch (_) {
    return false;
  }
}

function isBilibiliSourceUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    return /^https?:$/.test(url.protocol) && !url.username && !url.password
      && (host === 'b23.tv' || host === 'bili2233.cn' || host === 'bilibili.com' || host.endsWith('.bilibili.com'));
  } catch (_) {
    return false;
  }
}

function isXiaoyuzhouSourceUrl(value) {
  return hasOfficialHost(value, ['xiaoyuzhoufm.com', 'xiaoyuzhou.com']);
}

function resolveMediaSourcePlatform(job) {
  const sourceType = String(job && job.sourceType || '').trim().toLowerCase();
  const sourceUrl = String(job && job.sourceUrl || '').trim();
  if (sourceType === 'x_url' && xArticle.isXUrl(sourceUrl)) return 'x';
  if (sourceType === 'douyin_url' && isDouyinSourceUrl(sourceUrl)) return 'douyin';
  if (sourceType === 'xiaohongshu_url' && isXiaohongshuSourceUrl(sourceUrl)) return 'xiaohongshu';
  if (sourceType === 'wechat_article' && isWechatArticleSourceUrl(sourceUrl)) return 'wechat_article';
  if (sourceType === 'toutiao_article' && isToutiaoSourceUrl(sourceUrl)) return 'toutiao_article';
  if (sourceType === 'zhihu_article' && isZhihuSourceUrl(sourceUrl)) return 'zhihu_article';
  if (sourceType === 'wechat_channels_url' && isWechatChannelsSourceUrl(sourceUrl)) return 'wechat_channels';
  if (sourceType === 'bilibili_url' && isBilibiliSourceUrl(sourceUrl)) return 'bilibili';
  if (sourceType === 'xiaoyuzhou_url' && isXiaoyuzhouSourceUrl(sourceUrl)) return 'xiaoyuzhou';
  return '';
}

// One capacity lease belongs to the machine; job leases remain lane-local.
function createCapacityState() {
  return { participants: new Set(), rejectedCapabilities: new Set(), watchdogs: new Map(), timer: null,
    inFlight: null, controller: null, ready: false, generation: 0 };
}

function negotiatedResultEncoding(body, response, now) {
  const data = response?.data;
  if (response?.success !== true || !data?.resultEncoding || !body?.jobId || !body.attemptId
    || data.jobId !== body.jobId || data.attemptId !== body.attemptId
    || !Number.isSafeInteger(body.fencingVersion) || body.fencingVersion < 1
    || data.fencingVersion !== body.fencingVersion || !(Date.parse(data.leaseExpiresAt) > now)) return '';
  return data.resultEncoding === require('./result-packet').version ? data.resultEncoding : '';
}

function createSingleOperatorMediaNode({
  lane = '',
  sharedCapacity = null,
  runLeasedLocalAsr = null,
  setCapacityTimer = (fn, delay) => setInterval(fn, delay),
  clearCapacityTimer = (id) => clearInterval(id),
  plugin = null,
  env = process.env,
  apiBase = '',
  request = null,
  mediaIdleTimeoutMs,
  mediaTotalTimeoutMs,
  localAsrTimeoutMs,
  providerTimeoutMs,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
  capacityHeartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
  maxIdlePollIntervalMs = DEFAULT_MAX_IDLE_POLL_INTERVAL_MS,
  logger = () => {},
  clock = () => Date.now(),
  setTimer = (fn, delay) => setTimeout(fn, delay),
  clearTimer = (id) => clearTimeout(id),
} = {}) {
  const config = readOperatorNodeConfig({ env, apiBase });
  const retention = createRetention();
  const watch = createMediaWatchdog({ mediaIdleTimeoutMs, mediaTotalTimeoutMs, localAsrTimeoutMs, providerTimeoutMs });
  const transport = typeof request === 'function'
    ? request
    : (path, body, options) => requestJsonViaNode(config.apiBase, path, config.workerToken, body, options);
  // The Node transport also has its own socket deadline. Bound adapters
  // independently so a lost claim/initial heartbeat/ACK cannot hold the lane.
  const callApi = (route, body, options = {}) => {
    return watch(route, options.signal,
      ({ signal }) => transport(route, body, { ...options, signal }),
      { requestMs: (options.timeoutMs || DEFAULT_REQUEST_TIMEOUT_MS) + 1000 });
  };
  const cleanup = file => watch('media-cleanup', null,
    () => fs.promises.rm(file, { force: true }), { requestMs: 10000 }).catch(() => {});
  let running = false;
  let pollTimer = null;
  let pollInFlight = null;
  let activeJob = null;
  let activePromise = null;
  let activeController = null;
  let activeHeartbeatTimer = null;
  let leaseTimer = null;
  const capacity = sharedCapacity || createCapacityState();
  capacity.watchdogs.set(lane, watch);
  const capacityParticipant = () => Boolean(activeJob);
  // Every lane sends a machine-wide runtime snapshot. A peer ASR claim or
  // capacity pulse must not accidentally restore a cooling media extractor.
  const blocked = (scope, ...keys) => {
    const guard = capacity.watchdogs.get(scope) || capacity.watchdogs.get('');
    return !!guard && keys.some(key => guard.blocked(key));
  };
  const workerRoute = name => '/transcriptions/fallback/worker/' + name;
  const controlBlocked = scope => blocked(scope, workerRoute('claim'), workerRoute('heartbeat'), workerRoute('complete'));
  const handoffBlocked = () => blocked('media', 'media-handoff', workerRoute('media/prepare'), workerRoute('media/complete'));
  const inlineAsrBlocked = () => blocked('media', 'media-transcode', 'media-local-asr');
  let stopRequested = false;
  let lastErrorCode = '';
  let lastPollAt = 0;
  let completedCount = 0;
  let idleRuns = 0;
  let nextPollDelayMs = 0;

  const baseForJob = (job) => ({
    jobId: String(job && job.jobId || job && job.id || '').trim(),
    workerId: config.workerId,
    attemptId: String(job && job.attemptId || '').trim(),
    leaseToken: String(job && job.leaseToken || '').trim(),
    fencingVersion: job && job.fencingVersion,
    protocolVersion: WORKER_PROTOCOL_VERSION,
  });
  const snapshot = () => ({
    enabled: config.enabled,
    running,
    status: activeJob ? 'processing' : running ? 'idle' : 'stopped',
    active: Boolean(activeJob),
    phase: activeJob ? String(activeJob.phase || '') : '',
    stage: activeJob ? String(activeJob.stage || '') : '',
    queuedCount: activeJob ? 1 : 0,
    completedCount,
    lastErrorCode,
    lastPollAt,
    idleRuns,
    nextPollDelayMs,
  });
  const schedule = (delay = pollIntervalMs) => {
    if (!running || pollTimer) return;
    nextPollDelayMs = Math.max(1000, Math.min(Number(delay) || DEFAULT_POLL_INTERVAL_MS, Math.ceil(watch.nextProbeDelay())));
    pollTimer = setTimer(() => {
      pollTimer = null;
      poll().catch(() => {});
    }, nextPollDelayMs);
    if (pollTimer && typeof pollTimer.unref === 'function') pollTimer.unref();
  };
  const assertCurrentLease = owner => {
    if (!owner || owner !== activeJob || owner.leaseRevoked
      || (owner.leaseDeadline != null && performance.now() >= owner.leaseDeadline)) {
      if (owner && owner === activeJob && !owner.completionSent) {
        owner.leaseRevoked = true;
        lastErrorCode = 'LEASE_LOST';
        activeController.abort();
      }
      throw nodeError('LEASE_LOST', '节点租约已过期');
    }
  };
  // Local execution needs a separate, explicit confirmation from the
  // authenticated lease endpoint. Legacy/partial heartbeat replies never
  // authorize the operator path. Keep no credential in status or options.
  const confirmPermit = (owner, body, response, started) => {
    const data = response?.data;
    const permit = data?.localAsrPermit;
    const until = Math.min(Date.parse(data?.leaseExpiresAt), Date.parse(permit?.until));
    const reference = Number.isFinite(response?.[serverTime]) ? response[serverTime] + 1000 : clock();
    const deadline = started + Math.min(JOB_LEASE_MS, until - reference);
    if (response?.success !== true || !permit || permit.workerId !== config.workerId
      || permit.phase !== owner.phase || permit.backend !== owner.backend
      || data.jobId !== body.jobId || data.attemptId !== body.attemptId
      || !Number.isSafeInteger(body.fencingVersion) || body.fencingVersion < 1
      || data.fencingVersion !== body.fencingVersion || !(deadline > performance.now())) {
      throw nodeError('LOCAL_ASR_FORBIDDEN', '运营任务授权未确认');
    }
    if (owner.confirmedAt > started) return;
    owner.confirmedAt = started;
    owner.permitDeadline = deadline;
    clearTimeout(owner.permitTimer);
    owner.permitTimer = setTimeout(() => {
      if (activeJob !== owner || owner.completionSent || owner.permitDeadline !== deadline) return;
      owner.leaseRevoked = true;
      activeController.abort();
    }, Math.ceil(deadline - performance.now()));
  };
  // Only the worker receives this server stamp. Cached client hints never
  // authorize a handoff, a local permit or a provider submission.
  const measure = async (job, file, signal = activeController.signal) => {
    if (job.durationPolicyVersion !== 1) return;
    const owner = activeJob;
    assertCurrentLease(owner);
    const observation = {};
    await duration.measure(plugin, file, { signal, observation });
    throwIfAborted(signal);
    assertCurrentLease(owner);
    duration.accumulate(owner, observation.fraction);
    owner.aacSamples = observation.aacSamples;
  };
  const runClaimedAsr = async (job, inputPath, options) => {
    if (job.durationPolicyVersion === 1 && (!activeJob?.measuredDurationUs || typeof runLeasedLocalAsr !== 'function')) {
      throw duration.rejection();
    }
    if (typeof runLeasedLocalAsr !== 'function') {
      // Standalone adapters have no access to the plugin's private scope.
      const run = plugin.runOperatorLocalTranscription || plugin.runLocalTranscription;
      return await run.call(plugin, inputPath, options);
    }
    const owner = activeJob;
    const controller = activeController;
    const check = () => {
      throwIfAborted(options.signal);
      assertCurrentLease(owner);
      if (!running || stopRequested || controller !== activeController || controller.signal.aborted
        || owner.completionSent || !(owner.permitDeadline > performance.now())) {
        throw nodeError('LEASE_LOST', '运营任务授权已失效');
      }
    };
    assertCurrentLease(owner);
    if (job.workerId !== config.workerId || job.protocolVersion !== WORKER_PROTOCOL_VERSION
      || (owner.phase === 'asr' && owner.backend !== 'local_whisper_cpp')
      || (owner.phase === 'media' && owner.backend)) throw nodeError('LOCAL_ASR_FORBIDDEN', '运营任务不匹配');
    owner.localExecution = true;
    try {
      try {
        await heartbeat(job, owner.stage, owner.progress, options.signal);
      } catch (error) {
        error.operatorPermitRejected = true;
        throw error;
      }
      check();
      if (owner.retention === undefined) owner.retention = retention.open(job);
      const run = () => runLeasedLocalAsr(inputPath, options, check);
      let result;
      try {
        result = await (owner.retention
          ? owner.retention.recognize(inputPath, options.signal, check, run, () => recognitionScope(plugin, options))
          : run());
      } catch (error) {
        // Silence is a result too. Validate the permit before completing it.
        if (silence.confirmed(error) || error?.noSpeech === true) check();
        throw error;
      }
      check();
      return result;
    } finally {
      owner.localExecution = false;
      clearTimeout(owner.permitTimer);
      owner.permitDeadline = 0;
    }
  };
  const heartbeat = async (job, stage, progress, signal = activeController?.signal) => {
    const body = { ...baseForJob(job), ...(activeJob && activeJob.providerRequestId ? { providerRequestId: activeJob.providerRequestId } : {}), stage: String(stage || '').slice(0, 64), progress: Math.max(0, Math.min(100, Number(progress) || 0)) };
    const owner = activeJob;
    assertCurrentLease(owner);
    if (owner.localExecution) body.authorizeLocalAsr = true;
    if (owner.measuredDurationUs) body.measuredDurationUs = owner.measuredDurationUs;
    const started = performance.now();
    const response = await callApi('/transcriptions/fallback/worker/heartbeat', body, { signal });
    // Responses from an old attempt must never renew or cancel the next one.
    if (!owner || owner !== activeJob || signal?.aborted || owner.completionSent) return response;
    assertCurrentLease(owner);
    const data = response?.data ?? response;
    if (response?.success === false) throw nodeError(response.errCode || response.code || 'HEARTBEAT_FAILED', '节点续租未确认');
    if ((data?.attemptId && data.attemptId !== body.attemptId)
      || (data?.jobId && data.jobId !== body.jobId)
      || (data?.fencingVersion != null && Number(data.fencingVersion) !== Number(body.fencingVersion))) {
      throw nodeError('LEASE_LOST', '节点租约不匹配');
    }
    if (body.authorizeLocalAsr && owner.localExecution) confirmPermit(owner, body, response, started);
    const expiry = Date.parse(data?.leaseExpiresAt);
    const serverNow = response?.[serverTime];
    const reference = Number.isFinite(serverNow) ? serverNow + 1000 : clock();
    // Older replies may still be useful for legacy heartbeats. They never
    // negotiate a new result transport for a later attempt or renewal.
    if (!(owner.encodingConfirmedAt > started)) {
      owner.resultEncoding = negotiatedResultEncoding(body, response, reference + (performance.now() - started));
      owner.encodingConfirmedAt = started;
    }
    if (!Number.isFinite(expiry)) {
      // A partial response must not turn a confirmed deadline into a fresh
      // five-minute lease. Legacy transports without deadlines keep working.
      if (owner.confirmedExpiry) {
        throw nodeError('HEARTBEAT_UNCONFIRMED', '续租响应缺少租约时间');
      }
      if (owner.leaseDeadline != null && response?.success !== true) return response;
    } else {
      if (owner.confirmedExpiry && expiry <= owner.confirmedExpiry) return response;
      owner.confirmedExpiry = expiry;
    }
    // Count from the send instant. Server Date has one-second resolution.
    // A late or out-of-order renewal cannot shorten the newer confirmed lease.
    const budget = Number.isFinite(expiry)
      ? Math.min(JOB_LEASE_MS, expiry - reference)
      : JOB_LEASE_MS;
    const deadline = started + budget;
    if (!owner.leaseDeadline || deadline > owner.leaseDeadline) {
      owner.leaseDeadline = deadline;
      clearTimeout(leaseTimer);
      const expire = () => {
        if (owner !== activeJob || owner.leaseDeadline !== deadline || owner.completionSent) return;
        const remaining = deadline - performance.now();
        if (remaining > 0) { leaseTimer = setTimeout(expire, Math.ceil(remaining)); return; }
        owner.leaseRevoked = true;
        lastErrorCode = 'LEASE_LOST';
        activeController.abort();
      };
      expire();
    }
    return response;
  };
  const stopHeartbeat = () => {
    clearTimeout(leaseTimer);
    clearTimeout(activeJob?.permitTimer);
    leaseTimer = null;
    if (activeHeartbeatTimer) clearInterval(activeHeartbeatTimer);
    activeHeartbeatTimer = null;
  };
  const startHeartbeat = (job) => {
    // The initial heartbeat already armed the attempt's lease deadline.
    if (activeHeartbeatTimer) clearInterval(activeHeartbeatTimer);
    const controller = activeController;
    let pending = false;
    activeHeartbeatTimer = setInterval(async () => {
      if (pending || !running || !activeJob || controller !== activeController || controller.signal.aborted) return;
      pending = true;
      try {
        await heartbeat(job, activeJob.stage || 'processing', activeJob.progress || 10);
      } catch (error) {
        // A delayed lease rejection belongs only to the attempt that sent it.
        if (controller !== activeController || controller.signal.aborted || !activeHeartbeatTimer) return;
        lastErrorCode = redactError(error).code;
        if (error && error.code !== 'STALE_HEARTBEAT'
          && (error.code === 'LEASE_LOST' || error.code === 'JOB_CANCELLED'
            || error.code === 'LOCAL_ASR_FORBIDDEN' || error.statusCode === 401 || error.statusCode === 403
            || ['WORKER_UNAUTHORIZED', 'WORKER_ID_MISMATCH', 'WORKER_CAPABILITY_FORBIDDEN'].includes(error.code))) {
          activeJob.leaseRevoked = true;
          controller.abort();
        }
      } finally {
        pending = false;
      }
    }, Math.max(5000, Number(heartbeatIntervalMs) || DEFAULT_HEARTBEAT_INTERVAL_MS));
    if (activeHeartbeatTimer && typeof activeHeartbeatTimer.unref === 'function') activeHeartbeatTimer.unref();
  };
  const complete = async (job, body) => {
    if (activeJob) {
      if (activeJob.leaseRevoked || activeJob.completionSent) return null;
      assertCurrentLease(activeJob);
      if (!['failed', 'submission_unknown'].includes(body.outcome)) throwIfAborted(activeController.signal);
      activeJob.completionSent = true;
    }
    const owner = activeJob;
    const ticket = owner?.retention;
    const send = async payload => {
      let request = { ...baseForJob(job), ...payload };
      if (owner?.resultEncoding && payload.outcome === 'succeeded' && payload.transcription) {
        const codec = require('./result-packet');
        if (owner.resultEncoding === codec.version) {
          request = await codec.stage(codec.encodeWorker(request), part => {
            assertCurrentLease(owner);
            throwIfAborted(activeController.signal);
            return callApi('/transcriptions/fallback/worker/complete', part, { signal: activeController.signal });
          });
        }
        assertCurrentLease(owner);
        throwIfAborted(activeController.signal);
      }
      return callApi('/transcriptions/fallback/worker/complete', request, { signal: null });
    };
    if (body.outcome !== 'succeeded' || !body.transcription || owner?.retention === undefined) return await send(body);
    const hardLimit = sizeError(body);
    if (!hardLimit && !ticket) return await send(body);
    // Never issue a second POST for a lost response. A fresh server lease, an
    // explicit permit and matching bytes are required even for a cache hit.
    // Explicit size denials apply only to the same transport. A new encoding
    // gets its own chance after a legacy rejection on an earlier lease.
    const codec = require('./result-packet');
    const retryScope = owner.resultEncoding === codec.version ? [codec.version, body] : body;
    const tooLarge = hardLimit || (ticket?.repeatedOversize(retryScope) ? 'EXCEED_MAX_PAYLOAD_SIZE' : '');
    const payload = tooLarge ? { phase: body.phase, backend: body.backend, outcome: 'failed',
      error: { code: tooLarge, stage: owner.stage, retryable: !hardLimit,
        message: '转写结果超过回传限制，尚未确认保存。' } } : body;
    try {
      assertCurrentLease(owner);
      throwIfAborted(activeController.signal);
      const reply = await send(payload);
      if (reply?.success === false) throw nodeError(reply.errCode || reply.code || 'COMPLETION_UNCONFIRMED', '回传未确认');
      const ack = reply?.data;
      if (reply?.success !== true || ack?.jobId !== job.jobId || ack.attemptId !== job.attemptId
        || ack.fencingVersion !== job.fencingVersion || (tooLarge ? ack.status !== 'failed' : ack.status !== 'succeeded')) {
        throw nodeError('COMPLETION_UNCONFIRMED', '回传未确认');
      }
      lastErrorCode = tooLarge;
      if (!tooLarge || hardLimit || !ack.retryable) ticket?.forget();
      return reply;
    } catch (error) {
      const denied = error?.statusCode === 413 || ['HTTP_413', 'EXCEED_MAX_PAYLOAD_SIZE'].includes(error?.code);
      if (!running || stopRequested || activeJob !== owner || owner.leaseRevoked || activeController.signal.aborted
        || ['LEASE_LOST', 'JOB_CANCELLED', 'LOCAL_ASR_FORBIDDEN', 'JOB_NOT_FOUND'].includes(error?.code)
        || [401, 403, 404, 409].includes(error?.statusCode)) ticket?.forget();
      else if (!tooLarge && ticket?.hasText()) ticket.retain(retryScope, denied);
      throw error;
    }
  };
  const handoffCapturedMedia = async (job, inputPath) => {
    const owner = activeJob;
    owner.stage = 'acquiring';
    owner.progress = 55;
    const uploaded = await watch('media-handoff', activeController.signal, ({ signal, onProgress }) =>
      plugin.uploadWorkerMediaForJob(inputPath, job, {
        signal, onProgress, workerConfig: config, aacSamples: owner.aacSamples,
        request: (route, payload, options) => {
          throwIfAborted(signal);
          assertCurrentLease(owner);
          // recoverMediaUpload may retry the same idempotent upload completion.
          // Never follow it with a contradictory worker/complete failure.
          if (route === '/transcriptions/fallback/worker/media/complete') {
            watch.assertAvailable(route);
            owner.completionSent = true;
          }
          return callApi(route, owner.measuredDurationUs ? { ...payload, measuredDurationUs: owner.measuredDurationUs } : payload, { ...options, signal });
        },
        beforeComplete: async () => {
          throwIfAborted(signal);
          assertCurrentLease(owner);
          await heartbeat(job, 'acquiring', 90, signal);
        },
      }));
    stopHeartbeat();
    return uploaded.completion;
  };
  const transcribeCapturedMedia = async (job, inputPath) => {
    await measure(job, inputPath);
    // Idle operator ASR handles the file on this computer. Upload only when
    // local capacity is unavailable; never require a round-trip for idle ASR.
    if (getCapabilities().includes('media_handoff') && (!getCapabilities().includes('local_asr') || inlineAsrBlocked())) {
      return await handoffCapturedMedia(job, inputPath);
    }
    if (!plugin || typeof plugin.transcodeCloudFallbackMediaToMp3 !== 'function'
      || (typeof plugin.runOperatorLocalTranscription !== 'function' && typeof plugin.runLocalTranscription !== 'function')) {
      throw nodeError('OPERATOR_ASR_HANDLER_UNAVAILABLE', '运营节点本地转写能力未就绪', { retryable: true });
    }
    if (typeof plugin.isOperatorLocalAsrAvailable === 'function' && !plugin.isOperatorLocalAsrAvailable()) {
      if (getCapabilities().includes('media_handoff')) return await handoffCapturedMedia(job, inputPath);
      throw nodeError('OPERATOR_ASR_BUSY', '运营节点本地转写正忙', { retryable: true });
    }
    const prepared = await watch('media-transcode', activeController.signal,
      ({ signal }) => plugin.transcodeCloudFallbackMediaToMp3(inputPath, { signal, aacSamples: activeJob.aacSamples }), { onLate: discardLateMedia });
    const asrPath = String(prepared && prepared.path || '').trim();
    if (!asrPath) throw nodeError('OPERATOR_MEDIA_TRANSCODE_EMPTY', '运营节点未准备好本地转写音频', { retryable: true });
    try {
      activeJob.stage = 'acquiring';
      activeJob.progress = 55;
      const runLocalAsr = (file, options) => runClaimedAsr(job, file, options);
      let result;
      try { result = await watch('media-local-asr', activeController.signal, ({ signal }) => runLocalAsr(asrPath, {
        inputPath: asrPath,
        originalMediaPath: inputPath,
        signal,
        includeQualityDetails: true,
        recordId: '',
        sourceUrl: String(job && job.sourceUrl || ''),
        operatorNode: true,
      }), { localAsr: true }); } catch (error) {
        if (error?.operatorPermitRejected) throw error;
        if (silence.confirmed(error) && !activeController.signal.aborted && !activeJob.leaseRevoked) {
          stopHeartbeat();
          return await complete(job, { phase: 'media', backend: 'local_whisper_cpp', ...silence.outcome(error.noSpeechEvidence) });
        }
        // An old adapter may declare no speech without supplying proof.
        // Keep its original terminal state but never upgrade it to verified.
        if (error?.code === 'LOCAL_ASR_NO_SPEECH' && error.noSpeech === true && error.retryable === false
          && !activeController.signal.aborted && !activeJob.leaseRevoked) {
          stopHeartbeat();
          return await complete(job, { phase: 'media', backend: 'local_whisper_cpp', outcome: 'no_speech' });
        }
        // Authorization failure must not trigger an upload or a provider fallback.
        if (error?.operatorPermitRejected || ['LOCAL_ASR_FORBIDDEN', 'LEASE_LOST', 'JOB_CANCELLED'].includes(error?.code)) throw error;
        // Capacity may be acquired by the foreground or another ASR lane
        // during capture. Keep the captured file and hand it off in this job.
        if (error && error.name !== 'AbortError' && !activeController.signal.aborted
          && getCapabilities().includes('media_handoff')) return await handoffCapturedMedia(job, asrPath);
        throw error;
      }
      const transcription = String(result && typeof result === 'object' ? result.transcription : result || '').trim();
      if (!transcription) {
        if (getCapabilities().includes('media_handoff') && !activeController.signal.aborted) return await handoffCapturedMedia(job, asrPath);
        throw nodeError('OPERATOR_ASR_EMPTY', '运营节点本地转写结果为空', { retryable: true });
      }
      activeJob.progress = 100;
      stopHeartbeat();
      // URL jobs are completed by the Obsidian plugin node itself. The media
      // stays on that node; only the Markdown transcript returns to CloudBase.
      return await complete(job, {
        phase: 'media',
        backend: 'local_whisper_cpp',
        outcome: 'succeeded',
        transcription,
        ...(Array.isArray(result && result.transcriptionSegments) && result.transcriptionSegments.length
          ? { transcriptionSegments: result.transcriptionSegments } : {}),
      });
    } finally {
      if (prepared && prepared.owned === true && asrPath !== inputPath) {
        await cleanup(asrPath);
      }
    }
  };
  // Optional capabilities are negotiated, never assumed. A deployment whose
  // node registry predates one of them rejects the whole worker request
  // (WORKER_CAPABILITY_FORBIDDEN), which would take the node offline the moment
  // a new plugin starts. Drop the rejected optional capability and retry, so an
  // older server keeps receiving everything the plugin already supported.
  const rejectedCapabilities = capacity.rejectedCapabilities;
  const getCapabilities = () => {
    const capabilities = ['media_acquire'];
    if (!rejectedCapabilities.has('media_handoff') && plugin && typeof plugin.uploadWorkerMediaForJob === 'function') capabilities.push('media_handoff');
    if (!rejectedCapabilities.has(XIAOHONGSHU_CAPABILITY)
      && plugin && typeof plugin.acquireOperatorXiaohongshuContent === 'function') {
      capabilities.push(XIAOHONGSHU_CAPABILITY);
    }
    // ffmpeg is what turns a downloaded video into the audio the ASR stage
    // needs. A node without it must not claim media jobs.
    if (!rejectedCapabilities.has(MEDIA_TRANSCODE_CAPABILITY)
      && plugin && typeof plugin.getLocalAsrInstallStatus === 'function') {
      try {
        const asrStatus = plugin.getLocalAsrInstallStatus();
        const systemFfmpeg = typeof plugin.resolveSystemFfmpegPath === 'function' ? plugin.resolveSystemFfmpegPath() : '';
        if ((asrStatus && asrStatus.ffmpegPath) || systemFfmpeg) capabilities.push(MEDIA_TRANSCODE_CAPABILITY);
      } catch (_error) { /* capability stays off */ }
    }
    if (!rejectedCapabilities.has(WECHAT_ARTICLE_CAPABILITY)
      && plugin && typeof plugin.acquireOperatorWechatArticleContent === 'function') {
      capabilities.push(WECHAT_ARTICLE_CAPABILITY);
    }
    if (!rejectedCapabilities.has(TOUTIAO_ARTICLE_CAPABILITY)
      && plugin && typeof plugin.acquireOperatorToutiaoArticleContent === 'function') {
      capabilities.push(TOUTIAO_ARTICLE_CAPABILITY);
    }
    if (!rejectedCapabilities.has(ZHIHU_ARTICLE_CAPABILITY)
      && plugin && typeof plugin.acquireOperatorZhihuArticleContent === 'function') {
      capabilities.push(ZHIHU_ARTICLE_CAPABILITY);
    }
    if (!rejectedCapabilities.has(WECHAT_CHANNELS_CAPABILITY)
      && plugin && typeof plugin.acquireOperatorWechatChannelsMediaToTempFile === 'function') {
      capabilities.push(WECHAT_CHANNELS_CAPABILITY);
    }
    if (!rejectedCapabilities.has(BILIBILI_CAPABILITY)
      && plugin && typeof plugin.hydrateBilibiliTranscript === 'function') capabilities.push(BILIBILI_CAPABILITY);
    if (!rejectedCapabilities.has(XIAOYUZHOU_CAPABILITY)
      && plugin && typeof plugin.hydrateXiaoyuzhouTranscript === 'function') capabilities.push(XIAOYUZHOU_CAPABILITY);
    // Doubao is available only when this node has a configured API key and the
    // plugin exposes the ASR handler. Never claim overflow work it cannot run.
    if (!rejectedCapabilities.has(DOUBAO_CAPABILITY)
      && plugin && typeof plugin.runOperatorDoubaoTranscription === 'function'
      && (typeof plugin.isOperatorDoubaoAvailable === 'function' ? plugin.isOperatorDoubaoAvailable() : plugin.settings && String(plugin.settings.doubaoAsrApiKey || '').trim())) {
      capabilities.push(DOUBAO_CAPABILITY);
    }
    try {
      if (!rejectedCapabilities.has('local_asr')
        && plugin && typeof plugin.getLocalAsrInstallStatus === 'function'
        && (typeof plugin.getOperatorLocalAsrInstallStatus === 'function'
          ? plugin.getOperatorLocalAsrInstallStatus() : plugin.getLocalAsrInstallStatus()).ready === true
        && (typeof plugin.isOperatorLocalAsrAvailable !== 'function' || plugin.isOperatorLocalAsrAvailable())) capabilities.push('local_asr');
    } catch (_) { /* A missing local component is not advertised as capable. */ }
    if (!rejectedCapabilities.has('x_video') && capabilities.includes('local_asr')
      && typeof plugin.acquireOperatorXVideoContent === 'function') capabilities.push('x_video');
    // A retryable worker failure consumes the server's finite retry budget.
    // Withdraw a blocked route before claim rather than failing untouched jobs.
    // Keep media_handoff as the topology flag for three independent slots.
    const withdrawn = new Set();
    if (controlBlocked('media')) withdrawn.add('media_acquire');
    if (controlBlocked('doubao') || blocked('doubao', 'doubao', 'doubao-submit', 'doubao-query')) withdrawn.add('doubao');
    if (controlBlocked('local_asr') || blocked('local_asr', 'controlled-media', 'media-integrity', 'local-asr')) {
      withdrawn.add('local_asr');
      withdrawn.add('x_video');
    }
    for (const capability of [XIAOHONGSHU_CAPABILITY, WECHAT_ARTICLE_CAPABILITY, TOUTIAO_ARTICLE_CAPABILITY,
      ZHIHU_ARTICLE_CAPABILITY, WECHAT_CHANNELS_CAPABILITY, BILIBILI_CAPABILITY, XIAOYUZHOU_CAPABILITY]) {
      if (blocked('media', capability)) withdrawn.add(capability);
    }
    if (blocked('media', 'x')) withdrawn.add('x_video');
    if (blocked('media', workerRoute('media/resolve'))) withdrawn.add(WECHAT_CHANNELS_CAPABILITY);
    // There is no Douyin-specific capability in cfb-worker/v2. Removing
    // media_transcode permits article work while the video path is paused.
    if (blocked('media', 'douyin') || handoffBlocked()
      || (!capabilities.includes('media_handoff') && inlineAsrBlocked())) withdrawn.add(MEDIA_TRANSCODE_CAPABILITY);
    return capabilities.filter(capability => !withdrawn.has(capability));
  };
  const withCapabilityNegotiation = async (send, isCurrent = () => true) => {
    const offered = getCapabilities();
    try {
      return await send(offered);
    } catch (error) {
      if (!error || error.code !== 'WORKER_CAPABILITY_FORBIDDEN') throw error;
    }
    // Probe only the idempotent capacity endpoint, never the claim endpoint.
    // Do not remove earlier supported capabilities just because a later one
    // is forbidden. Publish the negotiated set only after the final heartbeat.
    const accepted = offered.includes('media_acquire') ? ['media_acquire'] : [];
    const rejected = [];
    await send(accepted);
    for (const candidate of offered.filter(c => c !== 'media_acquire')) {
      try {
        await send([...accepted, candidate]);
        accepted.push(candidate);
      } catch (error) {
        if (!error || error.code !== 'WORKER_CAPABILITY_FORBIDDEN') throw error;
        rejected.push(candidate);
      }
    }
    const result = await send(accepted);
    if (!isCurrent()) throw Object.assign(new Error('Operator node stopped'), { code: 'OPERATOR_NODE_STOPPED' });
    for (const candidate of rejected) {
      rejectedCapabilities.add(candidate);
      lastErrorCode = 'WORKER_CAPABILITY_DOWNGRADED';
      try { logger({ type: 'capability-downgraded', capability: candidate }); } catch (_) { /* advisory */ }
    }
    return result;
  };
  const stopCapacityHeartbeat = () => {
    capacity.participants.delete(capacityParticipant);
    if (capacity.participants.size) return;
    capacity.generation += 1;
    if (capacity.timer !== null) clearCapacityTimer(capacity.timer);
    capacity.timer = null;
    if (capacity.controller && !capacity.controller.signal.aborted) capacity.controller.abort();
    capacity.controller = null;
    capacity.inFlight = null;
    capacity.ready = false;
  };
  const sendCapacityHeartbeat = async () => {
    if (!capacity.participants.size) return false;
    if (capacity.inFlight) return await capacity.inFlight;
    const controller = new AbortController();
    const generation = capacity.generation;
    capacity.controller = controller;
    const isCurrent = () => capacity.generation === generation && !controller.signal.aborted && capacity.participants.size > 0;
    // Assign inFlight before running a request that can fail synchronously.
    const attempt = Promise.resolve().then(async () => {
      try {
        await withCapabilityNegotiation(async (capabilities) => {
          if (!isCurrent()) throw Object.assign(new Error('Operator node stopped'), { code: 'OPERATOR_NODE_STOPPED' });
          const result = await callApi('/transcriptions/fallback/worker/capacity', {
            workerId: config.workerId,
            protocolVersion: WORKER_PROTOCOL_VERSION,
            capabilities,
            durationPolicyVersion: 1,
            runtimeCapabilities: capabilities,
            availableCapabilities: capabilities,
            phases: ['media', 'asr'],
            capacitySlots: capabilities.includes('media_handoff') ? 3 : 1,
            activeSlots: [...capacity.participants].filter(isActive => isActive()).length,
          }, { signal: controller.signal });
          if (!isCurrent()) throw Object.assign(new Error('Operator node stopped'), { code: 'OPERATOR_NODE_STOPPED' });
          return result;
        }, isCurrent);
        if (!isCurrent()) return false;
        capacity.ready = true;
        return true;
      } catch (error) {
        if (!isCurrent()) return false;
        capacity.ready = false;
        lastErrorCode = redactError(error).code;
        try { logger({ type: 'capacity-heartbeat-failed', code: lastErrorCode }); } catch (_) { /* advisory */ }
        return false;
      } finally {
        if (capacity.controller === controller) capacity.controller = null;
        if (capacity.inFlight === attempt) capacity.inFlight = null;
      }
    });
    capacity.inFlight = attempt;
    return await attempt;
  };
  const startCapacityHeartbeat = () => {
    capacity.participants.add(capacityParticipant);
    if (capacity.timer !== null) return;
    void sendCapacityHeartbeat().catch(() => {});
    capacity.timer = setCapacityTimer(() => {
      void sendCapacityHeartbeat().catch(() => {});
    }, Math.max(5000, Number(capacityHeartbeatIntervalMs) || DEFAULT_HEARTBEAT_INTERVAL_MS));
    if (capacity.timer && typeof capacity.timer.unref === 'function') capacity.timer.unref();
  };
  const failBody = (error, stage, { shutdown = false } = {}) => ({
    // Closing an operator node must release the lease for another node. It is
    // retryable work, never a user cancellation terminal state.
    outcome: activeJob && activeJob.submissionStarted && error?.providerDefinitive !== true ? 'submission_unknown' : shutdown ? 'failed' : error && error.noSpeech === true ? 'no_speech' : 'failed',
    ...(activeJob && activeJob.providerRequestId ? { providerRequestId: activeJob.providerRequestId } : {}),
    phase: String(activeJob && activeJob.phase || '').trim() || 'asr',
    backend: String(activeJob && activeJob.backend || '').trim() || undefined,
    error: {
      ...(shutdown ? { code: 'OPERATOR_NODE_STOPPED' } : redactError(error)),
      message: shutdown ? '运营节点已停止，任务可由其他节点继续'
        : error && error.linkExpired === true && String(error.message || '').trim()
          ? String(error.message).trim()
          : `运营节点任务处理失败（${String(stage || 'unknown').slice(0, 32)}：${classifyFailureReason(error)}）`,
      // A retired share link is answered by asking the user for a new one; every
      // other failure may succeed on another node or a later attempt.
      retryable: error && (error.linkExpired === true || error.retryable === false) ? false : true,
      stage: String(stage || '').slice(0, 64),
    },
  });
  const processJob = async (job) => {
    const phase = String(job && job.phase || '').trim();
    const base = baseForJob(job);
    if (!base.jobId || !base.attemptId || !base.leaseToken) throw nodeError('OPERATOR_JOB_INVALID', '运营节点任务租约无效');
    if (!['media', 'asr'].includes(phase)) throw nodeError('OPERATOR_JOB_PHASE_INVALID', '运营节点任务阶段无效');
    const mediaPlatform = phase === 'media' ? resolveMediaSourcePlatform(job) : '';
    if (phase === 'media' && !mediaPlatform) {
      // Release the lease instead of leaving it to expire: a job this node can
      // never process would otherwise come straight back on the next claim.
      await complete(job, {
        phase: 'media',
        outcome: 'failed',
        error: {
          code: 'OPERATOR_MEDIA_SOURCE_INVALID',
          message: '运营节点只处理受控平台媒体任务',
          retryable: false,
          stage: 'acquiring',
        },
      });
      return null;
    }
    if (phase === 'asr' && !/^https?:\/\//i.test(String(job.controlledMediaUrl || '').trim())) {
      throw nodeError('OPERATOR_CONTROLLED_MEDIA_REQUIRED', '运营节点 ASR 缺少受控媒体地址', { retryable: false });
    }
    if (phase === 'asr' && String(job.backend || '').trim() === DOUBAO_CAPABILITY
      && (!plugin || typeof plugin.runOperatorDoubaoTranscription !== 'function'
        || !(typeof plugin.isOperatorDoubaoAvailable === 'function' ? plugin.isOperatorDoubaoAvailable() : plugin.settings && String(plugin.settings.doubaoAsrApiKey || '').trim()))) {
      throw nodeError('OPERATOR_DOUBAO_ASR_UNAVAILABLE', '运营节点未配置可用的豆包转写能力', { retryable: true });
    }
    activeController = new AbortController();
    const acquire = start => watch(mediaPlatform, activeController.signal, start, { onLate: discardLateMedia });
    activeJob = { phase, backend: String(job.backend || '').trim(), stage: 'acquiring', progress: 5 };
    let tempPath = '';
    try {
      await heartbeat(job, 'acquiring', 5);
      throwIfAborted(activeController.signal);
      startHeartbeat(job);
      if (phase === 'media' && mediaPlatform === 'xiaohongshu') {
        if (!plugin || typeof plugin.acquireOperatorXiaohongshuContent !== 'function') {
          throw nodeError('OPERATOR_MEDIA_HANDLER_UNAVAILABLE', '运营节点小红书抓取能力未就绪', { retryable: true });
        }
        const acquired = await acquire(options => plugin.acquireOperatorXiaohongshuContent(job.sourceUrl, options));
        // A graphic note has no audio to transcribe. Its answer is the article
        // itself, so the media phase completes with extracted content and the
        // job never advances to ASR.
        if (acquired && acquired.kind === 'content') {
          const content = acquired.content && typeof acquired.content === 'object' ? acquired.content : null;
          const markdown = String(content && content.markdown || '').trim();
          const imageUrls = Array.isArray(content && content.imageUrls) ? content.imageUrls : [];
          if (!markdown && !imageUrls.length) {
            throw nodeError('OPERATOR_XIAOHONGSHU_EMPTY', '运营节点未提取到小红书图文内容', { retryable: true });
          }
          activeJob.progress = 100;
          stopHeartbeat();
          return await complete(job, { phase: 'media', outcome: 'succeeded', content });
        }
        const videoPath = String(acquired && acquired.tempPath || '').trim();
        if (!videoPath) throw nodeError('OPERATOR_XIAOHONGSHU_EMPTY', '运营节点未取得小红书视频文件', { retryable: true });
        tempPath = videoPath;
        activeJob.progress = 45;
        return await transcribeCapturedMedia(job, tempPath);
      }
      if (phase === 'media' && mediaPlatform === 'wechat_article') {
        if (!plugin || typeof plugin.acquireOperatorWechatArticleContent !== 'function') {
          throw nodeError('OPERATOR_MEDIA_HANDLER_UNAVAILABLE', '运营节点公众号抓取能力未就绪', { retryable: true });
        }
        const article = await acquire(options => plugin.acquireOperatorWechatArticleContent(job.sourceUrl, options));
        const articleContent = article && article.content;
        if (!articleContent || !String(articleContent.markdown || '').trim()) {
          throw nodeError('OPERATOR_WECHAT_ARTICLE_EMPTY', '运营节点未提取到公众号正文', { retryable: true });
        }
        activeJob.progress = 100;
        stopHeartbeat();
        return await complete(job, { phase: 'media', outcome: 'succeeded', content: articleContent });
      }
      if (phase === 'media' && mediaPlatform === 'toutiao_article') {
        if (!plugin || typeof plugin.acquireOperatorToutiaoArticleContent !== 'function') {
          throw nodeError('OPERATOR_MEDIA_HANDLER_UNAVAILABLE', '运营节点今日头条抓取能力未就绪', { retryable: true });
        }
        const article = await acquire(options => plugin.acquireOperatorToutiaoArticleContent(job.sourceUrl, options));
        const articleContent = article && article.content;
        if (!articleContent || !String(articleContent.markdown || '').trim()) {
          throw nodeError('OPERATOR_TOUTIAO_ARTICLE_EMPTY', '运营节点未提取到今日头条正文', { retryable: true });
        }
        activeJob.progress = 100;
        stopHeartbeat();
        return await complete(job, { phase: 'media', outcome: 'succeeded', content: articleContent });
      }
      if (phase === 'media' && mediaPlatform === 'zhihu_article') {
        if (!plugin || typeof plugin.acquireOperatorZhihuArticleContent !== 'function') {
          throw nodeError('OPERATOR_MEDIA_HANDLER_UNAVAILABLE', '运营节点知乎抓取能力未就绪', { retryable: true });
        }
        const article = await acquire(options => plugin.acquireOperatorZhihuArticleContent(job.sourceUrl, options));
        if (activeController.signal.aborted) throw nodeError('OPERATOR_NODE_STOPPED', '知乎文章获取已停止');
        const articleContent = article && article.content;
        if (!articleContent || !String(articleContent.markdown || '').trim()) {
          throw nodeError('OPERATOR_ZHIHU_ARTICLE_EMPTY', '运营节点未提取到知乎正文', { retryable: true });
        }
        activeJob.progress = 100;
        stopHeartbeat();
        return await complete(job, { phase: 'media', outcome: 'succeeded', content: articleContent });
      }
      if (phase === 'media' && mediaPlatform === 'x') {
        const result = await acquire(options => plugin.acquireOperatorXVideoContent(job.sourceUrl, {
          ...options, transcribe: (file, opts) => runClaimedAsr(job, file, opts),
          ...(job.durationPolicyVersion === 1 ? { preflight: file => measure(job, file, options.signal) } : {}),
        }));
        if (activeController.signal.aborted) throw Object.assign(new Error('Operator stopped'), { name: 'AbortError' });
        if (!result?.content?.markdown || result.status !== 'no_speech' && result.resultKind !== 'content' && !result.transcription) throw nodeError('X_VIDEO_RESULT_INCOMPLETE', 'X 视频未完整处理', { retryable: true });
        stopHeartbeat();
        if (result.status === 'no_speech') {
          if (result.noSpeechEvidence !== 'all-x-videos-verified' || result.transcription
            || !result.content.videoCount || result.content.noSpeechVideoCount !== result.content.videoCount) {
            throw nodeError('X_VIDEO_RESULT_INCOMPLETE', 'X 视频无语音证据不足', { retryable: true });
          }
          return await complete(job, { phase: 'media', ...silence.outcome(result.noSpeechEvidence),
            resultKind: 'no_speech', content: result.content });
        }
        return await complete(job, { phase: 'media', outcome: 'succeeded', resultKind: result.resultKind, transcription: result.transcription, content: result.content });
      }
      if (phase === 'media' && mediaPlatform === 'wechat_channels') {
        if (!plugin || typeof plugin.acquireOperatorWechatChannelsMediaToTempFile !== 'function') {
          throw nodeError('OPERATOR_MEDIA_HANDLER_UNAVAILABLE', '运营节点视频号原生提取能力未就绪', { retryable: true });
        }
        tempPath = await acquire(({ signal, onProgress }) => plugin.acquireOperatorWechatChannelsMediaToTempFile(job.sourceUrl, {
          signal, onProgress,
          resolvePublicPreview: async () => {
            throwIfAborted(signal);
            try {
              const response = await callApi('/transcriptions/fallback/worker/media/resolve', baseForJob(job), { signal, timeoutMs: 45000 });
              return response?.data?.mediaUrl;
            } catch (error) {
              if (['PRO_REQUIRED', 'RECORD_GENERATION_CONFLICT', 'CHANNELS_RESOLVE_INELIGIBLE',
                'JOB_NOT_FOUND', 'LEASE_LOST', 'MEDIA_LEASE_REQUIRED', 'WORKER_CAPABILITY_FORBIDDEN'].includes(error?.code)) {
                error.retryable = false;
              }
              throw error;
            }
          },
        }));
        if (!tempPath) throw nodeError('OPERATOR_MEDIA_ACQUIRE_EMPTY', '运营节点未能从视频号原链接获取媒体', { retryable: true });
        activeJob.progress = 45;
        return await transcribeCapturedMedia(job, tempPath);
      }
      if (phase === 'media' && ['bilibili', 'xiaoyuzhou'].includes(mediaPlatform)
        && (job.durationPolicyVersion === 1 || runLeasedLocalAsr || getCapabilities().includes('media_handoff')) && typeof plugin.acquireOperatorNativePlatformContent === 'function') {
        const captured = await acquire(options => plugin.acquireOperatorNativePlatformContent(mediaPlatform, job.sourceUrl, options));
        if (captured.transcription) {
          stopHeartbeat();
          return await complete(job, { phase: 'media', outcome: 'succeeded', resultKind: 'native_subtitle', transcription: captured.transcription });
        }
        tempPath = captured.tempPath;
        if (!tempPath) throw nodeError('OPERATOR_MEDIA_ACQUIRE_EMPTY', '运营节点未取得音频', { retryable: true });
        return await transcribeCapturedMedia(job, tempPath);
      }
      if (phase === 'media' && ['bilibili', 'xiaoyuzhou'].includes(mediaPlatform)) {
        const methodName = mediaPlatform === 'bilibili' ? 'hydrateBilibiliTranscript' : 'hydrateXiaoyuzhouTranscript';
        if (!plugin || typeof plugin[methodName] !== 'function') {
          throw nodeError('OPERATOR_MEDIA_HANDLER_UNAVAILABLE', '运营节点原生平台提取能力未就绪', { retryable: true });
        }
        const sourceUrl = String(job.sourceUrl || '').trim();
        const sourceRecord = {
          _id: String(job.recordId || job.jobId),
          type: 'webpage',
          content: sourceUrl,
          metadata: { url: sourceUrl, title: String(job.title || ''), platform: mediaPlatform === 'bilibili' ? 'B站' : '小宇宙' },
        };
        if (job.durationPolicyVersion === 1) {
          // Older extractors may still find native subtitles. Capture them
          // before the legacy method can start any unmetered transcription.
          const reader = Object.create(plugin);
          reader.buildTranscriptRecordFromMedia = async (_record, media) => media;
          const captured = await acquire(options => reader[methodName](sourceRecord, sourceUrl, null, '', options));
          const subtitle = String(captured?.subtitleText || '').trim();
          if (!subtitle) throw duration.rejection();
          stopHeartbeat();
          return await complete(job, { phase: 'media', outcome: 'succeeded', resultKind: 'native_subtitle', transcription: subtitle });
        }
        const result = await acquire(options => plugin[methodName](sourceRecord, sourceUrl, null, String(job.title || ''), {
          ...options, forceLocal: true, operatorNode: true,
        }));
        const metadata = result && result.metadata && typeof result.metadata === 'object' ? result.metadata : {};
        const transcription = String(metadata.transcription || '').trim();
        if (silence.evidence.has(metadata.noSpeechEvidence)
          && require('./transcription-quality-utils').isRecognizedNoSpeechMetadata(metadata)) {
          stopHeartbeat();
          return await complete(job, { phase: 'media', backend: 'local_whisper_cpp', ...silence.outcome(metadata.noSpeechEvidence) });
        }
        if (metadata.transcriptionStatus !== 'success' || !transcription) {
          throw nodeError('OPERATOR_NATIVE_TRANSCRIPTION_FAILED', String(metadata.transcriptionError || '运营节点原生平台转写未成功'), { retryable: true });
        }
        activeJob.progress = 100;
        stopHeartbeat();
        return await complete(job, { phase: 'media', backend: 'local_whisper_cpp', outcome: 'succeeded', transcription });
      }
      if (phase === 'media') {
        if (!plugin || typeof plugin.acquireOperatorDouyinMediaToTempFile !== 'function') {
          throw nodeError('OPERATOR_MEDIA_HANDLER_UNAVAILABLE', '运营节点媒体能力未就绪', { retryable: true });
        }
        // A Douyin graphic note has no media to download; its answer is the
        // note content, handled the same way as a Xiaohongshu graphic note.
        if (typeof plugin.acquireOperatorDouyinNoteContent === 'function') {
          let noteCapture = null;
          try {
            noteCapture = await acquire(options => plugin.acquireOperatorDouyinNoteContent(job.sourceUrl, options));
          } catch (noteError) {
            if (noteError?.name === 'AbortError' || ['OPERATOR_MEDIA_STALLED', 'LEASE_LOST', 'JOB_CANCELLED'].includes(noteError?.code)) throw noteError;
            noteCapture = null;
          }
          if (noteCapture && noteCapture.content) {
            activeJob.progress = 100;
            stopHeartbeat();
            return await complete(job, { phase: 'media', outcome: 'succeeded', content: noteCapture.content });
          }
        }
        tempPath = await acquire(options => plugin.acquireOperatorDouyinMediaToTempFile(job.sourceUrl, options));
        activeJob.progress = 45;
        return await transcribeCapturedMedia(job, tempPath);
      }
      // Re-verify the controlled artifact on either ASR lane. Provider
      // submission must wait for the same bounded preflight as local ASR.
      const loadControlled = async () => {
        tempPath = await watch('controlled-media', activeController.signal, ({ signal, onProgress }) =>
          plugin.downloadMediaToTempFile(job.controlledMediaUrl, { signal, onProgress, maxBytes: MAX_OPERATOR_MEDIA_BYTES }),
        { onLate: discardLateMedia });
        if (typeof plugin.verifyOperatorControlledMediaFile !== 'function') {
          throw nodeError('OPERATOR_MEDIA_INTEGRITY_REQUIRED', '运营节点缺少受控媒体校验能力', { retryable: false });
        }
        await watch('media-integrity', activeController.signal,
          ({ signal }) => plugin.verifyOperatorControlledMediaFile(tempPath, job, { signal }));
        await measure(job, tempPath);
      };
      if (String(job.backend || '').trim() === DOUBAO_CAPABILITY) {
        if (job.durationPolicyVersion === 1) {
          if (job.legacyOwnedFile || !job.mediaSha256 || !job.mediaSize) throw duration.rejection();
          await loadControlled();
        }
        activeJob.stage = 'acquiring';
        activeJob.progress = 45;
        const owner = activeJob;
        const result = await watch('doubao', activeController.signal, ({ signal }) =>
          plugin.runOperatorDoubaoTranscription(String(job.controlledMediaUrl || '').trim(), {
            dispatchEligibleAt: job.dispatchEligibleAt || '',
            jobId: base.jobId,
            workerId: config.workerId, attemptId: base.attemptId, fencingVersion: base.fencingVersion,
            signal,
            // This lane is the sole producer of doubao-submit. Check admission
            // before writing a new attempt or declaring a POST on the server.
            assertSubmitAvailable: () => watch.assertAvailable('doubao-submit'),
            beforeSubmit: async (providerRequestId, alreadySubmitted = false) => {
              throwIfAborted(signal);
              owner.providerRequestId = providerRequestId;
              owner.stage = 'submitting';
              if (alreadySubmitted) owner.submissionStarted = true;
              await heartbeat(job, 'submitting', 45, signal);
              throwIfAborted(signal);
            },
            beforePost: () => { throwIfAborted(signal); assertCurrentLease(owner); owner.submissionStarted = true; },
            watchProviderRequest: (kind, send) => watch('doubao-' + kind, signal, send, { requestMs: 60_000 }),
          }), { provider: true });
        const clearSubmitted = async () => {
          if (typeof plugin.clearOperatorDoubaoTask === 'function') {
            await watch('clear-doubao', null, () => plugin.clearOperatorDoubaoTask(base), { requestMs: 10000 })
              .catch(() => {}); // Server completion is durable.
          }
        };
        if (result?.status === 'no_speech') {
          stopHeartbeat();
          const completed = await complete(job, { phase: 'asr', backend: DOUBAO_CAPABILITY, outcome: 'no_speech', ...silence.providerProof(result, result.providerRequestId), providerRequestId: result.providerRequestId });
          await clearSubmitted();
          return completed;
        }
        const transcription = String(result && typeof result === 'object' ? result.transcription : result || '').trim();
        if (!transcription) throw nodeError('OPERATOR_ASR_EMPTY', '运营节点豆包转写结果为空', { retryable: true });
        activeJob.progress = 100;
        stopHeartbeat();
        const completed = await complete(job, {
          phase: 'asr', backend: DOUBAO_CAPABILITY, outcome: 'succeeded', transcription,
          providerRequestId: result.providerRequestId,
          ...(Array.isArray(result.transcriptionSegments) && result.transcriptionSegments.length
            ? { transcriptionSegments: result.transcriptionSegments } : {}),
        });
        await clearSubmitted();
        return completed;
      }
      if (!plugin || typeof plugin.downloadMediaToTempFile !== 'function'
        || (typeof plugin.runOperatorLocalTranscription !== 'function' && typeof plugin.runLocalTranscription !== 'function')) {
        throw nodeError('OPERATOR_ASR_HANDLER_UNAVAILABLE', '运营节点本地转写能力未就绪', { retryable: true });
      }
      if (typeof plugin.isOperatorLocalAsrAvailable === 'function' && !plugin.isOperatorLocalAsrAvailable()) {
        throw nodeError('OPERATOR_ASR_BUSY', '运营节点本地转写正忙', { retryable: true });
      }
      await loadControlled();
      activeJob.stage = 'transcribing';
      activeJob.progress = 45;
      const runLocalAsr = (file, options) => runClaimedAsr(job, file, options);
      const result = await watch('local-asr', activeController.signal, ({ signal }) => runLocalAsr(tempPath, {
        inputPath: tempPath,
        signal,
        includeQualityDetails: true,
        recordId: '',
        sourceUrl: '',
        operatorNode: true,
      }), { localAsr: true });
      const transcription = String(result && typeof result === 'object' ? result.transcription : result || '').trim();
      if (!transcription) throw nodeError('OPERATOR_ASR_EMPTY', '运营节点本地转写结果为空', { retryable: true });
      activeJob.progress = 100;
      stopHeartbeat();
      return await complete(job, {
        phase: 'asr',
        backend: 'local_whisper_cpp',
        outcome: 'succeeded',
        transcription,
      });
    } catch (error) {
      lastErrorCode = redactError(error).code;
      stopHeartbeat();
      // A lost completion response is not evidence that the server failed.
      if (activeJob.completionSent) throw error;
      if (activeJob.leaseRevoked || ['LEASE_LOST', 'JOB_CANCELLED'].includes(error?.code)
        || (!stopRequested && activeController.signal.aborted)) return null;
      try {
        if (!stopRequested && activeJob.stage === 'transcribing' && silence.confirmed(error)) {
          lastErrorCode = '';
          return await complete(job, { phase: 'asr', backend: 'local_whisper_cpp', ...silence.outcome(error.noSpeechEvidence) });
        }
        return await complete(job, failBody(error, activeJob && activeJob.stage, { shutdown: stopRequested }));
      } catch (completionError) {
        lastErrorCode = redactError(completionError).code;
        throw completionError;
      }
    } finally {
      stopHeartbeat();
      activeJob.retention?.release();
      activeController.abort();
      if (tempPath) await cleanup(tempPath);
      activeController = null;
      activeJob = null;
      completedCount += 1;
    }
  };
  let recoveryCursor = 0;
  let recoveryController = null;
  const recoverProviderResults = async () => {
    if (!plugin || typeof plugin.getOperatorDoubaoPendingTasks !== 'function'
      || typeof plugin.queryOperatorDoubaoTranscription !== 'function' || typeof plugin.clearOperatorDoubaoTask !== 'function') return;
    const all = plugin.getOperatorDoubaoPendingTasks(config.workerId).filter(task => !config.tasksNotBefore
      || Number.isFinite(Date.parse(task.dispatchEligibleAt)) && Date.parse(task.dispatchEligibleAt) >= Date.parse(config.tasksNotBefore));
    if (!all.length) return;
    recoveryCursor %= all.length;
    const batch = [...all.slice(recoveryCursor), ...all.slice(0, recoveryCursor)].slice(0, 5);
    recoveryCursor = (recoveryCursor + batch.length) % all.length;
    recoveryController = new AbortController();
    await reconcileOperatorDoubaoTasks({ tasks: batch, workerId: config.workerId, signal: recoveryController.signal,
      onStatus: code => { lastErrorCode = code; try { logger({ type: "provider-reconciliation", code }); } catch (_) {} },
      query: id => watch('doubao-query', recoveryController.signal,
        () => plugin.queryOperatorDoubaoTranscription(id), { requestMs: 60_000 }),
      reconcile: body => callApi('/transcriptions/fallback/worker/complete', body, { signal: null }),
      clear: task => watch('clear-doubao', recoveryController.signal,
        () => plugin.clearOperatorDoubaoTask(task), { requestMs: 10000 }),
    });
  };
  const poll = async () => {
    if (!running) return;
    // Callers that poll while a poll is already in flight (for example a
    // timer firing next to a manual wake) join the existing attempt instead
    // of receiving an undefined result.
    if (pollInFlight) return await pollInFlight;
    if (activeJob) return;
    // Assign the promise before an unavailable local ASR lane can return
    // synchronously. Otherwise its finally clears the slot before assignment,
    // leaving a settled promise that every future poll would keep joining.
    pollInFlight = Promise.resolve().then(async () => {
      lastPollAt = clock();
      let claimed = false;
      try {
        if (config.tasksNotBefore && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(config.tasksNotBefore)
          || !Number.isFinite(Date.parse(config.tasksNotBefore)))) throw nodeError('INVALID_TASK_CUTOFF', '节点新任务切点无效');
        if (!lane || lane === 'doubao') await recoverProviderResults();
        if (!running || stopRequested) return;
        if ((capacity.inFlight || !capacity.ready) && !(await sendCapacityHeartbeat())) return;
        if (!running || stopRequested) return;
        const offered = getCapabilities();
        if (controlBlocked(lane) || (lane === 'media' && !offered.includes('media_acquire'))
          || (lane === 'local_asr' && !offered.includes('local_asr')) || (lane === 'doubao' && !offered.includes('doubao'))) return;
        const response = await callApi('/transcriptions/fallback/worker/claim', {
          ...(lane ? { phases: [lane === 'media' ? 'media' : 'asr'], backend: lane === 'media' ? '' : lane === 'local_asr' ? 'local_whisper_cpp' : 'doubao' } : {}),
          workerId: config.workerId,
          protocolVersion: WORKER_PROTOCOL_VERSION,
          capabilities: offered,
          durationPolicyVersion: 1,
          runtimeCapabilities: offered,
          availableCapabilities: offered,
          capacitySlots: offered.includes('media_handoff') ? 3 : 1,
          activeSlots: 0,
          limit: 1,
          ...(config.tasksNotBefore ? { tasksNotBefore: config.tasksNotBefore } : {}),
        }, { signal: null });
        if (config.tasksNotBefore && (response?.data?.taskFence?.applied !== true
          || response.data.taskFence.tasksNotBefore !== config.tasksNotBefore)) throw nodeError('TASK_FENCE_UNCONFIRMED', '服务端未确认新任务隔离');
        const jobs = normalizeJobs(response).slice(0, 1);
        if (config.tasksNotBefore && jobs.some(job => !Number.isFinite(Date.parse(job.dispatchEligibleAt))
          || Date.parse(job.dispatchEligibleAt) < Date.parse(config.tasksNotBefore))) throw nodeError('TASK_FENCE_VIOLATION', '历史任务已阻止执行');
        if (jobs.length) {
          claimed = true;
          // A claim can resolve just after plugin shutdown. Release that lease
          // immediately instead of starting media/session work after stop().
          if (!running || stopRequested) {
            try {
              await complete(jobs[0], {
                phase: String(jobs[0] && jobs[0].phase || '').trim() || 'asr',
                backend: String(jobs[0] && jobs[0].backend || '').trim() || undefined,
                outcome: 'failed',
                error: {
                  code: 'OPERATOR_NODE_STOPPED',
                  message: '运营节点已停止，任务可由其他节点继续',
                  retryable: true,
                  stage: 'acquiring',
                },
              });
            } catch (completionError) {
              lastErrorCode = redactError(completionError).code;
            }
            return;
          }
          activePromise = processJob(jobs[0]).catch((error) => {
            lastErrorCode = redactError(error).code;
          }).finally(() => { activePromise = null; });
          await activePromise;
        }
      } catch (error) {
        lastErrorCode = redactError(error).code;
      } finally {
        pollInFlight = null;
        // An empty claim (or a failed one) slows down geometrically so an
        // always-on node does not spend CloudBase quota while the queue is
        // empty. Claiming work resets the interval immediately.
        idleRuns = claimed ? 0 : Math.min(idleRuns + 1, 3);
        const ceiling = Math.max(
          1000,
          Number(maxIdlePollIntervalMs) || DEFAULT_MAX_IDLE_POLL_INTERVAL_MS,
        );
        schedule(Math.min(ceiling, Math.max(1000, Number(pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS) * (2 ** idleRuns)));
      }
    });
    return await pollInFlight;
  };
  return {
    config: { ...config, workerToken: undefined },
    isEnabled: () => config.enabled,
    getSnapshot: snapshot,
    start() {
      if (!config.enabled || running) return false;
      stopRequested = false;
      running = true;
      startCapacityHeartbeat();
      schedule(0);
      return true;
    },
    async stop() {
      running = false;
      stopRequested = true;
      retention.clear();
      if (pollTimer) clearTimer(pollTimer);
      pollTimer = null;
      stopCapacityHeartbeat();
      stopHeartbeat();
      if (recoveryController && !recoveryController.signal.aborted) recoveryController.abort();
      if (activeController && !activeController.signal.aborted) activeController.abort();
      if (activePromise) await activePromise.catch(() => {});
      activePromise = null;
      activeController = null;
      activeJob = null;
      return snapshot();
    },
    poll,
  };
}

// Each lane owns its own lease, abort controller and heartbeat. A long ASR
// request must never stop media acquisition or provider polling.
function createOperatorMediaNode(options = {}) {
  if (!options.plugin || typeof options.plugin.uploadWorkerMediaForJob !== 'function') return createSingleOperatorMediaNode(options);
  const sharedCapacity = createCapacityState();
  const lanes = ['media', 'local_asr', 'doubao'].map(lane => createSingleOperatorMediaNode({ ...options, lane, sharedCapacity }));
  return {
    config: lanes[0].config,
    isEnabled: () => lanes[0].isEnabled(),
    start: () => lanes.map(node => node.start()).some(Boolean),
    poll: () => Promise.all(lanes.map(node => node.poll())),
    stop: async () => { await Promise.all(lanes.map(node => node.stop())); return lanes[0].getSnapshot(); },
    getSnapshot: () => { const snapshots = lanes.map(node => node.getSnapshot()); return { ...snapshots[0], active: snapshots.some(s => s.active), queuedCount: snapshots.reduce((n,s)=>n+s.queuedCount,0), completedCount: snapshots.reduce((n,s)=>n+s.completedCount,0), lanes: snapshots }; },
  };
}

module.exports = {
  OPERATOR_NODE_ENABLED_ENV,
  OPERATOR_NODE_ID_ENV,
  OPERATOR_NODE_TOKEN_ENV,
  OPERATOR_NODE_API_BASE_ENV,
  WORKER_PROTOCOL_VERSION,
  DEFAULT_CAPABILITIES,
  XIAOHONGSHU_CAPABILITY,
  isDouyinSourceUrl,
  isXiaohongshuSourceUrl,
  isWechatArticleSourceUrl,
  WECHAT_ARTICLE_CAPABILITY,
  isToutiaoSourceUrl,
  TOUTIAO_ARTICLE_CAPABILITY,
  MEDIA_TRANSCODE_CAPABILITY,
  DOUBAO_CAPABILITY,
  resolveMediaSourcePlatform,
  isOperatorNodeEnabled,
  readOperatorNodeConfig,
  requestJsonViaNode,
  redactError,
  createOperatorMediaNode,
  negotiatedResultEncoding,
  classifyFailureReason,
};
