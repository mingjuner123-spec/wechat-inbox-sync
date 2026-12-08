'use strict';

const crypto = require('crypto');

const MAX_QUEUE = 100;
const MAX_BATCH = 20;
const FLUSH_DELAY_MS = 1500;

function readString(value) {
  return String(value || '').trim();
}

function createLocalAsrTelemetry(options = {}) {
  const send = typeof options.send === 'function' ? options.send : null;
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString();
  const platform = readString(options.platform) || process.platform || 'unknown';
  const arch = readString(options.arch) || process.arch || 'unknown';
  const queue = [];
  let metadata = {
    pluginVersion: '',
    componentVersion: '',
    engine: 'unknown',
  };
  let timer = null;
  let flushing = null;

  function setMetadata(next = {}) {
    metadata = {
      ...metadata,
      ...(next && typeof next === 'object' ? next : {}),
    };
  }

  function schedule() {
    if (!send || timer) return;
    timer = setTimeout(() => {
      timer = null;
      flush().catch(() => {});
    }, FLUSH_DELAY_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function track(event, fields = {}) {
    if (!send || !event) return;
    const eventId = `evt-${crypto.randomUUID()}`;
    queue.push({
      eventId,
      event: String(event),
      platform,
      arch,
      pluginVersion: metadata.pluginVersion,
      componentVersion: metadata.componentVersion,
      engine: metadata.engine,
      ...fields,
      createdAt: now(),
    });
    if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);
    schedule();
  }

  async function flush() {
    if (!send || !queue.length) return { sent: 0 };
    if (flushing) return await flushing;
    const batch = queue.splice(0, MAX_BATCH);
    flushing = (async () => {
      try {
        await send(batch);
        return { sent: batch.length };
      } catch (_) {
        // Keep failed events for the next attempt, bounded so a long offline
        // period cannot grow the plugin's memory without limit.
        queue.unshift(...batch);
        if (queue.length > MAX_QUEUE) queue.length = MAX_QUEUE;
        return { sent: 0, queued: queue.length };
      } finally {
        flushing = null;
        if (queue.length) schedule();
      }
    })();
    return await flushing;
  }

  return {
    track,
    flush,
    setMetadata,
    getQueueSize: () => queue.length,
  };
}

module.exports = {
  createLocalAsrTelemetry,
};
