'use strict';
function error(code) { return Object.assign(new Error(code), { code }); }
function validMediaUrl(value) {
  try { const u = new URL(value); return u.protocol === 'https:' && u.hostname === 'video.twimg.com'
    && !u.username && !u.password && !u.port && /\.mp4$/i.test(u.pathname); } catch (_) { return false; }
}
// One isolated Chromium transfer, without cookies or automatic redirects.
// The deadline includes response-body streaming and all redirect hops.
async function downloadXVideo(fetch, url, { signal, timeoutMs = 30000, maxBytes = 100 * 1024 * 1024, onProgress } = {}) {
  if (!validMediaUrl(url)) throw error('X_MEDIA_URL_INVALID');
  if (signal?.aborted) throw Object.assign(error('ABORT_ERR'), { name: 'AbortError' });
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, Math.max(1, Math.min(90000, timeoutMs)));
  const limit = Math.min(100 * 1024 * 1024, Math.max(1, maxBytes));
  let reader;
  try {
    for (let hops = 0; hops <= 3; hops++) {
      const response = await fetch(url, { method: 'GET', credentials: 'omit', redirect: 'manual',
        signal: controller.signal, headers: { Accept: 'video/mp4,application/octet-stream' } });
      if ([301,302,303,307,308].includes(response.status)) {
        await response.body?.cancel();
        const target = new URL(response.headers.get('location') || '', url).href;
        if (!validMediaUrl(target)) throw error('X_MEDIA_REDIRECT_REJECTED');
        url = target; continue;
      }
      if (response.status !== 200) { await response.body?.cancel(); throw error('X_MEDIA_HTTP_' + response.status); }
      if (Number(response.headers.get('content-length')) > limit) { await response.body?.cancel(); throw error('MEDIA_TOO_LARGE'); }
      if (!response.body?.getReader) throw error('X_MEDIA_STREAM_UNAVAILABLE');
      reader = response.body.getReader();
      const chunks = []; let bytes = 0;
      for (;;) {
        const item = await reader.read();
        if (controller.signal.aborted) throw error('X_MEDIA_TIMEOUT');
        if (item.done) break;
        bytes += item.value.byteLength;
        if (bytes > limit) throw error('MEDIA_TOO_LARGE');
        chunks.push(Buffer.from(item.value));
        if (typeof onProgress === 'function') onProgress({ bytesReceived: bytes });
      }
      if (!bytes) throw error('X_MEDIA_EMPTY');
      return Buffer.concat(chunks, bytes);
    }
    throw error('X_MEDIA_TOO_MANY_REDIRECTS');
  } catch (e) {
    if (signal?.aborted) throw Object.assign(error('ABORT_ERR'), { name: 'AbortError' });
    if (controller.signal.aborted) throw error('X_MEDIA_TIMEOUT');
    throw e;
  } finally {
    clearTimeout(timer); signal?.removeEventListener('abort', abort);
    try { await reader?.cancel(); } catch (_) {}
  }
}
// X source video is a local/worker input, not an uploaded cloud attachment.
// Stream to an exclusively-created file; the upload API's 100 MiB cap does not
// apply here. Bound time and disk use instead of buffering the video in RAM.
function nodeFetch(url, { signal, headers = {}, transport = require('https') } = {}) {
  return new Promise((resolve, reject) => {
    const request = transport.get(url, { headers, signal }, response => {
      try {
        const iterator = response[Symbol.asyncIterator]();
        const cancel = async () => { response.destroy(); };
        resolve({ status: response.statusCode, headers: { get(name) {
          const value = response.headers[String(name).toLowerCase()];
          return value == null ? null : Array.isArray(value) ? value.join(', ') : String(value);
        } }, body: { cancel, getReader: () => ({ read: () => iterator.next(), cancel }) } });
      } catch (cause) { response.destroy(); reject(cause); }
    });
    request.once('error', reject);
  });
}

async function downloadXVideoToFile(fetch, url, filePath, {
  signal, timeoutMs = 15 * 60 * 1000, idleTimeoutMs = 90000,
  reserveBytes = 512 * 1024 * 1024, onProgress,
  fileSystem = require('fs'),
} = {}) {
  if (!validMediaUrl(url)) throw error('X_MEDIA_URL_INVALID');
  if (signal?.aborted) throw Object.assign(error('ABORT_ERR'), { name: 'AbortError' });
  const controller = new AbortController();
  let timedOut = false, idle = null, reader = null, handle = null, owned = false, complete = false;
  const abort = () => controller.abort();
  const expire = () => { timedOut = true; controller.abort(); };
  const total = setTimeout(expire, Math.max(1, Math.min(15 * 60 * 1000, timeoutMs)));
  const resetIdle = () => { clearTimeout(idle); idle = setTimeout(expire, Math.max(1, Math.min(90000, idleTimeoutMs))); };
  const check = () => { if (controller.signal.aborted) throw error('X_MEDIA_TIMEOUT'); };
  const freeBytes = async () => {
    if (typeof fileSystem.promises.statfs !== 'function') throw error('X_MEDIA_DISK_CHECK_UNAVAILABLE');
    const stat = await fileSystem.promises.statfs(require('path').dirname(filePath));
    const free = Number(stat.bavail) * Number(stat.bsize);
    if (!Number.isFinite(free) || free < reserveBytes) throw error('X_MEDIA_DISK_SPACE_LOW');
    return free;
  };
  signal?.addEventListener('abort', abort, { once: true });
  resetIdle();
  let bytes = 0;
  try {
    await freeBytes(); check();
    for (let hops = 0; hops <= 3; hops++) {
      const response = await fetch(url, { method: 'GET', credentials: 'omit', redirect: 'manual',
        signal: controller.signal, headers: { Accept: 'video/mp4,application/octet-stream' } });
      check(); resetIdle();
      if ([301,302,303,307,308].includes(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (!location) throw error('X_MEDIA_REDIRECT_REJECTED');
        const target = new URL(location, url).href;
        if (!validMediaUrl(target)) throw error('X_MEDIA_REDIRECT_REJECTED');
        url = target; continue;
      }
      if (response.status !== 200) { await response.body?.cancel(); throw error('X_MEDIA_HTTP_' + response.status); }
      if (!response.body?.getReader) throw error('X_MEDIA_STREAM_UNAVAILABLE');
      const sizeHeader = response.headers.get('content-length');
      const expected = sizeHeader !== null && /^\d+$/.test(sizeHeader) ? Number(sizeHeader) : null;
      reader = response.body.getReader();
      if (expected !== null && expected > (await freeBytes()) - reserveBytes) throw error('X_MEDIA_DISK_SPACE_LOW');
      handle = await fileSystem.promises.open(filePath, 'wx'); owned = true;
      for (;;) {
        check();
        const item = await reader.read();
        check(); resetIdle();
        if (item.done) break;
        if (item.value.byteLength > (await freeBytes()) - reserveBytes) throw error('X_MEDIA_DISK_SPACE_LOW');
        await handle.writeFile(item.value);
        bytes += item.value.byteLength;
        if (typeof onProgress === 'function') onProgress({ bytesReceived: bytes,
          ...(expected > 0 ? { totalBytes: expected, percent: Math.min(100, bytes / expected * 100) } : {}) });
      }
      if (!bytes) throw error('X_MEDIA_EMPTY');
      if (expected !== null && bytes !== expected) throw error('X_MEDIA_INCOMPLETE');
      await handle.close(); handle = null; check(); complete = true;
      return { filePath, bytes };
    }
    throw error('X_MEDIA_TOO_MANY_REDIRECTS');
  } catch (e) {
    if (signal?.aborted) throw Object.assign(error('ABORT_ERR'), { name: 'AbortError' });
    if (timedOut) throw error('X_MEDIA_TIMEOUT');
    if (e.code === 'ENOSPC') throw error('X_MEDIA_DISK_SPACE_LOW');
    throw e;
  } finally {
    clearTimeout(total); clearTimeout(idle); signal?.removeEventListener('abort', abort);
    controller.abort();
    try { await reader?.cancel(); } catch (_) {}
    try { await handle?.close(); } catch (_) {}
    if (owned && !complete) { try { await fileSystem.promises.unlink(filePath); } catch (_) {} }
  }
}
module.exports = { validMediaUrl, downloadXVideo, downloadXVideoToFile, nodeFetch };
