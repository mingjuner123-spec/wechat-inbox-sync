'use strict';
// version 2: one bounded value. Never accept a URL or override an outer
// authorization/lease field from the compressed data.
const version = 'cfb-deflate-v2';
const accept = 'application/vnd.inbox.result-v2+json';
const threshold = 96 * 1024;
const maxBytes = 12 * 1024 * 1024;
const wireLimit = 17 * 1024 * 1024;
function failure(code = 'RESULT_PACKET_INVALID', statusCode = 400) {
  return Object.assign(new Error('Result integrity or size check failed'), { code, statusCode });
}
function fingerprint(scope, bytes) {
  return require('crypto').createHash('sha256').update(JSON.stringify([version, ...scope])).update(bytes).digest('hex');
}
const upload = j => ['up', j.jobId, j.workerId, j.attemptId, j.fencingVersion, j.phase, j.backend || '', j.resultKind || '', j.providerRequestId || ''];
const storage = j => ['store', j.openid, j.sharedLeaderId || j.jobId, j.recordId,
  j.recordRetryCount ?? 0, j.recordSourceFingerprint || '', j.sourceType];
const receive = j => ['read', j.jobId, j.recordId, j.deliveryKey || '', j.recordRetryCount ?? 0,
  j.recordSourceFingerprint || '', j.sourceType, j.status, j.attemptId || ''];
function large(value) {
  const text = value?.transcription;
  const md = value?.content?.markdown;
  return (typeof text === 'string' && text.length > threshold / 4)
    || (typeof md === 'string' && md.length > threshold / 4) || value?.transcriptionSegments?.length > 0;
}
function pack(value, scope) {
  const bytes = Buffer.from(JSON.stringify(value));
  if (bytes.length > maxBytes) throw failure('RESULT_PACKET_TOO_LARGE', 413);
  const packed = require('zlib').deflateRawSync(bytes, { level: 6 }).toString('base64');
  if (packed.length > wireLimit) throw failure('RESULT_PACKET_TOO_LARGE', 413);
  return { version, size: bytes.length, hash: fingerprint(scope, bytes), packed };
}
function unpack(packet, scope) {
  if (!packet || packet.version !== version || !Number.isSafeInteger(packet.size)
    || packet.size < 2 || packet.size > maxBytes || typeof packet.packed !== 'string'
    || !packet.packed || packet.packed.length > wireLimit || typeof packet.hash !== 'string'
    || !/^[0-9a-f]{64}$/.test(packet.hash)) throw failure();
  try {
    const data = Buffer.from(packet.packed, 'base64');
    if (data.toString('base64') !== packet.packed) throw failure();
    const { buffer, engine } = require('zlib').inflateRawSync(data, { info: true, maxOutputLength: packet.size });
    if (buffer.length !== packet.size || engine.bytesWritten !== data.length || fingerprint(scope, buffer) !== packet.hash) throw failure();
    const result = JSON.parse(buffer.toString('utf8'));
    if (!result || typeof result.transcription !== 'string' || !result.transcription.trim()
      || Object.keys(result).some(k => k !== 'transcription' && k !== 'content' && !(scope[0] === 'up' && k === 'transcriptionSegments'))) throw failure();
    const segments = result.transcriptionSegments;
    if (segments != null && (!Array.isArray(segments) || segments.length > 50000 || segments.some(x =>
      !x || typeof x.text !== 'string' || !Number.isSafeInteger(x.startMs) || !Number.isSafeInteger(x.endMs)
      || (x.speaker != null && typeof x.speaker !== 'string')
      || Object.keys(x).some(k => !['startMs','endMs','speaker','text'].includes(k))))) throw failure();
    const c = result.content;
    if (c != null) {
      if (typeof c !== 'object' || Array.isArray(c) || typeof c.markdown !== 'string'
        || Object.keys(c).some(k => !['markdown','title','author','imageUrls','tags','videoCount','noSpeechVideoCount'].includes(k))) throw failure();
      for (const key of ['imageUrls','tags']) {
        if (c[key] != null && (!Array.isArray(c[key]) || c[key].length > 128
          || c[key].some(x => typeof x !== 'string' || x.length > 4096))) throw failure();
      }
      if (['title','author'].some(k => c[k] != null && typeof c[k] !== 'string')
        || ['videoCount','noSpeechVideoCount'].some(k => c[k] != null && !Number.isSafeInteger(c[k]))) throw failure();
    }
    return result;
  } catch (_) { throw failure(); }
}
function split(body, scope) {
  const { transcription, content, ...outer } = body;
  return { ...outer, resultPacket: pack({ transcription, content }, scope) };
}
function encodeWorker(body) {
  if (!large(body) || Buffer.byteLength(JSON.stringify(body)) <= threshold) return body;
  const { transcription, content, transcriptionSegments, ...outer } = body;
  const resultPacket = pack({ transcription, content, transcriptionSegments }, upload(body));
  return { ...outer, resultPacket };
}
function decodeClient(job, expectedId) {
  if (!job?.resultPacket) return job;
  if (!(Date.parse(job.expiresAt) > Date.now()) || job.jobId !== expectedId || job.status !== 'succeeded' || job.resultKind !== 'transcription'
    || job.content != null || job.transcription) throw failure();
  const { resultPacket, ...outer } = job;
  return { ...outer, ...unpack(resultPacket, receive(job)) };
}
module.exports = { version, accept, threshold, maxBytes, wireLimit, failure, large, pack, unpack, split,
  upload, storage, receive, encodeWorker, decodeClient };

// Reserve 8 KiB for the encrypted value, JSON and scoped envelope at a
// 160 KiB body budget. Keep both ends on the same negotiated geometry.
const partSize = 152 * 1024;
const maxParts = Math.ceil(wireLimit / partSize);
const partHeader = 'X-Inbox-Result-Part';
const idOf = (job, index) => 'rp_' + fingerprint(['slot', job.jobId, job.attemptId, job.fencingVersion], String(index)).slice(0, 48);
const secret = () => require('crypto').randomBytes(32).toString('hex');
function protect(value, key, scope) {
  const crypto = require('crypto');
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), nonce);
  cipher.setAAD(Buffer.from(scope));
  return Buffer.concat([nonce, cipher.update(Buffer.from(value, 'base64')), cipher.final(), cipher.getAuthTag()]).toString('base64');
}
function open(value, key, scope) {
  try {
    if (!/^[0-9a-f]{64}$/.test(key) || typeof value !== 'string' || value.length > partSize + 48) throw failure();
    const bytes = Buffer.from(value, 'base64');
    if (bytes.toString('base64') !== value) throw failure();
    const cipher = require('crypto').createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(scope));
    cipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString('base64');
  } catch (_) { throw failure(); }
}
function validParts(p) {
  return p && Number.isSafeInteger(p.count) && p.count >= 2 && p.count <= maxParts &&
    p.version === version && Number.isSafeInteger(p.size) && p.size > 0 && p.size <= maxBytes &&
    typeof p.hash === 'string' && /^[0-9a-f]{64}$/.test(p.hash);
}
async function stage(request, post) {
  const p = request.resultPacket;
  if (!p || p.packed.length <= partSize) return request;
  const key = secret();
  const count = Math.ceil(p.packed.length / partSize);
  const { packed, ...header } = p;
  for (let index = 0; index < count; index++) {
    const chunk = packed.slice(index * partSize, (index + 1) * partSize);
    const value = protect(chunk, key, idOf(request, index));
    const response = await post({ ...request, resultPacket: { ...header, count, index, value } });
    if (!response?.success || response.data?.part !== index || response.data?.hash !== p.hash ||
        response.data?.attemptId !== request.attemptId || response.data?.jobId !== request.jobId) throw failure();
  }
  return { ...request, resultPacket: { ...header, count, key } };
}
function checkManifest(job) {
  const p = job.content?.parts;
  if (!validParts(p) || p.group !== fingerprint(storage(job), p.key)
    || job.status !== 'succeeded' || job.resultKind !== 'transcription'
    || !(Date.parse(job.expiresAt) > Date.now())) throw failure();
  return p;
}
function summary(job, view) {
  const { group, version, size, hash, count } = checkManifest(job);
  return { ...view, resultParts: { group, version, size, hash, count,
    binding: fingerprint(receive(view), group + hash) } };
}
async function assemble(job, expectedId, get) {
  const { resultParts: p, ...view } = job;
  if (!validParts(p) || typeof p.group !== 'string' || !/^[0-9a-f]{64}$/.test(p.group)
    || p.binding !== fingerprint(receive(view), p.group + p.hash) || view.jobId !== expectedId
    || view.status !== 'succeeded' || view.resultKind !== 'transcription' || view.content != null
    || view.transcription || view.resultPacket || !(Date.parse(view.expiresAt) > Date.now())) throw failure();
  const parts = [];
  for (let i = 0; i < p.count; i++) {
    const r = await get(i);
    if (r?.jobId !== expectedId || r.index !== i || r.group !== p.group || typeof r.value !== 'string'
      || !r.value || r.value.length > partSize || (i + 1 < p.count && r.value.length !== partSize)) throw failure();
    parts.push(r.value);
  }
  if (!(Date.parse(view.expiresAt) > Date.now())) throw failure();
  return { ...view, ...unpack({ ...p, packed: parts.join('') }, ['parts', p.group]) };
}
Object.assign(module.exports, { partSize, partHeader, validParts, secret, idOf, protect, open,
  stage, fingerprint, checkManifest, summary, assemble });
