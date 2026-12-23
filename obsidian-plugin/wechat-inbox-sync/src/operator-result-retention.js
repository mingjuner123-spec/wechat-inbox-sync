'use strict';
const crypto = require('crypto');
const fs = require('fs');
const zlib = require('zlib');

// No persistence, no credentials, no URL in the cache. Each authenticated lane
// owns its own instance. A permit and the duration checks still run on every claim.
const LIMIT = 8 * 1024 * 1024;
const TTL = 30 * 60 * 1000;
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fingerprint = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function scope(job) {
  // deliveryKey already binds the owner, device, record and retry generation.
  if (!fingerprint(job.deliveryKey) || !fingerprint(job.recordSourceFingerprint)
    || job.jobId !== 'cfb_' + job.deliveryKey.slice(0, 48) || !job.recordId
    || !Number.isSafeInteger(job.recordRetryCount) || job.recordRetryCount < 0
    || !job.attemptId || !Number.isSafeInteger(job.fencingVersion) || job.fencingVersion < 1
    || !job.workerId || !job.sourceType || !job.createdAt || !Number.isFinite(Date.parse(job.createdAt))
    || (job.durationPolicyVersion != null && job.durationPolicyVersion !== 1)) return '';
  return digest([job.workerId, job.jobId, job.createdAt, job.recordId, job.deliveryKey,
    job.recordSourceFingerprint, job.recordRetryCount, job.sourceType, job.sourceUrl,
    job.phase, job.backend, job.fileID, job.durationPolicyVersion, job.durationOriginalUpload, job.mediaSha256]);
}

function stamp(file) {
  const s = fs.lstatSync(file, { bigint: true });
  if (!s.isFile() || s.size <= 0n) throw Error('NOT_REGULAR');
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
}

async function media(file, signal) {
  const initial = stamp(file);
  const hash = crypto.createHash('sha256');
  for await (const bytes of fs.createReadStream(file, { signal })) hash.update(bytes);
  if (stamp(file) !== initial) throw Error('INPUT_CHANGED');
  return { key: hash.digest('hex'), unchanged: () => stamp(file) === initial };
}

// Mirror the two actual normalized length limits in cloud-fallback/state.js.
// Neither the cache budget nor a guessed HTTP gateway size is a business limit.
function sizeError(body) {
  const length = value => String(value || '').replace(/[\u0000\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\r\n?/g, '\n').trim().length;
  if (length(body.transcription) > 2 * 1024 * 1024) return 'TRANSCRIPTION_TOO_LARGE';
  if (length(body.content?.markdown) > 1024 * 1024) return 'CONTENT_TOO_LARGE';
  return '';
}

function encode(result) {
  const text = typeof result === 'string' ? result : result?.transcription;
  if (typeof text !== 'string' || !text.trim() || result?.status === 'no_speech'
    || (result?.status && result.status !== 'succeeded') || result?.qualityWarning
    || (result?.qualityStatus && !['passed', 'accepted'].includes(result.qualityStatus)) || Buffer.byteLength(text) > LIMIT) return null;
  const segments = result?.transcriptionSegments;
  if (segments && (!Array.isArray(segments) || segments.some(s => !s || typeof s.text !== 'string'
    || !Number.isSafeInteger(s.startMs) || !Number.isSafeInteger(s.endMs)
    || (s.speaker != null && typeof s.speaker !== 'string')
    || Object.keys(s).some(k => !['text','startMs','endMs','speaker'].includes(k))))) return null;
  const data = JSON.stringify(typeof result === 'string' ? text :
    { transcription: text, ...(segments ? { transcriptionSegments: segments } : {}) });
  const length = Buffer.byteLength(data);
  if (length + 1 <= LIMIT) return Buffer.from('0' + data);
  // Verbose segment arrays may be large even for a valid transcript.
  if (length > LIMIT * 3) return null;
  const compressed = zlib.deflateRawSync(data, { level: 1 });
  try {
    return compressed.length + 1 <= LIMIT ? Buffer.concat([Buffer.from('1'), compressed]) : null;
  } finally { compressed.fill(0); }
}

function decode(data) {
  if (data[0] === 48) return JSON.parse(data.toString('utf8', 1));
  const plain = zlib.inflateRawSync(data.subarray(1), { maxOutputLength: LIMIT * 3 });
  try { return JSON.parse(plain.toString()); } finally { plain.fill(0); }
}

function recognitionScope(plugin, options) {
  try {
    const runtime = plugin.getOperatorRuntimeFingerprint?.();
    if (!fingerprint(runtime)) return '';
    const language = ['zh', 'en'].includes(options.transcriptionLanguage)
      ? options.transcriptionLanguage : plugin.settings?.transcriptionLanguage === 'en' ? 'en' : 'zh';
    // Only include safe semantic choices and locally available file metadata.
    // No arguments, credentials, configuration objects or paths are retained.
    return digest([language, options.includeQualityDetails === true,
      plugin.settings?.aiCorrectionEnabled !== false, runtime]);
  } catch (_) { return ''; }
}

function createRetention() {
  const entries = new Map();
  function remove(key) {
    const item = entries.get(key);
    if (!item) return;
    entries.delete(key);
    clearTimeout(item.timer);
    for (const data of item.clips.values()) data.fill(0);
  }
  function open(job) {
    const key = scope(job);
    if (!key) return null;
    const prior = entries.get(key);
    if (prior && (prior.fence >= job.fencingVersion || prior.attempt === digest(job.attemptId))) {
      throw Object.assign(Error('Stale completion claim'), { code: 'LEASE_LOST' });
    }
    if (prior && performance.now() >= prior.until) remove(key);
    const previous = entries.get(key);
    if (previous) {
      previous.fence = job.fencingVersion;
      previous.attempt = digest(job.attemptId);
    }
    const pending = new Map();
    let size = 0, allReused = true;
    const release = () => {
      for (const value of pending.values()) value.fill(0);
      pending.clear();
    };
    return {
      async recognize(file, signal, check, run, semantics = () => true) {
        let input;
        const before = semantics();
        try {
          if (before) {
            input = await media(file, signal);
            input.key = digest([input.key, before]);
            if (before !== semantics()) input = null;
          }
        } catch (_) { input = null; }
        check();
        let hit;
        try {
          if (input && previous && entries.get(key) === previous && input.unchanged()) hit = previous.clips.get(input.key);
        } catch (_) { /* treat changed bytes as a miss */ }
        if (hit && performance.now() < previous.until) {
          const result = decode(hit);
          check();
          if (!pending.has(input.key) && pending.size < 8 && size + hit.length <= LIMIT) {
            pending.set(input.key, Buffer.from(hit));
            size += hit.length;
          }
          return result;
        }
        allReused = false;
        const result = await run();
        check();
        if (input && !pending.has(input.key) && pending.size < 8) {
          try {
            const value = input.unchanged() && before === semantics() && encode(result);
            if (value && size + value.length <= LIMIT) {
              pending.set(input.key, value);
              size += value.length;
            } else if (value) value.fill(0);
          } catch (_) { /* optional retention cannot turn a valid result into failure */ }
        }
        return result;
      },
      hasText: () => pending.size > 0,
      repeatedOversize: body => allReused && previous?.denials >= 2 && entries.get(key) === previous
        && performance.now() < previous.until && previous.bodyHash === digest(body),
      retain(body, denied) {
        if (!pending.size || size > LIMIT) return;
        const until = previous?.until ?? performance.now() + TTL;
        const delay = until - performance.now();
        if (delay <= 0) return;
        const bodyHash = digest(body);
        const denials = denied ? 1 + (allReused && previous?.bodyHash === bodyHash ? previous.denials : 0) : 0;
        remove(key);
        while (entries.size >= 4) remove(entries.keys().next().value);
        const item = { clips: new Map(pending), fence: job.fencingVersion, attempt: digest(job.attemptId),
          bodyHash, denials, until };
        pending.clear();
        entries.set(key, item);
        item.timer = setTimeout(() => { if (entries.get(key) === item) remove(key); }, Math.ceil(delay));
        item.timer.unref?.();
      },
      forget: () => remove(key),
      release,
    };
  }
  return { open, clear: () => { for (const key of entries.keys()) remove(key); } };
}
module.exports = { createRetention, sizeError, recognitionScope };
