'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { createMediaWatchdog } = require('../obsidian-plugin/wechat-inbox-sync/src/operator-media-stall');
const { createOperatorMediaNode } = require('../obsidian-plugin/wechat-inbox-sync/src/operator-media-node');
const Module = require('node:module');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const load = Module._load;
let Plugin, providerTransport;
try {
  Module._load = function (name, ...args) {
    if (name === 'obsidian') return { requestUrl: req => providerTransport(req), Plugin: class {}, PluginSettingTab: class {}, Modal: class {}, Setting: class {}, Notice: class {} };
    return load.call(this, name, ...args);
  };
  Plugin = require('../obsidian-plugin/wechat-inbox-sync/main.js');
} finally { Module._load = load; }
const flush = () => new Promise(resolve => setImmediate(resolve));
const advance = async (t, ms) => { t.mock.timers.tick(ms); await flush(); };
const stalled = { code: 'OPERATOR_MEDIA_STALLED' };
const IDLE = 20_000;
const ASR = 200_000;
const makeFile = () => {
  const file = path.join(os.tmpdir(), 'wechat-inbox-sync-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex') + '.mp4');
  fs.writeFileSync(file, 'fixture', { flag: 'wx' });
  return file;
};
beforeEach(t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000_000 });
  t.mock.method(performance, 'now', () => Date.now());
});

test('two detached calls throttle only their own platform, probe once and recover even before the originals settle', async t => {
  const watch = createMediaWatchdog({ mediaIdleTimeoutMs: IDLE });
  const waits = Array.from({ length: 5 }, () => Promise.withResolvers());
  let count = 0;
  const attempt = () => watch('same', null, () => waits[count++].promise);
  const hang = async () => {
    const result = assert.rejects(attempt(), stalled);
    await advance(t, IDLE);
    await result;
  };
  await hang();
  await hang();
  await assert.rejects(attempt(), stalled);
  assert.equal(count, 2);
  assert.equal(await watch('other', null, () => 9), 9);
  await advance(t, IDLE);
  await hang(); // first probe hangs too
  await advance(t, IDLE * 2 - 1);
  await assert.rejects(attempt(), stalled);
  assert.equal(count, 3);
  await advance(t, 1);
  const probe = attempt();
  await assert.rejects(attempt(), stalled);
  assert.equal(count, 4);
  waits[3].resolve('healthy');
  assert.equal(await probe, 'healthy');
  const next = attempt();
  waits[0].reject(Error('late'));
  waits[1].resolve('late');
  waits[2].resolve('late');
  waits[4].resolve('next');
  assert.equal(await next, 'next');
});

test('a suspended event loop cannot turn a late success into an on-time result', async t => {
  const watch = createMediaWatchdog({ mediaIdleTimeoutMs: IDLE });
  const work = Promise.withResolvers();
  let signal;
  const result = watch('late', null, options => { signal = options.signal; return work.promise; });
  t.mock.timers.setTime(Date.now() + IDLE + 1);
  work.resolve('too late');
  await assert.rejects(result, stalled);
  assert.equal(signal.aborted, true);
});

const channels = { phase: 'media', sourceType: 'wechat_channels_url', sourceUrl: 'https://weixin.qq.com/sph/fixture' };
const article = { phase: 'media', sourceType: 'wechat_article', sourceUrl: 'https://mp.weixin.qq.com/s/fixture' };
const speech = backend => ({ phase: 'asr', backend, controlledMediaUrl: 'https://fixture.invalid/audio' });
function fixture(t, jobs, handlers, peer = () => ({})) {
  const completions = [], claims = [];
  const queue = jobs.map((job, index) => {
    return { ...job, jobId: 'job-' + index, attemptId: 'attempt-' + index,
      fencingVersion: index + 1, leaseToken: 'fixture' };
  });
  const node = createOperatorMediaNode({
    env: { WECHAT_INBOX_OPERATOR_NODE_ENABLED: '1', WECHAT_INBOX_OPERATOR_NODE_ID: 'fixture',
      WECHAT_INBOX_OPERATOR_NODE_TOKEN: 'fixture', WECHAT_INBOX_OPERATOR_NODE_API_BASE: 'https://fixture.invalid' },
    mediaIdleTimeoutMs: IDLE, localAsrTimeoutMs: ASR, providerTimeoutMs: ASR,
    setTimer: () => 1, clearTimer() {}, setCapacityTimer: () => 1, clearCapacityTimer() {},
    plugin: {
      getLocalAsrInstallStatus: () => ({ ready: false, ffmpegPath: 'fixture' }),
      uploadWorkerMediaForJob() { throw Error('unexpected transfer'); },
      acquireOperatorWechatArticleContent: async () => ({ content: { markdown: 'next article' } }),
      ...handlers,
    },
    async request(route, body) {
      if (route.endsWith('/claim')) {
        const index = queue.findIndex(j => body.phases.includes(j.phase) && (!body.backend || body.backend === j.backend));
        if (index < 0) return { jobs: [] };
        const [job] = queue.splice(index, 1);
        claims.push(job.jobId);
        return { jobs: [job] };
      }
      if (route.endsWith('/worker/complete')) completions.push(body);
      return peer(route, body);
    },
  });
  node.start();
  t.after(() => node.stop());
  return { node, completions, claims };
}

test('real Channels capture passes byte progress through download, and lost media handoff ACK is never reported as a failure', async t => {
  const download = Promise.withResolvers(), ack = Promise.withResolvers();
  const calls = [];
  let options;
  const capture = Object.create(Plugin.prototype);
  capture.fetchWechatChannelsFeedInfo = async () => ({ videoUrl: 'https://fixture.invalid/media.mp4' });
  capture.downloadMediaToTempFile = (_url, opts) => { options = opts; return download.promise; };
  const { node, completions, claims } = fixture(t, [channels, article], {
    acquireOperatorWechatChannelsMediaToTempFile: capture.acquireOperatorWechatChannelsMediaToTempFile.bind(capture),
    async uploadWorkerMediaForJob(_file, job, opts) {
      await opts.beforeComplete();
      opts.onProgress({ bytesSent: 100 });
      return { completion: await opts.request('/transcriptions/fallback/worker/media/complete', job) };
    },
  }, (route, body) => { if (route.endsWith('/media/complete')) { calls.push(body.jobId); return ack.promise; } });
  const poll = node.poll();
  await flush();
  for (const received of [20, 40, 60]) {
    await advance(t, IDLE - 1);
    options.onProgress({ received, percent: 1 });
  }
  assert.equal(options.signal.aborted, false);
  const file = makeFile();
  download.resolve(file);
  await flush();
  assert.deepEqual(calls, ['job-0']);
  await advance(t, IDLE);
  await poll;
  assert.equal(fs.existsSync(file), false);
  await node.poll();
  ack.resolve({});
  await flush();
  assert.deepEqual(claims, ['job-0', 'job-1']);
  assert.deepEqual(completions.map(x => [x.jobId, x.outcome]), [['job-1', 'succeeded']]);
});

test('stop interrupts a non-cooperative capture, fences its late file and releases the lease once', async t => {
  const download = Promise.withResolvers();
  let signal;
  const { node, completions } = fixture(t, [channels], {
    acquireOperatorWechatChannelsMediaToTempFile(_url, opts) { signal = opts.signal; return download.promise; },
  });
  const poll = node.poll();
  await flush();
  await node.stop();
  await poll;
  assert.equal(signal.aborted, true);
  assert.equal(node.getSnapshot().active, false);
  const file = makeFile();
  download.resolve(file);
  for (let i = 0; i < 100 && fs.existsSync(file); i++) await flush();
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(completions.map(x => x.error?.code), ['OPERATOR_NODE_STOPPED']);
});

test('a stalled Douyin note does not start a second capture or affect the next job', async t => {
  let media = 0;
  const note = Promise.withResolvers();
  const { node, completions } = fixture(t, [{ phase: 'media', sourceType: 'douyin_url', sourceUrl: 'https://www.douyin.com/note/12345678' }, article], {
    acquireOperatorDouyinNoteContent: () => note.promise,
    acquireOperatorDouyinMediaToTempFile() { media++; },
  });
  const poll = node.poll();
  await flush();
  await advance(t, IDLE);
  await poll;
  await node.poll();
  note.resolve({ content: { markdown: 'late' } });
  await flush();
  assert.equal(media, 0);
  assert.deepEqual(completions.map(x => x.outcome), ['failed', 'succeeded']);
  assert.equal(completions[0].error.code, stalled.code);
});

test('a local adapter has an independent long bound and its late result cannot finish twice', async t => {
  const first = Promise.withResolvers();
  let calls = 0, signal;
  const local = speech('local_whisper_cpp');
  const { node, completions, claims } = fixture(t, [local, local], {
    getLocalAsrInstallStatus: () => ({ ready: true, ffmpegPath: 'fixture' }),
    downloadMediaToTempFile: makeFile,
    async verifyOperatorControlledMediaFile() {},
    runOperatorLocalTranscription(_file, opts) {
      if (++calls === 1) { signal = opts.signal; return first.promise; }
      return 'second transcript';
    },
  });
  const poll = node.poll();
  await flush();
  await advance(t, ASR - 1);
  assert.equal(signal.aborted, false);
  await advance(t, 1);
  await poll;
  assert.equal(signal.aborted, true);
  await node.poll();
  first.resolve('late transcript');
  await flush();
  assert.deepEqual(claims, ['job-0', 'job-1']);
  assert.deepEqual(completions.map(x => x.outcome), ['failed', 'succeeded']);
  assert.equal(completions[1].transcription, 'second transcript');
});

// Exercise the actual provider adapter and write-ahead request identity with an
// in-memory settings store. The submit/query transports never touch the network.
for (const hang of ['submit', 'query']) {
  test('a hung Doubao ' + hang + ' keeps its ID for reconciliation and lets the next job through', async t => {
    const pending = Promise.withResolvers(), posted = [], queried = [];
    const noSpeech = { status: 200, headers: { 'X-Api-Status-Code': '20000003' } };
    const provider = Object.create(Plugin.prototype);
    provider.settings = { pendingDoubaoTasks: {} };
    provider.getOperatorDoubaoApiKey = () => 'fixture';
    provider.savePendingDoubaoTask = async (k, v) => { provider.settings.pendingDoubaoTasks[k] = v; };
    provider.clearPendingDoubaoTask = async k => { delete provider.settings.pendingDoubaoTasks[k]; };
    providerTransport = async request => {
      const id = request.headers['X-Api-Request-Id'];
      if (request.headers['X-Api-Sequence']) {
        posted.push(id);
        if (posted.length > 1) return noSpeech;
        if (hang === 'submit') return pending.promise;
        return { status: 200, headers: { 'X-Api-Status-Code': '20000001' } };
      }
      queried.push(id);
      if (hang === 'query' && queried.length === 1) return pending.promise;
      return noSpeech;
    };
    const job = speech('doubao');
    const { node, completions, claims } = fixture(t, [job, job], {
      isOperatorDoubaoAvailable: () => true,
      runOperatorDoubaoTranscription: provider.runOperatorDoubaoTranscription.bind(provider),
      queryOperatorDoubaoTranscription: provider.queryOperatorDoubaoTranscription.bind(provider),
      getOperatorDoubaoPendingTasks: provider.getOperatorDoubaoPendingTasks.bind(provider),
      clearOperatorDoubaoTask: provider.clearOperatorDoubaoTask.bind(provider),
    });
    const poll = node.poll();
    await flush();
    assert.equal(posted.length, 1);
    await advance(t, IDLE);
    await poll;
    assert.equal(completions[0]?.outcome, 'submission_unknown');
    assert.equal(completions[0]?.providerRequestId, posted[0]);
    assert.equal(provider.getOperatorDoubaoPendingTasks('fixture').length, 1);
    await node.poll();
    pending.resolve(noSpeech);
    await flush();
    assert.deepEqual(claims, ['job-0', 'job-1']);
    assert.equal(posted.length, 2);
    assert.notEqual(posted[0], posted[1]);
    assert.equal(queried.at(-1), posted[0]);
    assert.deepEqual(completions.map(x => [x.jobId, x.outcome, !!x.reconcile]), [
      ['job-0', 'submission_unknown', false], ['job-0', 'no_speech', true], ['job-1', 'no_speech', false],
    ]);
    assert.equal(provider.getOperatorDoubaoPendingTasks('fixture').length, 0);
  });
}

test('the real local ASR mutex remains held until the underlying worker exits', async t => {
  const pending = Promise.withResolvers();
  const adapter = Object.create(Plugin.prototype);
  let starts = 0;
  adapter.runLocalTranscription = async () => ++starts === 1 ? pending.promise : 'healthy';
  const local = speech('local_whisper_cpp');
  const { node, completions, claims } = fixture(t, [local, local], {
    getLocalAsrInstallStatus: () => ({ ready: true, ffmpegPath: 'fixture' }),
    downloadMediaToTempFile: makeFile,
    async verifyOperatorControlledMediaFile() {},
    runOperatorLocalTranscription: adapter.runOperatorLocalTranscription.bind(adapter),
    isOperatorLocalAsrAvailable: adapter.isOperatorLocalAsrAvailable.bind(adapter),
  });
  const poll = node.poll();
  await flush();
  assert.equal(adapter.isOperatorLocalAsrAvailable(), false);
  await advance(t, ASR);
  await poll;
  assert.equal(node.getSnapshot().active, false);
  assert.equal(adapter.isOperatorLocalAsrAvailable(), false);
  await node.poll();
  assert.deepEqual(claims, ['job-0']);
  assert.equal(starts, 1);
  pending.resolve('retired');
  await flush();
  assert.equal(adapter.isOperatorLocalAsrAvailable(), true);
  await node.poll();
  assert.deepEqual(claims, ['job-0', 'job-1']);
  assert.deepEqual(completions.map(x => x.outcome), ['failed', 'succeeded']);
  assert.equal(completions[1].transcription, 'healthy');
});

test('a provider cooldown skips new intents and preserves existing unsent IDs across retries', async t => {
  const provider = Object.create(Plugin.prototype);
  provider.settings = { pendingDoubaoTasks: {} };
  provider.getOperatorDoubaoApiKey = () => 'fixture';
  provider.savePendingDoubaoTask = async (key, task) => { provider.settings.pendingDoubaoTasks[key] = task; };
  const outstanding = [Promise.withResolvers(), Promise.withResolvers()];
  const posted = [];
  const noSpeech = { status: 200, headers: { 'X-Api-Status-Code': '20000003' } };
  providerTransport = async request => {
    assert.ok(request.headers['X-Api-Sequence']);
    posted.push(request.headers['X-Api-Request-Id']);
    return outstanding[posted.length - 1]?.promise || noSpeech;
  };
  const job = speech('doubao');
  provider.settings.pendingDoubaoTasks['operator:job-3:attempt-3:4'] = {
    requestId: 'prior-unsent', submitted: false, phase: 'intent',
  };
  const { node, completions, claims } = fixture(t, [job, job, job, job], {
    isOperatorDoubaoAvailable: () => true,
    runOperatorDoubaoTranscription: provider.runOperatorDoubaoTranscription.bind(provider),
  });
  for (let i = 0; i < 2; i++) {
    const poll = node.poll();
    await flush();
    await advance(t, IDLE);
    await poll;
  }
  await node.poll();
  assert.equal(posted.length, 2);
  assert.deepEqual(completions.map(x => x.outcome), ['submission_unknown', 'submission_unknown']);
  assert.equal(provider.settings.pendingDoubaoTasks['operator:job-2:attempt-2:3'], undefined);
  await node.poll();
  assert.deepEqual(claims, ['job-0', 'job-1']);
  const intent = provider.settings.pendingDoubaoTasks['operator:job-3:attempt-3:4'];
  assert.equal(intent.submitted, false);
  assert.equal(intent.phase, 'intent');
  await advance(t, IDLE);
  await node.poll();
  assert.equal(posted.length, 3);
  assert.notEqual(posted[2], intent.requestId);
  assert.equal(completions[2].outcome, 'no_speech');
  await node.poll();
  assert.equal(posted.length, 4);
  assert.equal(posted[3], intent.requestId);
  assert.equal(completions[3].outcome, 'no_speech');
  assert.deepEqual(claims, ['job-0', 'job-1', 'job-2', 'job-3']);
  outstanding.forEach(p => p.resolve(noSpeech));
  await flush();
  assert.equal(completions.length, 4);
});

// Even a stale peer that always has another job must not see a claim while
// this lane cannot renew or return a result.
for (const failure of ['capacity', 'claim', 'heartbeat', 'complete']) {
  test('a cooling ' + failure + ' transport prevents new claims until it can really run', async t => {
    const pending = [Promise.withResolvers(), Promise.withResolvers()];
    const claims = [], outcomes = [];
    let calls = 0;
    const node = createOperatorMediaNode({
      env: { WECHAT_INBOX_OPERATOR_NODE_ENABLED: '1', WECHAT_INBOX_OPERATOR_NODE_ID: 'fixture',
        WECHAT_INBOX_OPERATOR_NODE_TOKEN: 'fixture', WECHAT_INBOX_OPERATOR_NODE_API_BASE: 'https://fixture.invalid' },
      mediaIdleTimeoutMs: IDLE, heartbeatIntervalMs: 60_000,
      setTimer: () => 1, clearTimer() {}, setCapacityTimer: () => 1, clearCapacityTimer() {},
      plugin: {
        getLocalAsrInstallStatus: () => ({ ready: false, ffmpegPath: 'fixture' }),
        uploadWorkerMediaForJob() { throw Error('unexpected upload'); },
        acquireOperatorWechatArticleContent: () => ({ content: { markdown: 'healthy' } }),
      },
      async request(route, body) {
        const kind = route.split('/').at(-1);
        if (kind === 'complete') outcomes.push(body.outcome);
        if (kind === failure && calls++ < 2) return pending[calls - 1].promise;
        if (kind === 'claim') {
          const jobId = 'fixture-' + claims.length;
          claims.push(jobId);
          return { jobs: [{ ...article, jobId, attemptId: 'a-' + jobId, leaseToken: 'fixture', fencingVersion: 1 }] };
        }
        return {};
      },
    });
    node.start();
    t.after(() => node.stop());
    for (let i = 0; i < 2; i++) {
      const poll = node.poll();
      await flush();
      await advance(t, IDLE);
      await poll;
    }
    const prior = claims.length;
    assert.equal(prior, ['claim', 'capacity'].includes(failure) ? 0 : 2);
    await advance(t, IDLE - 1);
    await node.poll();
    assert.equal(claims.length, prior);
    assert.equal(calls, 2);
    await advance(t, 1);
    await node.poll();
    assert.equal(claims.length, prior + 1);
    assert.equal(outcomes.at(-1), 'succeeded');
    assert.equal(calls, 3);
    pending.forEach(p => p.resolve({}));
    await flush();
    assert.equal(outcomes.length, prior + 1);
  });
}
