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
module.exports = { validMediaUrl, downloadXVideo };
