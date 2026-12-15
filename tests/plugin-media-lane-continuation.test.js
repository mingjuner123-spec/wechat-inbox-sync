'use strict';

// Exercise real capacity, claim, heartbeat, completion and automatic re-polling.
// Only the protocol peer and external platform/ASR handlers are simulated.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createOperatorMediaNode } = require('../obsidian-plugin/wechat-inbox-sync/src/operator-media-node');

const IDLE = 20_000;
const TOTAL = IDLE * 4;
const POLL = 1_000;
const flush = () => new Promise(resolve => setImmediate(resolve));
const task = (jobId, fields) => ({
  jobId, phase: 'media', leaseToken: 'fixture-' + jobId, attemptId: 'attempt-' + jobId,
  fencingVersion: 1, ...fields,
});
const first = task('note', { sourceType: 'xiaohongshu_url', sourceUrl: 'https://www.xiaohongshu.com/explore/fixture' });
const next = task('article', { sourceType: 'wechat_article', sourceUrl: 'https://mp.weixin.qq.com/s/fixture' });
const speech = task('speech', { phase: 'asr', backend: 'doubao', controlledMediaUrl: 'https://fixture.invalid/audio' });
const noteResult = { kind: 'content', content: { markdown: 'First note' } };

async function fixture(t, { queue = [first], hold = '', renew } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000_000 });
  t.mock.method(performance, 'now', () => Date.now());
  const advance = async ms => { t.mock.timers.tick(ms); await flush(); };
  const claims = [], beats = [], results = [], handlers = {};
  const pending = Object.fromEntries(queue.map(job => [job.jobId, Promise.withResolvers()]));
  const delayedResponse = Promise.withResolvers();
  const capture = key => (_url, options) => {
    handlers[key] = options;
    // Intentionally ignore abort. A non-cooperative source must not hold a lane.
    return pending[key].promise;
  };
  const node = createOperatorMediaNode({
    env: {
      WECHAT_INBOX_OPERATOR_NODE_ENABLED: '1', WECHAT_INBOX_OPERATOR_NODE_ID: 'fixture',
      WECHAT_INBOX_OPERATOR_NODE_TOKEN: 'fixture', WECHAT_INBOX_OPERATOR_NODE_API_BASE: 'https://fixture.invalid',
    },
    pollIntervalMs: POLL, heartbeatIntervalMs: 5_000,
    mediaIdleTimeoutMs: IDLE, mediaTotalTimeoutMs: TOTAL,
    plugin: {
      getLocalAsrInstallStatus: () => ({ ready: false, ffmpegPath: 'fixture' }),
      uploadWorkerMediaForJob() { throw Error('unexpected upload'); },
      acquireOperatorXiaohongshuContent: capture('note'),
      acquireOperatorWechatArticleContent: capture('article'),
      isOperatorDoubaoAvailable: () => true,
      async runOperatorDoubaoTranscription(url, options) {
        await options.beforeSubmit('fixture-provider');
        options.beforePost();
        return capture('speech')(url, options);
      },
    },
    request: async (path, body) => {
      if (path.endsWith('/claim')) {
        const index = queue.findIndex(job => body.phases.includes(job.phase) && (!body.backend || job.backend === body.backend));
        if (index < 0) return { jobs: [] };
        const [job] = queue.splice(index, 1);
        claims.push(job.jobId);
        return { jobs: [job] };
      }
      if (path.endsWith('/heartbeat')) {
        beats.push(body.jobId);
        if (body.jobId === first.jobId) {
          const count = beats.filter(id => id === first.jobId).length;
          if (renew) return renew(count, body);
          if ((hold === 'initial' && count === 1) || (hold === 'renewal' && count === 3)) return delayedResponse.promise;
        }
      }
      if (path.endsWith('/complete')) {
        results.push(body);
        if (hold === 'completion' && body.jobId === first.jobId) return delayedResponse.promise;
      }
      return { success: true };
    },
  });
  t.after(async () => {
    delayedResponse.resolve({});
    for (const work of Object.values(pending)) work.resolve({});
    await flush();
    await node.stop();
    t.mock.timers.reset();
  });
  assert.equal(node.start(), true);
  await flush();
  await advance(node.getSnapshot().lanes[0].nextPollDelayMs);
  assert.ok(claims.includes('note'), 'real media lane acquired the first task');
  if (hold !== 'initial') assert.ok(handlers.note);
  return { node, pending, handlers, claims, results, beats, advance, delayedResponse };
}

test('a stuck note with live heartbeats releases the media lane for a different platform while ASR continues', async t => {
  const { node, pending, handlers, claims, results, beats, advance, delayedResponse } =
    await fixture(t, { queue: [first, next, speech], hold: 'renewal' });
  assert.ok(handlers.speech);
  await advance(5_000);
  await advance(5_000);
  await advance(IDLE - 10_001);
  assert.ok(beats.filter(id => id === 'note').length >= 3);
  assert.equal(results.length, 0);
  assert.equal(handlers.note.signal.aborted, false);
  await advance(1);
  await advance(POLL);
  assert.deepEqual(claims.filter(id => id !== 'speech'), ['note', 'article'], 'the next automatic media claim must not wait for a stuck handler');
  assert.deepEqual(results.map(r => [r.attemptId, r.outcome, r.error?.code, r.error?.retryable]),
    [[first.attemptId, 'failed', 'OPERATOR_MEDIA_STALLED', true]]);
  assert.equal(handlers.note.signal.aborted, true);
  assert.ok(handlers.article);
  const previousBeats = beats.filter(id => id === 'note').length;
  pending.note.resolve(noteResult);
  delayedResponse.reject(Object.assign(new Error('retired attempt'), { code: 'LEASE_LOST' }));
  await flush();
  await advance(5_000);
  assert.equal(beats.filter(id => id === 'note').length, previousBeats);
  assert.equal(handlers.article.signal.aborted, false);
  assert.notEqual(node.getSnapshot().lanes[0].lastErrorCode, 'LEASE_LOST');
  assert.equal(results.length, 1);
  pending.article.resolve({ content: { markdown: 'Second article' } });
  await flush();
  assert.equal(results[1]?.attemptId, next.attemptId);
  assert.equal(results[1].content.markdown, 'Second article');
  await advance(TOTAL);
  assert.equal(handlers.speech.signal.aborted, false);
  assert.equal(results.length, 2);
  pending.speech.resolve({ transcription: 'Speech', providerRequestId: 'fixture-provider' });
  await flush();
  assert.deepEqual(results.map(r => [r.jobId, r.outcome]),
    [['note', 'failed'], ['article', 'succeeded'], ['speech', 'succeeded']]);
  assert.equal(node.getSnapshot().active, false);
});

test('increasing downloaded bytes let a slow acquisition complete beyond the idle threshold', async t => {
  const { handlers, results, advance, pending } = await fixture(t);
  for (const receivedBytes of [10, 20, 30]) {
    await advance(IDLE - 1);
    handlers.note.onProgress({ receivedBytes });
  }
  await advance(IDLE - 1);
  assert.equal(handlers.note.signal.aborted, false);
  pending.note.resolve(noteResult);
  await flush();
  await advance(TOTAL);
  assert.deepEqual(results.map(r => [r.jobId, r.outcome, r.content?.markdown]), [['note', 'succeeded', 'First note']]);
});

test('duplicate and decreasing progress do not keep a stalled acquisition alive', async t => {
  const { handlers, results, advance } = await fixture(t);
  await advance(IDLE / 2);
  handlers.note.onProgress({ loaded: 10 });
  await advance(IDLE / 2);
  handlers.note.onProgress({ loaded: 10 });
  await advance(IDLE / 2 - 1);
  handlers.note.onProgress({ loaded: 8 });
  assert.equal(results.length, 0);
  await advance(1);
  assert.deepEqual(results.map(r => r.error?.code), ['OPERATOR_MEDIA_STALLED']);
});

test('late progress from the retired attempt cannot reset the next platform’s idle budget', async t => {
  const { handlers, pending, results, advance } = await fixture(t, { queue: [first, next] });
  await advance(IDLE);
  await advance(POLL);
  assert.ok(handlers.article);
  await advance(IDLE - 1);
  handlers.note.onProgress({ receivedBytes: 100 });
  pending.note.reject(new Error('retired source failed late'));
  await flush();
  assert.equal(results.length, 1);
  await advance(1);
  assert.deepEqual(results.map(r => [r.attemptId, r.error?.code]),
    [[first.attemptId, 'OPERATOR_MEDIA_STALLED'], [next.attemptId, 'OPERATOR_MEDIA_STALLED']]);
});

test('even a never-ending trickle of bytes is bounded by the total acquisition deadline', async t => {
  const { handlers, results, advance } = await fixture(t);
  for (let elapsed = IDLE / 2; elapsed < TOTAL; elapsed += IDLE / 2) {
    await advance(IDLE / 2);
    handlers.note.onProgress({ receivedBytes: elapsed });
  }
  await advance(IDLE / 2 - 1);
  assert.equal(results.length, 0);
  await advance(1);
  assert.equal(handlers.note.signal.aborted, true);
  assert.deepEqual(results.map(r => [r.jobId, r.outcome, r.error?.retryable]), [['note', 'failed', true]]);
});

test('a stuck initial heartbeat cannot start stale work after the lane moves on', async t => {
  const { handlers, pending, results, advance, delayedResponse } = await fixture(t, { queue: [first, next], hold: 'initial' });
  assert.equal(handlers.note, undefined);
  await advance(IDLE);
  await advance(POLL);
  assert.ok(handlers.article);
  assert.deepEqual(results.map(r => [r.attemptId, r.error?.code, r.error?.retryable]),
    [[first.attemptId, 'OPERATOR_MEDIA_STALLED', true]]);
  delayedResponse.resolve({ success: true });
  await flush();
  assert.equal(handlers.note, undefined);
  pending.article.resolve({ content: { markdown: 'Second article' } });
  await flush();
  assert.deepEqual(results.map(r => [r.jobId, r.outcome]), [['note', 'failed'], ['article', 'succeeded']]);
});

test('an unknown completion response frees the lane without a second conflicting submission', async t => {
  const { handlers, pending, results, advance, delayedResponse } = await fixture(t, { queue: [first, next], hold: 'completion' });
  pending.note.resolve(noteResult);
  await flush();
  assert.deepEqual(results.map(r => [r.jobId, r.outcome]), [['note', 'succeeded']]);
  await advance(IDLE);
  await advance(POLL);
  assert.ok(handlers.article);
  delayedResponse.reject(new Error('first completion response lost'));
  await flush();
  assert.equal(handlers.article.signal.aborted, false);
  pending.article.resolve({ content: { markdown: 'Second article' } });
  await flush();
  assert.deepEqual(results.map(r => [r.jobId, r.outcome]), [['note', 'succeeded'], ['article', 'succeeded']]);
});


const renewed = (body, ms = 12_000) => ({
  success: true,
  data: { jobId: body.jobId, attemptId: body.attemptId, fencingVersion: body.fencingVersion,
    leaseExpiresAt: new Date(Date.now() + ms).toISOString() },
});

test('renewal outage cancels even a progressing capture at the last confirmed lease and skips stale completion', async t => {
  const { handlers, pending, results, advance, claims } = await fixture(t, {
    queue: [first, next], renew(n, body) {
      if (n === 1) return renewed(body);
      throw Object.assign(new Error('transient'), { code: 'OPERATOR_NODE_REQUEST_TIMEOUT' });
    },
  });
  await advance(5000);
  handlers.note.onProgress({ received: 1024 });
  assert.equal(handlers.note.signal.aborted, false);
  await advance(6999);
  assert.equal(handlers.note.signal.aborted, false);
  await advance(1);
  assert.equal(handlers.note.signal.aborted, true);
  await advance(POLL);
  pending.note.resolve(noteResult);
  pending.article.resolve({ content: { markdown: 'next' } });
  await flush();
  assert.deepEqual(claims, ['note', 'article']);
  assert.deepEqual(results.map(x => x.jobId), ['article']);
});

test('a recovered renewal extends a valid slow task, and simultaneous polling cannot duplicate it', async t => {
  const { node, handlers, pending, results, claims, advance } = await fixture(t, {
    queue: [first], renew(n, body) {
      if (n === 2) throw Error('temporary outage');
      return renewed(body);
    },
  });
  const joined = [node.poll(), node.poll()];
  for (let step = 1; step <= 6; step++) {
    await advance(5000);
    handlers.note.onProgress({ received: step });
    assert.equal(handlers.note.signal.aborted, false);
  }
  pending.note.resolve(noteResult);
  await Promise.all(joined);
  assert.deepEqual(claims, ['note']);
  assert.deepEqual(results.map(x => x.outcome), ['succeeded']);
});

for (const failure of ['LEASE_LOST', 'JOB_CANCELLED', 'mismatch']) {
  test('renewal ' + failure + ' fences the retired owner before the next task', async t => {
    const { handlers, pending, results, advance } = await fixture(t, {
      queue: [first, next], renew(n, body) {
        if (n === 1) return renewed(body);
        if (failure === 'mismatch') return renewed({ ...body, fencingVersion: body.fencingVersion + 1 });
        throw Object.assign(Error('fixture'), { code: failure });
      },
    });
    await advance(5000);
    assert.equal(handlers.note.signal.aborted, true);
    await advance(POLL);
    pending.note.resolve(noteResult);
    await flush();
    assert.equal(handlers.article.signal.aborted, false);
    assert.equal(results.length, 0);
  });
}

test('an incomplete response cannot renew a known lease or revive a retired attempt', async t => {
  const { handlers, advance, results } = await fixture(t, {
    queue: [first, next], renew(n, body) {
      return n === 1 ? renewed(body) : { success: true, data: {} };
    },
  });
  await advance(5000);
  await advance(5000);
  assert.equal(handlers.note.signal.aborted, false);
  await advance(2000);
  assert.equal(handlers.note.signal.aborted, true);
  await advance(POLL);
  assert.ok(handlers.article);
  assert.equal(results.length, 0);
});
