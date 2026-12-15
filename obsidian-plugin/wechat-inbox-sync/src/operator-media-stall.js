'use strict';

// Track non-cooperative calls by transport/handler, never by job ID. Two
// unresolved attempts trigger a cooldown. Allow just one recovery probe at a
// time, with exponential backoff if it also hangs. Native requests are aborted;
// an API without cancellation cannot be forcibly reclaimed from JavaScript.
function createMediaWatchdog({ mediaIdleTimeoutMs, mediaTotalTimeoutMs, localAsrTimeoutMs, providerTimeoutMs } = {}) {
  const duration = (ms, fallback) => Number.isFinite(ms) && ms > 0 ? ms : fallback;
  const idle = duration(mediaIdleTimeoutMs, 5 * 60_000);
  const total = duration(mediaTotalTimeoutMs, 60 * 60_000);
  const detached = new Map();
  // The v2 server implicitly admits Douyin for every video-capable worker.
  // Its cooldown and shared video-stage cooldowns briefly affect all video
  // sources, so never exponentially extend that shared pause.
  const sharedVideo = new Set(['douyin', 'media-transcode', 'media-handoff', 'media-local-asr',
    '/transcriptions/fallback/worker/media/prepare', '/transcriptions/fallback/worker/media/complete']);
  const stalled = () => Object.assign(new Error('运营节点媒体处理长时间没有进展'), {
    code: 'OPERATOR_MEDIA_STALLED', retryable: true,
  });
  const cancelled = () => Object.assign(new Error('运营节点任务已取消'), {
    name: 'AbortError', code: 'OPERATOR_NODE_CANCELLED',
  });
  const blocked = state => state && (state.probe || (state.count >= 2 && performance.now() < state.nextProbe));
  function watch(key, parent, start, { onLate, requestMs, localAsr = false, provider = false } = {}) {
    if (parent?.aborted) return Promise.reject(cancelled());
    const budget = requestMs ? Math.min(idle, requestMs) : idle;
    const state = detached.get(key) || { count: 0, probe: false, nextProbe: 0 };
    const probe = state.count >= 2;
    if (blocked(state)) return Promise.reject(stalled());
    if (probe) state.probe = true;
    detached.set(key, state);
    const child = new AbortController();
    let last = performance.now();
    let end = last + total;
    let bytes = 0;
    let asr = localAsr || provider;
    const asrBudget = provider ? duration(providerTimeoutMs, 30 * 60_000) : duration(localAsrTimeoutMs, 6 * 60 * 60_000);
    // Local speech recognition has its own process watchdog and may be silent
    // for a long time. Do not charge that time against a download's budget.
    const deadline = () => asr ? last + asrBudget : Math.min(end, last + budget);
    return new Promise((resolve, reject) => {
      let timer;
      let done = false;
      let abandoned = false;
      const close = () => {
        done = true;
        clearTimeout(timer);
        parent?.removeEventListener('abort', abort);
      };
      const detach = error => {
        if (done) return;
        close();
        abandoned = true;
        if (probe) state.probe = false;
        state.count++;
        if (state.count >= 2) {
          const interval = Math.min(60_000, budget) * 2 ** Math.min(16, state.count - 2);
          state.nextProbe = performance.now() + Math.min(interval, sharedVideo.has(key) ? 30_000 : 60 * 60_000);
        }
        child.abort();
        reject(error);
      };
      const abort = () => detach(cancelled());
      const current = () => {
        if (!done && performance.now() >= deadline()) detach(stalled());
        return !done;
      };
      const arm = () => {
        clearTimeout(timer);
        if (current()) timer = setTimeout(arm, Math.max(1, Math.ceil(deadline() - performance.now())));
      };
      const onProgress = p => {
        if (!current() || asr) return;
        const n = p?.received ?? p?.bytesReceived ?? p?.bytesSent ?? p?.receivedBytes ?? p?.loaded;
        if (!Number.isSafeInteger(n) || n <= bytes) return;
        bytes = n;
        last = performance.now();
        // Existing timer rechecks the moving deadline, avoiding timer churn
        // for every individual chunk.
      };
      const onTranscribing = value => {
        if (!current() || asr === value) return;
        const now = performance.now();
        if (asr) end += now - last;
        asr = value;
        last = now;
        bytes = 0;
        arm();
      };
      const settle = (ok, value) => {
        if (current()) {
          close();
          // A responsive probe opens a fresh generation. Late callbacks retain
          // their own state object and cannot mutate the current generation.
          if (probe && detached.get(key) === state) detached.delete(key);
          if (ok) resolve(value);
          else reject(value);
        } else if (abandoned) {
          state.count--;
          if (ok && onLate) Promise.resolve().then(() => onLate(value)).catch(() => {});
        }
      };
      parent?.addEventListener('abort', abort, { once: true });
      arm();
      try {
        if (!done) Promise.resolve(start({ signal: child.signal, onProgress, onTranscribing }))
          .then(value => settle(true, value), error => settle(false, error));
      } catch (error) { settle(false, error); }
    });
  }
  watch.blocked = key => !!blocked(detached.get(key));
  watch.nextProbeDelay = () => {
    let delay = Infinity;
    for (const state of detached.values()) {
      if (state.count >= 2 && !state.probe && blocked(state)) delay = Math.min(delay, state.nextProbe - performance.now());
    }
    return delay;
  };
  watch.assertAvailable = key => {
    if (blocked(detached.get(key))) throw stalled();
  };
  return watch;
}

module.exports = { createMediaWatchdog };
