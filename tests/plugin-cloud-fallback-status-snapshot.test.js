'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), Module = require('node:module');
const root = path.join(__dirname, '../obsidian-plugin/wechat-inbox-sync');
for (const ext of ['.ps1', '.sh', '.py']) require.extensions[ext] = (m, file) => { m.exports = fs.readFileSync(file, 'utf8'); };
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'obsidian') return { Plugin: class {}, PluginSettingTab: class {}, Modal: class {}, Notice: class {}, Setting: class {}, requestUrl: async () => { throw Error('network forbidden'); } };
  return originalLoad.call(this, request, parent, isMain);
};
const Plugin = require(path.join(root, 'src/main.js'));
const BaselinePlugin = process.argv[2] ? require(path.resolve(process.argv[2])) : null;
Module._load = originalLoad;
const { getSyncLifecycleBindingFingerprint } = require(path.join(root, 'src/sync-lifecycle-utils'));
const { cloudFallbackRecordSourceFingerprint } = require(path.join(root, 'src/cloud-fallback-job-utils'));
const { canReuseCloudFallbackStatusSnapshot } = require(path.join(root, 'src/cloud-fallback-status-snapshot'));
const binding = { token: 'FIXTURE-ONLY', enabled: true, status: 'bound' };
const record = { id: 'record-fixture', type: 'webpage', content: 'https://www.douyin.com/video/123456789', retryCount: 0, metadata: {} };
function job(extra = {}) { return { jobId: 'cfb_fixture', recordId: record.id, sourceType: 'douyin_url', sourceUrl: record.content,
  bindingFingerprint: getSyncLifecycleBindingFingerprint(binding.token), clientId: 'fixture-client', deliveryKey: 'd'.repeat(64),
  recordSourceFingerprint: cloudFallbackRecordSourceFingerprint(record), recordRetryCount: 0, recordSnapshot: record,
  status: 'queued', statusPollReusable: true, updatedAt: '2026-12-01T00:00:00Z', ...extra }; }
function plugin(jobs = [], Ctor = Plugin) {
  const p = Object.create(Ctor.prototype);
  p.settings = { clientId: 'fixture-client', cloudFallbackJobs: jobs };
  p.persistCloudFallbackJobs = async jobs => { p.settings.cloudFallbackJobs = jobs; };
  return p;
}
let clock = 1000000, count = 0;
const realNow = Date.now;
const test = async (name, fn) => { clock = 1000000; await fn(); count++; console.log(`PASS ${name}`); };
(async () => {
  Date.now = () => clock;
  if (BaselinePlugin) await test('old and new actual plugin methods return the same pending state with 2 versus 1 requests', async () => {
    const counts = [], results = [];
    for (const Ctor of [BaselinePlugin, Plugin]) {
      const p = plugin([], Ctor); let requests = 0;
      p.requestJson = async url => { requests++; return { data: url.endsWith('/recover') ? { jobs: [job()] } : job() }; };
      const {queryStats, ...result} = await p.pollCloudFallbackJobs(binding, [record]);
      counts.push(requests); results.push(result);
    }
    assert.deepEqual(counts,[2,1]); assert.deepEqual(results[0],results[1]);
  });
  for (const status of ['queued', 'acquiring', 'transcribing', 'submitting']) await test(`fresh ${status} reuses one request, then success fetches body`, async () => {
    const p = plugin(); const calls = []; let complete = false;
    p.requestJson = async url => { calls.push(url); return url.endsWith('/recover')
      ? { data: { jobs: [job(complete ? { status: 'succeeded', statusPollReusable: false } : { status })] } }
      : { data: job({ status: 'succeeded', transcription: 'synthetic result', statusPollReusable: false }) }; };
    const first = await p.pollCloudFallbackJobs(binding, [record]);
    assert.equal(first.queryStats.reusedStatusReads, 1); assert.equal(calls.length, 1);
    assert.equal(first.records[0].metadata.transcriptionStatus, 'pending');
    assert.equal(p.settings.cloudFallbackJobs[0].statusPollReusable, undefined, 'permission must not survive in local settings');
    complete = true; clock += 60000;
    const second = await p.pollCloudFallbackJobs(binding, [record]);
    assert.equal(calls.length, 3); assert.equal(second.records[0].metadata.transcription, 'synthetic result');
  });
  for (const label of ['old-server', 'retirement-needed', 'retryable-failure', 'request-slow']) await test(`${label} retains detail GET`, async () => {
    const p = plugin(); let gets = 0;
    p.requestJson = async url => {
      if (url.endsWith('/recover')) { if (label === 'request-slow') clock += 5000;
        return { data: { jobs: [job({ statusPollReusable: label === 'old-server' ? undefined : label === 'retryable-failure' || label === 'request-slow',
          ...(label === 'retryable-failure' ? { status: 'failed', retryable: true } : {}) })] } }; }
      gets++; return { data: job({ status: 'failed', retryable: false, error: { code: 'RETIRED', message: 'fixture' } }) };
    };
    const result = await p.pollCloudFallbackJobs(binding, [record]);
    assert.equal(gets, 1); assert.equal(result.queryStats.reusedStatusReads, 0);
  });
  await test('failed discovery and old local pending cache retain GET', async () => {
    const p = plugin([job()]); let gets = 0;
    p.requestJson = async url => { if (url.endsWith('/recover')) throw Error('offline'); gets++; return { data: job() }; };
    await p.pollCloudFallbackJobs(binding, [record]); assert.equal(gets, 1);
  });
  await test('later-page failure only reuses fresh returned jobs; unseen local job still GETs', async () => {
    const p = plugin([job({ jobId: 'cfb_unseen', statusPollReusable: undefined })]); let pages = 0, gets = 0;
    p.requestJson = async url => { if (url.endsWith('/recover')) { if (++pages === 2) throw Error('offline'); return { data: { jobs: [job()], nextCursor: 'cfb_next' } }; }
      gets++; return { data: job({ jobId: 'cfb_unseen' }) }; };
    const result = await p.pollCloudFallbackJobs(binding, [record]);
    assert.equal(result.queryStats.reusedStatusReads, 1); assert.equal(gets, 1);
  });
  await test('slow pagination ages out an earlier page', async () => {
    const p = plugin(); let pages = 0, gets = 0;
    p.requestJson = async url => { if (url.endsWith('/recover')) { if (++pages === 1) return { data: { jobs: [job()], nextCursor: 'cfb_next' } }; clock += 5000; return { data: { jobs: [] } }; }
      gets++; return { data: job() }; };
    await p.pollCloudFallbackJobs(binding, [record]); assert.equal(gets, 1);
  });
  await test('snapshot scope, generation, attempt, age and status cannot be borrowed', async () => {
    const a = job({ attemptId: 'attempt-a' }), snap = { job: a, receivedAt: clock };
    assert.equal(canReuseCloudFallbackStatusSnapshot(a, snap), true);
    for (const changed of [{clientId:'other'}, {bindingFingerprint:'other'}, {deliveryKey:'e'.repeat(64)}, {jobId:'other'}, {recordRetryCount:1},
      {recordId:'other'}, {attemptId:'other'}, {updatedAt:'other'}, {status:'succeeded'}, {status:'failed'}])
      assert.equal(canReuseCloudFallbackStatusSnapshot({...a,...changed},snap), false);
    assert.equal(canReuseCloudFallbackStatusSnapshot(a,snap,clock-1),false);
    assert.equal(canReuseCloudFallbackStatusSnapshot(a,snap,clock+5000),false);
  });
  console.log(JSON.stringify({passed:count,waitingJobRequests:{before:2,after:1},successBodyRequests:2,retirementAndFallbackGetPreserved:true}));
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{Date.now=realNow;});
