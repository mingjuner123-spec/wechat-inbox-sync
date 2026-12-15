'use strict';

// Build the isolated plugin bundle first. No network, vault or real worker calls.
const { test, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { createOperatorMediaNode } = require('../obsidian-plugin/wechat-inbox-sync/src/operator-media-node');
const { createZhihuDeadline } = require('../obsidian-plugin/wechat-inbox-sync/src/operator-zhihu-deadline');
const root = '../obsidian-plugin/wechat-inbox-sync/';
const env = {
  WECHAT_INBOX_OPERATOR_NODE_ENABLED: '1', WECHAT_INBOX_OPERATOR_NODE_ID: 'fixture',
  WECHAT_INBOX_OPERATOR_NODE_TOKEN: 'fixture', WECHAT_INBOX_OPERATOR_NODE_API_BASE: 'https://example.invalid',
};
const saved = Object.keys(env).map(k => [k, process.env[k]]);
const origLoad = Module._load;
const origWindow = global.window;
let browser, request, transport, closes, plugin;
const url = 'https://www.zhihu.com/question/123456/answer/789012';
const text = '合成测试文章，用于验证媒体获取、超时清理及迟到结果隔离。'.repeat(6);
const valid = { markdown: text, assets: [] };
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
};
class BrowserWindow {
  constructor() {
    this.webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler() {}, getURL: () => url, executeJavaScript: () => browser(),
    });
  }
  async loadURL() { this.webContents.emit('did-finish-load'); }
  destroy() { closes++; this.webContents.removeAllListeners(); }
}
Module._load = function(name, ...args) {
  if (name === 'obsidian') return {
    Plugin: class {}, PluginSettingTab: class {}, Modal: class {}, Setting: class {}, Notice: class {},
    requestUrl: options => request(options),
  };
  if (name === 'electron') return { remote: { BrowserWindow, session: { fromPartition: () => ({}) } } };
  if (name === 'https') return { request: (...a) => transport(...a) };
  return origLoad.call(this, name, ...args);
};
const Plugin = require(root + 'main.js');
const flush = () => new Promise(resolve => setImmediate(resolve));
async function advance(t, ms) { t.mock.timers.tick(ms); await flush(); }
beforeEach(t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1000000 });
  t.mock.method(performance, 'now', () => Date.now());
  Object.assign(process.env, env);
  global.window = { setTimeout, clearTimeout };
  plugin = Object.create(Plugin.prototype);
  closes = 0;
  browser = async () => valid;
  request = async () => { throw Error('fixture'); };
  transport = () => { throw Error('network disabled'); };
});
afterEach(t => t.mock.timers.reset());
after(() => {
  Module._load = origLoad;
  global.window = origWindow;
  for (const [k,v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});
function worker({ beat = () => {}, complete = () => {} } = {}) {
  let claimed = 0;
  const results = [];
  const node = createOperatorMediaNode({
    plugin, env, setTimer: () => 1, clearTimer() {}, setCapacityTimer: () => 1, clearCapacityTimer() {},
    request: async (p, body) => {
      if (p.endsWith('/claim')) return { jobs: [{
        jobId: 'mock', workerId: 'fixture', leaseToken: 'fixture', sourceType: 'zhihu_article',
        sourceUrl: url, phase: 'media', attemptId: 'attempt-' + (++claimed), fencingVersion: claimed,
      }] };
      if (p.endsWith('/complete')) { results.push(body); await complete(body); }
      if (p.endsWith('/heartbeat')) await beat(body);
      return { success: true, data: body };
    },
  });
  node.start();
  return { node, results };
}
test('slow valid browser completes once and never calls HTTP', async t => {
  const late = deferred();
  browser = () => late.promise;
  let calls = 0;
  request = () => { calls++; };
  const { node, results } = worker();
  const p = node.poll(); await flush(); await advance(t, 2500); await advance(t, 56000);
  assert.equal(node.getSnapshot().active, true);
  late.resolve(valid); await p;
  assert.equal(closes, 1);
  assert.equal(calls, 0);
  assert.deepEqual(results.map(r => r.outcome), ['succeeded']);
  await node.stop();
});
test('browser timeout destroys window, ignores late result and allows an HTTP success', async t => {
  const late = deferred();
  browser = () => late.promise;
  request = async () => ({ status: 200, text: '<script id="js-initialData">' + JSON.stringify({
    initialState: { entities: { answers: { '789012': { content: text } } } },
  }) + '</script>' });
  const { node, results } = worker();
  const p = node.poll(); await flush(); await advance(t, 2500); await advance(t, 57500);
  assert.equal(closes, 1);
  await p; late.reject(Error('stale')); await flush();
  assert.deepEqual(results.map(r => r.outcome), ['succeeded']);
  await node.stop();
});
test('total deadline wins over late browser, requestUrl and Node, next claim can proceed', async t => {
  const b = deferred(), h = deferred(), n = deferred();
  browser = () => b.promise; request = () => h.promise;
  let signal;
  plugin.downloadWebpageHtmlViaNode = (u, headers, s) => { signal = s; return n.promise; };
  const { node, results } = worker();
  const p = node.poll(); await flush(); await advance(t, 2500); await advance(t, 57500);
  await advance(t, 30000); assert.equal(signal.aborted, false);
  await advance(t, 150000); await p;
  assert.equal(signal.aborted, true);
  assert.equal(results[0].error.code, 'OPERATOR_ZHIHU_TOTAL_TIMEOUT');
  assert.equal(node.getSnapshot().active, false);
  browser = async () => valid;
  const q = node.poll(); await flush(); await advance(t, 2500); await q;
  b.resolve(valid); h.resolve({ status: 200, text }); n.reject(Error('late')); await flush();
  assert.deepEqual(results.map(r => [r.attemptId, r.outcome]), [['attempt-1', 'failed'], ['attempt-2', 'succeeded']]);
  await node.stop();
});
for (const code of ['LEASE_LOST', 'JOB_CANCELLED']) {
  test(code + ' aborts a pending renderer without a stale completion', async t => {
    const late = deferred();
    browser = () => late.promise;
    let beats = 0;
    const { node, results } = worker({ beat() {
      if (++beats > 1) throw Object.assign(Error('fixture'), { code });
    } });
    const p = node.poll(); await flush(); await advance(t, 2500); await advance(t, 27500);
    await p; late.resolve(valid); await flush();
    assert.equal(closes, 1);
    assert.equal(node.getSnapshot().active, false);
    assert.equal(results.length, 0);
    await node.stop();
  });
}
test('late lease loss cannot abort the next task on the same lane', async t => {
  const oldHeartbeat = deferred(), slow = deferred();
  let beats = 0;
  const { node, results } = worker({ beat() { if (++beats === 2) return oldHeartbeat.promise; } });
  browser = () => slow.promise;
  const p = node.poll(); await flush(); await advance(t, 2500); await advance(t, 27500);
  slow.resolve(valid); await p;
  browser = async () => valid;
  const q = node.poll(); await flush();
  oldHeartbeat.reject(Object.assign(Error('fixture'), { code: 'LEASE_LOST' }));
  await advance(t, 2500); await q;
  assert.deepEqual(results.map(r => r.outcome), ['succeeded', 'succeeded']);
  await node.stop();
});
test('a lost completion response does not turn success into another failed completion', async t => {
  const { node, results } = worker({ complete() { throw Error('ambiguous response'); } });
  const p = node.poll(); await flush(); await advance(t, 2500); await p;
  assert.deepEqual(results.map(r => r.outcome), ['succeeded']);
  assert.equal(node.getSnapshot().active, false);
  await node.stop();
});
test('stop interrupts requestUrl, skips Node and releases the current job only once', async t => {
  let calls = 0, nodeCalls = 0;
  const late = deferred();
  browser = async () => { throw Error('fixture'); };
  request = () => { calls++; return late.promise; };
  plugin.downloadWebpageHtmlViaNode = () => { nodeCalls++; };
  const { node, results } = worker();
  const p = node.poll(); await flush(); await advance(t, 2500);
  assert.equal(calls, 1);
  await node.stop(); await p;
  late.resolve({ status: 200, text }); await flush();
  assert.equal(nodeCalls, 0);
  assert.deepEqual(results.map(r => r.error.code), ['OPERATOR_NODE_STOPPED']);
});
test('the Node fallback carries the signal across redirects, aborting the live hop', async t => {
  const controller = new AbortController();
  let calls = 0, aborted = 0;
  const signals = [];
  browser = async () => { throw Error('fixture'); };
  transport = (target, opts, respond) => {
    const req = new EventEmitter();
    signals.push(opts.signal);
    req.setTimeout = () => {};
    req.end = () => {
      if (++calls === 1) {
        const res = Object.assign(new EventEmitter(), { statusCode: 302, headers: { location: '/p/12345' } });
        respond(res); res.emit('end'); req.emit('close');
      } else {
        opts.signal.addEventListener('abort', () => {
          aborted++; req.emit('error', Error('aborted')); req.emit('close');
        });
      }
    };
    return req;
  };
  const p = plugin.acquireOperatorZhihuArticleContent(url, { signal: controller.signal });
  await advance(t, 2500);
  assert.equal(calls, 2);
  assert.equal(signals[0], signals[1]);
  controller.abort();
  await assert.rejects(p, { name: 'AbortError' });
  assert.equal(aborted, 1);
});
test('redirect limit and HTTPS check remain active for the Node fallback', async () => {
  let calls = 0;
  transport = (target, opts, respond) => {
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.end = () => {
      calls++;
      const res = Object.assign(new EventEmitter(), { statusCode: 302, headers: { location: '/p/12345' } });
      respond(res); res.emit('end'); req.emit('close');
    };
    return req;
  };
  await assert.rejects(plugin.downloadWebpageHtmlViaNode(url, {}, new AbortController().signal), /invalid manifest redirect/);
  await assert.rejects(plugin.downloadWebpageHtmlViaNode('http://example.invalid'), /invalid manifest redirect/);
  assert.equal(calls, 6);
});
test('each step has its own deadline even without a parent signal', async t => {
  for (const [stage, ms] of [['browser', 60000], ['request', 30000], ['node', 180000]]) {
    const step = createZhihuDeadline();
    let child;
    const p = step(stage, signal => { child = signal; return deferred().promise; });
    const checked = assert.rejects(p, { code: 'OPERATOR_ZHIHU_' + stage.toUpperCase() + '_TIMEOUT' });
    await advance(t, ms - 1); assert.equal(child.aborted, false);
    await advance(t, 1); await checked; assert.equal(child.aborted, true);
  }
});
test('pre-cancelled task never starts a transport', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(plugin.acquireOperatorZhihuArticleContent(url, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(closes, 0);
});
test('uncancellable requestUrl stays single-flight until it actually settles', async t => {
  let calls = 0, fallbacks = 0;
  const orphan = deferred();
  browser = async () => { throw Error('no browser'); };
  request = () => { calls++; return calls === 1 ? orphan.promise : Promise.reject(Error('fixture')); };
  plugin.downloadWebpageHtmlViaNode = async () => { fallbacks++; return ''; };
  const { node, results } = worker();
  const first = node.poll(); await flush(); await advance(t, 2500); await advance(t, 30000); await first;
  assert.equal(calls, 1);
  for (let i = 0; i < 3; i++) {
    const next = node.poll(); await flush(); await advance(t, 2500); await next;
  }
  assert.equal(calls, 1);
  assert.equal(fallbacks, 4);
  assert.equal(results.length, 4);
  orphan.reject(Error('late')); await flush();
  const last = node.poll(); await flush(); await advance(t, 2500); await last;
  assert.equal(calls, 2);
  assert.equal(results.length, 5);
  await node.stop();
});


test('operator short-link cancellation closes the live redirect, not the finished hop', async () => {
  const controller = new AbortController();
  const destroyed = [];
  let calls = 0;
  transport = (_url, _options, respond) => {
    const id = ++calls;
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.destroy = () => { destroyed.push(id); req.emit('error', Error('aborted')); };
    req.end = () => {
      if (id === 1) respond({ statusCode: 302, headers: { location: 'https://www.douyin.com/video/1234567890' }, resume() {} });
    };
    return req;
  };
  const started = plugin.resolveOperatorDouyinSourceUrl('https://v.douyin.com/fixture/', controller.signal);
  await flush();
  assert.equal(calls, 2);
  controller.abort();
  await assert.rejects(started, { name: 'AbortError' });
  assert.deepEqual(destroyed, [2]);
  await assert.rejects(plugin.resolveOperatorDouyinSourceUrl('https://v.douyin.com/fixture/', controller.signal), { name: 'AbortError' });
  assert.equal(calls, 2);
});
