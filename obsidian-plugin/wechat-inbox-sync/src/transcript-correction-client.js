'use strict';

const {
  applyCorrectionToSegments,
  buildCorrectionBatches,
  buildCorrectionMessages,
  normalizeCorrectionSegments,
  parseCorrectionResponse,
  validateCorrection,
} = require('./transcript-correction-utils');

const DEFAULT_TIMEOUT_MS = 30000;
// Terms the local models reliably mis-hear. Keeping them out of the ASR text
// is the single largest accuracy win for Obsidian-style content.
const DEFAULT_GLOSSARY = [
  'Obsidian',
  'Notion',
  'PARA',
  'Claude Code',
  'Codex',
  'Netcatty',
  'Termius',
];

function readString(value) {
  return String(value || '').trim();
}

function resolveGlossary(glossary) {
  const custom = (Array.isArray(glossary) ? glossary : [])
    .map((term) => readString(term))
    .filter(Boolean);
  return custom.length ? custom : DEFAULT_GLOSSARY;
}

function resolveCorrectionProvider(settings = {}, options = {}) {
  if (typeof options.cloudRequest === 'function' && settings.aiCorrectionCloud !== false) {
    return {
      name: 'cloudbase-hunyuan',
      cloud: true,
    };
  }
  const deepseekKey = readString(settings.deepseekApiKey);
  if (deepseekKey) {
    return {
      name: 'deepseek',
      url: readString(settings.deepseekBaseUrl) || 'https://api.deepseek.com/v1/chat/completions',
      model: readString(settings.deepseekModel) || 'deepseek-chat',
      apiKey: deepseekKey,
    };
  }
  const aliyunKey = readString(settings.aliyunApiKey);
  if (aliyunKey) {
    return {
      name: 'aliyun',
      url: readString(settings.aliyunBaseUrl) || 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
      model: readString(settings.aliyunModel) || 'qwen3.5-omni-plus',
      apiKey: aliyunKey,
    };
  }
  return null;
}

function readResponseContent(response) {
  const json = response && response.json;
  if (json && Array.isArray(json.choices) && json.choices[0] && json.choices[0].message) {
    return json.choices[0].message.content;
  }
  if (json && json.output && typeof json.output.text === 'string') return json.output.text;
  if (response && typeof response.text === 'string') {
    try {
      const parsed = JSON.parse(response.text);
      if (parsed && Array.isArray(parsed.choices) && parsed.choices[0] && parsed.choices[0].message) {
        return parsed.choices[0].message.content;
      }
    } catch (_) { /* fall through */ }
  }
  return '';
}

function withTimeout(promise, timeoutMs) {
  const ms = Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => {
        const error = new Error('AI correction timed out');
        error.code = 'CORRECTION_TIMEOUT';
        reject(error);
      }, ms);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }),
  ]);
}

async function requestCorrectionBatch({ batch, before, after, glossary, provider, requestUrl, timeoutMs }) {
  const messages = buildCorrectionMessages(batch, { before, after, glossary });
  const chars = batch.reduce((total, segment) => total + Array.from(segment.text).length, 0);
  const body = {
    model: provider.model,
    messages,
    temperature: 0,
    max_tokens: Math.min(4096, Math.max(512, chars * 2 + 512)),
  };
  const response = await withTimeout(requestUrl({
    url: provider.url,
    method: 'POST',
    contentType: 'application/json',
    headers: { Authorization: `Bearer ${provider.apiKey}` },
    body: JSON.stringify(body),
    throw: false,
  }), timeoutMs);
  if (response && Number(response.status) >= 400) {
    const error = new Error(`AI correction HTTP ${response.status}`);
    error.code = 'CORRECTION_HTTP_ERROR';
    throw error;
  }
  const content = readResponseContent(response);
  const payload = parseCorrectionResponse(content);
  return validateCorrection(batch, payload);
}

async function requestCloudCorrectionBatch({ batch, glossary, cloudRequest, jobId, timeoutMs }) {
  const response = await withTimeout(cloudRequest({
    jobId,
    segments: batch.map((segment) => ({ id: segment.id, text: segment.text })),
    glossary,
  }), timeoutMs);
  if (!response || response.success !== true || !response.data || !Array.isArray(response.data.segments)) {
    const error = new Error('AI correction cloud request failed');
    error.code = 'CORRECTION_CLOUD_ERROR';
    throw error;
  }
  return validateCorrection(batch, { segments: response.data.segments });
}

async function correctTranscriptSegments({
  segments,
  settings = {},
  glossary = [],
  requestUrl,
  cloudRequest,
  jobId,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const original = Array.isArray(segments) ? segments : [];
  if (settings.aiCorrectionEnabled === false) return { segments: original, applied: false, reason: 'disabled' };
  const provider = resolveCorrectionProvider(settings, { cloudRequest });
  if (!provider) return { segments: original, applied: false, reason: 'no-provider' };
  const normalized = normalizeCorrectionSegments(original);
  if (!normalized.length) return { segments: original, applied: false, reason: 'no-segments' };

  const correctedById = new Map();
  let succeededBatches = 0;
  const effectiveGlossary = resolveGlossary(glossary);
  const batches = buildCorrectionBatches(normalized);
  const correctionJobId = readString(jobId) || `correction-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  for (const batch of batches) {
    const before = normalized[batch[0].id - 1];
    const after = normalized[batch[batch.length - 1].id + 1];
    try {
      // Batches stay independent: one bad response only affects its own batch.
      // eslint-disable-next-line no-await-in-loop
      const validated = provider.cloud
        ? await requestCloudCorrectionBatch({
          batch,
          glossary: effectiveGlossary,
          cloudRequest,
          jobId: correctionJobId,
          timeoutMs,
        })
        : await requestCorrectionBatch({ batch, before, after, glossary: effectiveGlossary, provider, requestUrl, timeoutMs });
      for (const segment of validated.segments) correctedById.set(segment.id, segment.text);
      succeededBatches += 1;
    } catch (_) { /* keep the original text for this batch */ }
  }
  if (!succeededBatches) return { segments: original, applied: false, reason: 'all-failed' };

  const correctionItems = normalized.map((segment) => ({
    ...segment,
    text: correctedById.has(segment.id) ? correctedById.get(segment.id) : segment.text,
  }));
  return {
    segments: applyCorrectionToSegments(original, correctionItems),
    applied: true,
    reason: '',
    provider: provider.name,
    batches: batches.length,
  };
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_GLOSSARY,
  resolveCorrectionProvider,
  resolveGlossary,
  readResponseContent,
  requestCloudCorrectionBatch,
  correctTranscriptSegments,
};
