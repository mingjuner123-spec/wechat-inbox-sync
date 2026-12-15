'use strict';

// Optional sibling service checkout. No live SDK, database, network or credentials.
// Set WECHAT_INBOX_FALLBACK_ROOT to the local syncApi/cloud-fallback directory.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createOperatorMediaNode } = require('../obsidian-plugin/wechat-inbox-sync/src/operator-media-node');
const service = process.env.WECHAT_INBOX_FALLBACK_ROOT;
const flush = () => new Promise(resolve => setImmediate(resolve));

function memoryDb() {
  const collections = new Map();
  const matches = (doc, filter) => Object.entries(filter).every(([k, v]) => {
    if (typeof v !== 'object' || !v) return doc[k] === v;
    for (const [op, value] of Object.entries(v)) {
      if (op === '$in') return value.includes(doc[k]);
      if (op === '$lte' && !(doc[k] <= value)) return false;
      if (op === '$gt' && !(doc[k] > value)) return false;
    }
    return true;
  });
  const db = {
    async createCollection() {},
    async runTransaction(callback) { return { result: await callback(db) }; },
    collection(name) {
      if (!collections.has(name)) collections.set(name, new Map());
      const table = collections.get(name);
      return {
        doc(id) {
          return {
            async get() {
              if (!table.has(id)) throw Object.assign(Error('document not found'), { code: 'NOT_FOUND' });
              return { data: structuredClone(table.get(id)) };
            },
            async set({ data }) { table.set(id, structuredClone(data)); },
            async update({ data }) { table.set(id, { ...table.get(id), ...structuredClone(data) }); },
          };
        },
        where(filter) {
          let field;
          let limit = Infinity;
          return {
            orderBy(key) { field = key; return this; },
            limit(n) { limit = n; return this; },
            async get() {
              const result = [...table].map(([id, doc]) => ({ _id: id, ...doc })).filter(item => matches(item, filter));
              if (field) result.sort((a, b) => String(a[field]).localeCompare(String(b[field])));
              return { data: structuredClone(result.slice(0, limit)) };
            },
          };
        },
      };
    },
  };
  return db;
}

const sources = {
  xiaohongshu: 'https://www.xiaohongshu.com/explore/fixture',
  douyin: 'https://www.douyin.com/note/1234567890',
  wechat_article: 'https://mp.weixin.qq.com/s/fixture',
  zhihu_article: 'https://www.zhihu.com/question/123/answer/456',
  toutiao_article: 'https://www.toutiao.com/article/12345678',
  wechat_channels: 'https://weixin.qq.com/sph/fixture',
  bilibili: 'https://www.bilibili.com/video/BV1abc',
  xiaoyuzhou: 'https://www.xiaoyuzhoufm.com/episode/fixture',
  x: 'https://x.com/fixture/status/1234567890',
};

for (const [platform, source] of Object.entries(sources)) {
  test('real repository keeps the final retry for ' + platform + ' and admits articles during cooldown', {
    skip: !service && 'requires the local fallback service checkout',
  }, async t => {
    const state = require(path.resolve(service, 'state.js'));
    const { authenticateWorker } = require(path.resolve(service, 'http.js'));
    const { createCloudFallbackRepository } = require(path.resolve(service, 'repository.js'));
    assert.equal(state.DEFAULT_MAX_RETRIES, 2);
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.parse('2026-12-14T00:00:00Z') });
    t.mock.method(performance, 'now', () => Date.now());
    const advance = async ms => { t.mock.timers.tick(ms); await flush(); };
    const db = memoryDb();
    const now = () => new Date().toISOString();
    const workerNodes = [{ workerId: 'fixture', token: 'fixture', maxSlots: 3,
      capabilities: Object.values(state.WORKER_CAPABILITY) }];
    const repository = createCloudFallbackRepository({ db, now, workerNodes,
      command: { gt: n => ({ $gt: n }), lte: n => ({ $lte: n }), in: values => ({ $in: values }) } });
    const insert = async (jobId, sourceType, sourceUrl) => {
      const job = state.buildJobDocument({ jobId, sourceType, sourceUrl, openid: 'fixture', clientId: 'test' }, now());
      await db.collection(state.FALLBACK_COLLECTION).doc(jobId).set({ data: job });
    };
    const type = platform.endsWith('_article') ? platform : platform + '_url';
    const other = platform === 'wechat_article' ? 'toutiao_article' : 'wechat_article';
    await insert('first', type, source);
    const pending = [Promise.withResolvers(), Promise.withResolvers()];
    const claims = [], failures = [], pulses = [];
    let attempts = 0;
    const article = () => ({ content: { markdown: 'healthy article' } });
    const capture = () => {
      if (attempts++ < 2) return pending[attempts - 1].promise;
      if (platform === 'wechat_channels') {
        const tmp = path.join(require('node:os').tmpdir(), 'media-test-' + require('node:crypto').randomUUID() + '.mp3');
        require('node:fs').writeFileSync(tmp, 'fixture', { flag: 'wx' });
        return tmp;
      }
      return { kind: 'content', resultKind: 'content', content: { markdown: 'healthy after probe' },
        transcription: 'healthy transcript' };
    };
    let pulse;
    const node = createOperatorMediaNode({
      env: { WECHAT_INBOX_OPERATOR_NODE_ENABLED: '1', WECHAT_INBOX_OPERATOR_NODE_ID: 'fixture',
        WECHAT_INBOX_OPERATOR_NODE_TOKEN: 'fixture', WECHAT_INBOX_OPERATOR_NODE_API_BASE: 'https://fixture.invalid' },
      mediaIdleTimeoutMs: 61_000, heartbeatIntervalMs: 120_000,
      setTimer: () => 1, clearTimer() {}, setCapacityTimer(fn) { pulse = fn; return 1; }, clearCapacityTimer() {},
      plugin: {
        getLocalAsrInstallStatus: () => ({ ready: ['wechat_channels', 'x'].includes(platform), ffmpegPath: 'fixture' }),
        transcodeCloudFallbackMediaToMp3: file => ({ path: file, owned: false }),
        runOperatorLocalTranscription: () => 'healthy transcript',
        acquireOperatorNativePlatformContent: capture,
        hydrateBilibiliTranscript: capture,
        hydrateXiaoyuzhouTranscript: capture,
        acquireOperatorWechatChannelsMediaToTempFile: capture,
        acquireOperatorXVideoContent: capture,
        acquireOperatorToutiaoArticleContent: platform === 'toutiao_article' ? capture : article,
        acquireOperatorZhihuArticleContent: capture,
        uploadWorkerMediaForJob() { throw Error('unexpected upload'); },
        acquireOperatorWechatArticleContent: platform === 'wechat_article' ? capture : article,
        acquireOperatorXiaohongshuContent: capture, acquireOperatorDouyinNoteContent: capture,
        acquireOperatorDouyinMediaToTempFile() { throw Error('unexpected second capture'); },
      },
      async request(route, body) {
        const context = authenticateWorker({ workerNodes, body,
          request: { headers: { 'x-cloud-transcription-worker-token': 'fixture' } } });
        if (route.endsWith('/capacity')) {
          pulses.push(context.runtimeCapabilities);
          return repository.heartbeatFallbackWorker(context, body);
        }
        if (route.endsWith('/claim')) {
          const jobs = await repository.claimFallbackJobs({ ...body, workerContext: context });
          claims.push(...jobs.map(item => item.jobId));
          return { jobs };
        }
        if (route.endsWith('/heartbeat')) return repository.heartbeatFallbackJob(body);
        if (route.endsWith('/complete')) {
          if (body.outcome === 'failed') failures.push(body.error.code);
          return repository.completeFallbackJob(body);
        }
        throw Error('unexpected fixture route');
      },
    });
    node.start();
    t.after(() => node.stop());
    const read = id => repository.getFallbackJobForWorker(id);
    for (const backoff of [15_000, 30_000]) {
      const poll = node.poll();
      await flush();
      assert.equal(attempts, failures.length + 1, JSON.stringify(node.getSnapshot()));
      await advance(61_000);
      await poll;
      const job = await read('first');
      assert.equal(job.retryable, true);
      assert.equal(Date.parse(job.nextRunAt) - Date.now(), backoff);
      assert.equal(job.retryCount, failures.length);
      if (backoff === 15_000) await advance(backoff);
    }
    const cooldown = platform === 'douyin' ? 30_000 : 60_000;
    await insert('untouched', type, source);
    await insert('article', other, sources[other]);
    await advance(cooldown - 1);
    pulse();
    await flush();
    const hidden = platform === 'douyin' ? 'media_transcode' : platform === 'x' ? 'x_video' : platform;
    await node.poll();
    await node.poll();
    assert.equal((await read('first')).retryCount, 2);
    assert.equal((await read('untouched')).retryCount, 0);
    assert.ok(!pulses.at(-1).includes(hidden));
    assert.ok(pulses.at(-1).includes(other));
    if (platform !== 'douyin') assert.ok(pulses.at(-1).includes('media_transcode'));
    assert.deepEqual(claims, ['first', 'first', 'article']);
    assert.equal((await read('article')).status, 'succeeded');
    await advance(1);
    await node.poll();
    await node.poll();
    assert.equal(attempts, 4);
    assert.equal((await read('first')).status, 'succeeded');
    assert.equal((await read('untouched')).status, 'succeeded');
    assert.deepEqual(failures, ['OPERATOR_MEDIA_STALLED', 'OPERATOR_MEDIA_STALLED']);
    pending.forEach(work => work.resolve({}));
  });
}
