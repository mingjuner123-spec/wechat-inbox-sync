'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const src = '../obsidian-plugin/wechat-inbox-sync/src/';
const codec = require(src + 'result-packet');
const { negotiatedResultEncoding } = require(src + 'operator-media-node');
const { createRetention, sizeError } = require(src + 'operator-result-retention');
const { normalizeCloudFallbackJob } = require(src + 'cloud-fallback-job-utils');
const { createLogs } = require(src + 'windows-run-log');
const { accumulate } = require(src + 'operator-duration');

const lease = { jobId: 'cfb_' + 'a'.repeat(48), workerId: 'simulated', attemptId: 'a1', fencingVersion: 1 };
const record = { ...lease, recordId: 'test-record', deliveryKey: 'a'.repeat(64), recordSourceFingerprint: 'b'.repeat(64),
  sourceType: 'uploaded_file', recordRetryCount: 0, createdAt: '2026-01-01T00:00:00Z', durationPolicyVersion: 1 };

test('only a matching, live, explicit heartbeat may enable the new transport', () => {
  const now = Date.now();
  const response = { success: true, data: { ...lease, resultEncoding: codec.version, leaseExpiresAt: new Date(now + 30000).toISOString() } };
  const opt = changes => negotiatedResultEncoding(lease, { ...response, data: { ...response.data, ...changes } }, now);
  assert.equal(opt({}), codec.version);
  for (const field of ['jobId', 'attemptId', 'leaseExpiresAt', 'fencingVersion', 'resultEncoding']) {
    assert.equal(opt({ [field]: undefined }), '');
  }
  assert.equal(opt({ attemptId: 'other' }), '');
  assert.equal(opt({ fencingVersion: 2 }), '');
  assert.equal(opt({ resultEncoding: 'unsupported' }), '');
  assert.equal(opt({ leaseExpiresAt: new Date(now).toISOString() }), '');
  assert.equal(negotiatedResultEncoding(lease, { ...response, success: false }, now), '');
});

test('operator duration is measured once across clips, including the exact boundary', () => {
  const owner = {};
  for (let i = 0; i < 3; ++i) accumulate(owner, { num: 1n, den: 3n });
  accumulate(owner, { num: 1799n, den: 1n });
  assert.equal(owner.measuredDurationUs, 1800000000);
  assert.throws(() => accumulate(owner, { num: 1n, den: 48000n }), { code: 'CLOUD_MEDIA_TOO_LONG' });
});

test('old-size prefixes are never treated as complete notes', () => {
  const full = { ...record, transcription: 'a'.repeat(200001) + 'end', content: { markdown: 'b'.repeat(400001) + 'end' } };
  const result = normalizeCloudFallbackJob(full);
  assert.equal(result.transcription, full.transcription);
  assert.equal(result.content.markdown, full.content.markdown);
  const invalid = { ...full, transcription: 'x'.repeat(2 * 1024 * 1024 + 1) };
  assert.equal(sizeError(invalid), 'TRANSCRIPTION_TOO_LARGE');
  assert.ok(!normalizeCloudFallbackJob(invalid).transcription);
});

test('staged upload and download roundtrip without a note prefix or stale acknowledgement', async () => {
  const transcription = Array.from({ length: 6500 }, (_, i) => codec.fingerprint(['fixture'], String(i))).join('');
  const body = { ...lease, transcription };
  const wire = codec.encodeWorker(body);
  const chunks = [];
  const manifest = await codec.stage(wire, async partial => {
    assert.ok(Buffer.byteLength(JSON.stringify(partial)) < 160 * 1024);
    const { index, value, hash } = partial.resultPacket;
    chunks.push(value);
    return { success: true, data: { ...lease, part: index, hash } };
  });
  assert.ok(chunks.length > 1);
  const { key } = manifest.resultPacket;
  const packed = chunks.map((value, i) => codec.open(value, key, codec.idOf(body, i))).join('');
  assert.deepEqual(codec.unpack({ ...manifest.resultPacket, packed }, codec.upload(body)), { transcription });
  await assert.rejects(codec.stage(wire, async () => ({ success: true, data: { part: 0 } })), { code: 'RESULT_PACKET_INVALID' });

  const view = { ...record, expiresAt: new Date(Date.now() + 60000).toISOString(), status: 'succeeded', resultKind: 'transcription' };
  const stored = { ...view, openid: 'fixture' };
  const group = codec.fingerprint(codec.storage(stored), key);
  const { packed: stream, ...header } = codec.pack({ transcription }, ['parts', group]);
  const parts = { ...header, group, key, count: Math.ceil(stream.length / codec.partSize) };
  const response = codec.summary({ ...stored, content: { parts } }, view);
  const read = async index => ({ group, index, jobId: view.jobId, value: stream.slice(index * codec.partSize, (index + 1) * codec.partSize) });
  assert.equal((await codec.assemble(response, view.jobId, read)).transcription, transcription);
  await assert.rejects(codec.assemble(response, view.jobId, i => read(i + 1)), { code: 'RESULT_PACKET_INVALID' });
  await assert.rejects(codec.assemble(response, 'other', read), { code: 'RESULT_PACKET_INVALID' });
});

test('retry needs a new lease and identical bytes before reusing transcription', async t => {
  const cache = createRetention();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'operator-test-'));
  const file = path.join(dir, 'fixture.bin');
  t.after(() => { cache.clear(); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.writeFileSync(file, 'source');
  let calls = 0;
  const recognize = ticket => ticket.recognize(file, undefined, () => {}, async () => 'recognition-' + ++calls);
  const first = cache.open(record);
  assert.equal(await recognize(first), 'recognition-1');
  first.retain({ transcription: 'recognition-1' }, true);
  first.release();
  assert.throws(() => cache.open(record), { code: 'LEASE_LOST' });
  const fresh = cache.open({ ...record, attemptId: 'a2', fencingVersion: 2 });
  assert.equal(await recognize(fresh), 'recognition-1');
  fs.writeFileSync(file, 'other');
  assert.equal(await recognize(fresh), 'recognition-2');
  fresh.release();
});

test('Windows workers do not share a log or expose transcript in status fields', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'operator-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const [a,b] = [createLogs(dir, true), createLogs(dir, true)];
  a.begin();
  b.begin();
  assert.ok(a.path() && b.path());
  assert.notEqual(a.path(), b.path());
  assert.equal(a.wrapper({ status: 'ok', stdout: 'sensitive' }).stdout, undefined);
  a.publish();
  assert.ok(fs.existsSync(b.path()));
  b.discard();
});

/* Synthetic media probe and API only. Run the actual X extractor, multi-clip
 * accumulator, operator heartbeat and provider admission paths. */
async function runDurationCase(t, { clips, provider = false, legacy = false, missingProof = false }) {
  const Module = require('node:module');
  const load = Module._load;
  let Plugin;
  try {
    Module._load = function (name, ...args) {
      if (name === 'obsidian') return { Plugin: class {}, Modal: class {}, Notice: class {}, Setting: class {}, PluginSettingTab: class {} };
      if (/\.(?:ps1|sh|py)$/.test(name)) return '';
      return load.call(this, name, ...args);
    };
    Plugin = require(src + 'main');
  } finally { Module._load = load; }
  const operators = require(src + 'operator-media-node');
  const duration = require(src + 'operator-duration');
  const x = require(src + 'x-article');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'operator-fixture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const job = { ...record, leaseToken: 'fixture', protocolVersion: operators.WORKER_PROTOCOL_VERSION,
    ...(provider ? { phase: 'asr', backend: 'doubao', controlledMediaUrl: 'https://example.invalid/test',
      mediaSha256: missingProof ? '' : 'a'.repeat(64), mediaSize: 1 }
      : { phase: 'media', sourceType: 'x_url', sourceUrl: 'https://x.com/example/status/123456' }) };
  if (legacy) delete job.durationPolicyVersion;
  const calls = [];
  const sent = [];
  let downloads = 0;
  const plugin = Object.create(Plugin.prototype);
  Object.assign(plugin, {
    settings: {},
    isOperatorLocalAsrAvailable: () => true, isOperatorDoubaoAvailable: () => true,
    getLocalAsrInstallStatus: () => ({ ready: true }), getOperatorLocalAsrInstallStatus: () => ({ ready: true }),
    downloadMediaToTempFile: async () => {
      const file = path.join(dir, String(downloads++));
      fs.writeFileSync(file, 'sample');
      return file;
    },
    verifyOperatorControlledMediaFile: async () => { calls.push('verify'); },
    runOperatorDoubaoTranscription: async (url, opts) => {
      await opts.beforeSubmit('fixture-submission');
      opts.beforePost();
      calls.push('provider');
      return { transcription: 'ok', providerRequestId: 'fixture-submission' };
    },
    uploadWorkerMediaForJob: undefined, getOperatorDoubaoPendingTasks: undefined,
    clearOperatorDoubaoTask: undefined,
  });
  t.mock.method(x, 'fetchPost', async () => ({ hasVideo: true, expectedVideoCount: clips.length, videos: clips.map((_,i) => 'url' + i) }));
  t.mock.method(x, 'videoUrl', url => url);
  t.mock.method(x, 'renderPost', () => 'fixture');
  t.mock.method(duration, 'measure', async (_, file, options) => {
    const seconds = clips[Number(path.basename(file))];
    calls.push(seconds);
    options.observation.fraction = { num: BigInt(seconds), den: 1n };
  });
  const node = operators.createOperatorMediaNode({
    plugin, apiBase: 'https://example.invalid',
    env: { WECHAT_INBOX_OPERATOR_NODE_ENABLED: '1', WECHAT_INBOX_OPERATOR_NODE_ID: job.workerId, WECHAT_INBOX_OPERATOR_NODE_TOKEN: 'fixture' },
    setTimer: () => 1, clearTimer() {},
    runLeasedLocalAsr: async (_, opts, check) => { check(); calls.push('asr'); return 'sample'; },
    request: async (route, body) => {
      if (route.endsWith('/capacity')) return { success: true };
      if (route.endsWith('/claim')) return { success: true, data: { jobs: [job] } };
      if (route.endsWith('/heartbeat')) {
        const until = new Date(Date.now() + 120000).toISOString();
        return { success: true, data: { ...lease, leaseExpiresAt: until,
          localAsrPermit: { workerId: job.workerId, phase: job.phase, backend: job.backend || '', until } } };
      }
      if (route.endsWith('/complete')) {
        sent.push(body);
        return { success: true, data: { ...lease, status: body.outcome } };
      }
      throw Error('unexpected route');
    },
  });
  try { assert.ok(node.start()); await node.poll(); } finally { await node.stop(); }
  assert.equal(sent.length, 1, node.getSnapshot().lastErrorCode);
  return { calls, outcome: sent[0].outcome, error: sent[0].error?.code };
}

test('v1 X checks every clip before transcribing at exactly 30:00', async t => {
  const result = await runDurationCase(t, { clips: [900, 900] });
  assert.deepEqual(result.calls, [900, 900, 'asr', 'asr']);
  assert.equal(result.outcome, 'succeeded');
});
test('v1 X stops before the first ASR at a combined 30:01', async t => {
  const result = await runDurationCase(t, { clips: [900, 901] });
  assert.deepEqual(result.calls, [900, 901]);
  assert.equal(result.error, 'CLOUD_MEDIA_TOO_LONG');
});
test('v1 provider verifies controlled media before 30:00 submission', async t => {
  const result = await runDurationCase(t, { clips: [1800], provider: true });
  assert.deepEqual(result.calls, ['verify', 1800, 'provider']);
  assert.equal(result.outcome, 'succeeded');
});
test('v1 provider cannot submit 30:01', async t => {
  const result = await runDurationCase(t, { clips: [1801], provider: true });
  assert.deepEqual(result.calls, ['verify', 1801]);
  assert.equal(result.error, 'CLOUD_MEDIA_TOO_LONG');
});
test('v1 provider cannot submit when integrity information is missing', async t => {
  const result = await runDurationCase(t, { clips: [1800], provider: true, missingProof: true });
  assert.deepEqual(result.calls, []);
  assert.equal(result.error, 'CLOUD_MEDIA_DURATION_UNKNOWN');
});
test('existing unversioned X jobs remain on the legacy path', async t => {
  const result = await runDurationCase(t, { clips: [1801], legacy: true });
  assert.deepEqual(result.calls, ['asr']);
  assert.equal(result.outcome, 'succeeded');
});
test('already-issued provider jobs are not reclassified by the new policy', async t => {
  const result = await runDurationCase(t, { clips: [1801], provider: true, legacy: true });
  assert.deepEqual(result.calls, ['provider']);
  assert.equal(result.outcome, 'succeeded');
});
