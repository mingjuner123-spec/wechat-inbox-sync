'use strict';

// Only the operator's Zhihu article acquisition uses this budget. A slow article
// may use the normal load + DOM retry window and up to six 30s HTTP hops.
const LIMITS = { browser: 60000, request: 30000, node: 180000 };
const TOTAL_MS = 240000;

function timeout(stage) {
  const error = new Error('知乎文章获取超时');
  error.code = 'OPERATOR_ZHIHU_' + stage.toUpperCase() + '_TIMEOUT';
  error.retryable = true;
  return error;
}

// Obsidian requestUrl has no abort API. A timed-out call can remain pending.
// While it does, later Zhihu article attempts use the cancellable Node fallback.
let httpPending = false;
async function requestZhihuOnce(start) {
  if (httpPending) throw new Error('知乎请求尚未结束');
  httpPending = true;
  try {
    return await start();
  } finally {
    httpPending = false;
  }
}

function createZhihuDeadline(parent) {
  const end = performance.now() + TOTAL_MS;
  return function step(stage, start) {
    const now = performance.now();
    const remaining = end - now;
    const limit = Math.min(remaining, LIMITS[stage]);
    const deadline = now + limit;
    const expired = () => timeout(remaining <= LIMITS[stage] ? 'total' : stage);
    return new Promise((resolve, reject) => {
      const child = new AbortController();
      let timer;
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (parent) parent.removeEventListener('abort', cancel);
        if (error) {
          reject(error);
          child.abort();
        } else resolve(value);
      };
      const cancel = () => finish(Object.assign(new Error('任务已取消'), { name: 'AbortError' }));
      if (parent && parent.aborted) return cancel();
      if (remaining <= 0) return finish(timeout('total'));
      if (parent) parent.addEventListener('abort', cancel, { once: true });
      timer = setTimeout(() => finish(expired()), limit);
      // requestUrl cannot be cancelled. Consume its late settlement here so
      // neither a stale success nor a stale rejection can reach the worker.
      const settle = (error, value) => finish(performance.now() >= deadline ? expired() : error, value);
      try {
        Promise.resolve(start(child.signal)).then(
          value => settle(null, value),
          error => settle(error || new Error('知乎文章请求失败')),
        );
      } catch (error) { settle(error); }
    });
  };
}

module.exports = { createZhihuDeadline, requestZhihuOnce };
