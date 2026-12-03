'use strict';
const assert = require('node:assert/strict');
const { createOperatorMediaNode } = require('../obsidian-plugin/wechat-inbox-sync/src/operator-media-node');
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const env = { WECHAT_INBOX_OPERATOR_NODE_ENABLED: '1', WECHAT_INBOX_OPERATOR_NODE_ID: 'fixture-node', WECHAT_INBOX_OPERATOR_NODE_TOKEN: 'fixture-token', WECHAT_INBOX_OPERATOR_NODE_API_BASE: 'https://fixture.invalid/sync' };
function harness(handler = async () => ({})) {
  const timers = new Map(), calls = []; let id = 0, available = true;
  const plugin = { settings: {}, uploadWorkerMediaForJob() {}, runOperatorDoubaoTranscription() {},
    isOperatorDoubaoAvailable: () => available,
    getLocalAsrInstallStatus: () => ({ ready: available, ffmpegPath: 'fixture' }),
    isOperatorLocalAsrAvailable: () => available };
  const node = createOperatorMediaNode({ plugin, env, setTimer: () => 1, clearTimer() {},
    setCapacityTimer: (fn, ms) => { const handle = ++id; timers.set(handle, { fn, ms }); return handle; },
    clearCapacityTimer: handle => timers.delete(handle),
    request: async (route, body, options) => { calls.push({ route, body, options }); return await handler(route, body, options); } });
  return { node, calls, timers, available: value => { available = value; },
    capacities: () => calls.filter(c => c.route.endsWith('/capacity')),
    claims: () => calls.filter(c => c.route.endsWith('/claim')),
    pulse: async () => { for (const { fn } of [...timers.values()]) fn(); await tick(); } };
}
(async () => {
  const h = harness();
  h.node.start(); h.node.start();
  await h.node.poll();
  assert.equal(h.timers.size, 1, 'three lanes own one machine timer');
  assert.equal([...h.timers.values()][0].ms, 30000);
  assert.equal(h.capacities().length, 1, 'one startup report');
  assert.equal(h.claims().length, 3, 'all capable lanes still claim');
  for (let i = 0; i < 120; i++) await h.pulse();
  assert.equal(h.capacities().length, 121, '120 periodic reports per simulated hour plus startup');
  h.available(false); await h.pulse();
  assert.ok(!h.capacities().at(-1).body.capabilities.includes('local_asr'));
  assert.ok(!h.capacities().at(-1).body.capabilities.includes('doubao'));
  h.available(true); await h.pulse();
  assert.ok(h.capacities().at(-1).body.capabilities.includes('local_asr'));
  await h.node.stop(); assert.equal(h.timers.size, 0);
  h.node.start(); await h.node.poll(); assert.equal(h.timers.size, 1); await h.node.stop();

  let fail = true;
  const offline = harness(async route => { if (route.endsWith('/capacity') && fail) throw Error('offline fixture'); return {}; });
  offline.node.start(); await offline.node.poll();
  assert.equal(offline.capacities().length, 1, 'concurrent lanes join failed startup');
  assert.equal(offline.claims().length, 0, 'no claim before capacity confirmation');
  fail = false; await offline.node.poll();
  assert.equal(offline.capacities().length, 2, 'one shared recovery');
  assert.equal(offline.claims().length, 3); await offline.node.stop();

  const allowed = new Set(['media_acquire', 'media_handoff', 'media_transcode', 'local_asr']);
  const negotiation = harness(async (_route, body) => {
    if (body.capabilities.some(c => !allowed.has(c))) throw Object.assign(Error('unsupported fixture'), { code: 'WORKER_CAPABILITY_FORBIDDEN' }); return {};
  });
  negotiation.node.start(); await negotiation.node.poll();
  assert.ok(negotiation.claims().every(c => c.body.capabilities.every(v => allowed.has(v))));
  assert.equal(negotiation.claims().length, 2, 'rejected provider lane never claims');
  const before = negotiation.capacities().length; await negotiation.pulse();
  assert.equal(negotiation.capacities().length, before + 1, 'negotiation rejection shared across lanes');
  await negotiation.node.stop();

  const old = deferred(), fresh = deferred(); let attempt = 0;
  const restart = harness(async route => { if (route.endsWith('/capacity')) return await (++attempt === 1 ? old.promise : fresh.promise); return {}; });
  restart.node.start(); const firstPoll = restart.node.poll(); await tick();
  await restart.node.stop(); restart.node.start(); const secondPoll = restart.node.poll(); await tick();
  old.resolve({}); await firstPoll; await tick();
  assert.equal(restart.claims().length, 0, 'late old response cannot ready or claim for restarted generation');
  fresh.resolve({}); await secondPoll; await tick(); await restart.node.poll();
  assert.equal(restart.claims().length, 3); await restart.node.stop();
  console.log('shared capacity: one timer, hourly request count, dynamic capability, negotiation, offline recovery, restart fencing passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
