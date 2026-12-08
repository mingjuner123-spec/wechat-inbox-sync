'use strict';
const assert = require('node:assert/strict');
const { createLocalAsrTelemetry } = require('../obsidian-plugin/wechat-inbox-sync/src/local-asr-telemetry');

(async () => {
  const sent = [];
  const telemetry = createLocalAsrTelemetry({
    send: async (events) => { sent.push(...events); },
    platform: 'win32',
    arch: 'x64',
    now: () => '2026-12-08T00:00:00.000Z',
  });
  telemetry.setMetadata({ pluginVersion: '1.4.46', engine: 'sensevoice' });
  telemetry.track('install_started', { stage: 'download', code: 'manual' });
  telemetry.track('install_failed', { stage: 'download', code: 'DOWNLOAD_TIMEOUT', durationMs: 1200 });
  assert.equal(telemetry.getQueueSize(), 2);
  const result = await telemetry.flush();
  assert.equal(result.sent, 2);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].pluginVersion, '1.4.46');
  assert.equal(sent[0].engine, 'sensevoice');
  assert.equal(sent[0].platform, 'win32');
  assert.equal(sent[0].arch, 'x64');
  assert.equal(sent[0].createdAt, '2026-12-08T00:00:00.000Z');
  assert.ok(sent[0].eventId.startsWith('evt-'));

  const failing = createLocalAsrTelemetry({
    send: async () => { throw new Error('offline'); },
    platform: 'darwin',
    arch: 'arm64',
  });
  failing.track('transcribe_failed', { stage: 'transcribe', code: 'ASR_FAILED' });
  const failed = await failing.flush();
  assert.equal(failed.sent, 0);
  assert.equal(failing.getQueueSize(), 1);

  console.log('local ASR telemetry client tests passed');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
